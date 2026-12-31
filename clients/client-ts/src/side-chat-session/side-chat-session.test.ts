import {
  awaitingCreation,
  beginSideSubmit,
  canRestoreSidePrompt,
  closeSlot,
  getWatchableChildId,
  inspectionId,
  onCreateResolved,
  selectSidePaneView,
  settleSideSlot,
  type SideState,
} from "./side-chat-session.ts";

function test(name: string, run: () => void) {
  try {
    run();
  } catch (cause) {
    throw new Error(name, { cause });
  }
}

function equal(actual: unknown, expected: unknown) {
  if (!Object.is(actual, expected)) throw Error(`expected ${String(expected)}, got ${String(actual)}`);
}

// 用例中的数据只有原始值、普通记录和数组。保留引用比较，并区分缺失键和显式 undefined。
function deepEqual(actual: unknown, expected: unknown) {
  if (!actual || !expected || typeof actual !== "object" || typeof expected !== "object")
    return equal(actual, expected);
  equal(Object.getPrototypeOf(actual), Object.getPrototypeOf(expected));
  equal(Reflect.ownKeys(actual).length, Reflect.ownKeys(expected).length);
  for (const key of Reflect.ownKeys(expected)) {
    equal(Object.hasOwn(actual, key), true);
    deepEqual(Reflect.get(actual, key), Reflect.get(expected, key));
  }
}

function ok(value: unknown): asserts value {
  if (!value) throw Error("expected truthy value");
}

const assert: { equal: typeof equal; deepEqual: typeof deepEqual; ok: typeof ok } = {
  equal, deepEqual, ok,
};

const owner = { projectId: "project", parentThreadId: "parent" };
const input = {
  owner,
  prompt: "first\n\none\ntwo\nthree\nfour\nfive",
  requestId: "A",
  now: 10,
  connectionId: "original",
};
const second = { ...input, requestId: "B", prompt: "second", now: 20 };
const start = beginSideSubmit([], input);
assert.ok(start.accepted);
const creating = start.state;
const id = creating[0].slotId;
const success = { kind: "success", childId: "child" } as const;
const failure = { kind: "failed", error: "denied" } as const;
const uncertain = { kind: "unknown" } as const;
const resolve = (state: SideState, result: Parameters<typeof onCreateResolved>[3]) =>
  onCreateResolved(state, owner, "A", result);
const unknown = resolve(creating, uncertain).state;
const failed = resolve(creating, failure).state;
const watching = resolve(creating, success).state;
const live = settleSideSlot(watching, id, "child");
const closing = closeSlot(creating, id).state;
const close = { type: "closeChild", ...owner, childId: "child" };
const states = { creating, unknown, failed, watching, live, closing };

test("synchronously admits the exact combined draft once, with caller-owned time and identity", () => {
  assert.deepEqual(start, beginSideSubmit([], input));
  assert.equal(id, "pending:A");
  assert.deepEqual(creating[0], {
    ...owner,
    requestId: "A",
    slotId: id,
    prompt: input.prompt,
    createdAt: 10,
    ordinal: 1,
    status: "creating",
    connectionId: "original",
  });
  assert.deepEqual(start.effects, [{ type: "create", slot: creating[0] }]);
  assert.equal(selectSidePaneView(creating[0]).echo, input.prompt);
});

for (const [name, state] of Object.entries(states)) {
  test(name + " only allows a fresh draft after the previous operation has settled", () => {
    const next = beginSideSubmit(state, second);
    const pending = ["creating", "unknown", "closing"].includes(name);
    assert.equal(awaitingCreation(state[0]), pending);
    assert.equal(next.accepted, !pending);
    if (!next.accepted) {
      assert.equal(next.reason, "pending_request_exists");
      assert.equal(next.slotId, id);
      assert.equal(next.state, state);
      assert.equal(next.state[0].prompt, input.prompt);
      assert.ok(!("effects" in next));
    } else {
      assert.equal(next.state[1].ordinal, 2);
      assert.equal(next.state[1].prompt, second.prompt);
    }
  });
  test(name + " never watches a placeholder or treats a late receipt as a new submission", () => {
    const watchable = name === "live" || name === "watching";
    assert.equal(getWatchableChildId(state[0]), watchable ? "child" : null);
    assert.equal(getWatchableChildId({ ...state[0], childId: id }), null);
    for (const result of [success, uncertain, failure]) {
      for (const wrong of [
        { ...owner, projectId: "other" },
        { ...owner, parentThreadId: "other" },
      ]) {
        assert.equal(onCreateResolved(state, wrong, "A", result).state, state);
        const independent = beginSideSubmit(state, { ...second, owner: wrong });
        assert.ok(independent.accepted);
        assert.equal(independent.state[1].ordinal, 1);
      }
      assert.equal(onCreateResolved(state, owner, "B", result).state, state);
      if (!awaitingCreation(state[0])) assert.equal(resolve(state, result).state, state);
    }
    if (watchable) assert.deepEqual(closeSlot(state, id).effects, [close]);
    if (name !== "failed") assert.equal(beginSideSubmit(state, second, id).accepted, false);
  });
}

for (const state of [creating, unknown]) {
  test(state[0].status + " can be rejected, stay unresolved or promote exactly once", () => {
    assert.deepEqual(resolve(state, failure).state, failed);
    assert.equal(failed[0].error, "denied");
    assert.equal(failed[0].prompt, input.prompt);
    assert.equal(resolve(state, uncertain).state[0].status, "unknown");
    assert.equal(resolve(state, uncertain).effects.length, 0);
    assert.deepEqual(resolve(state, success).state, watching);
    assert.equal(watching[0].slotId, id);
    assert.equal(watching[0].connectionId, "original");
    assert.equal(resolve(watching, success).state, watching);
    for (const childId of ["", id])
      assert.equal(resolve(state, { ...success, childId }).state, state);
  });
  test("close during " + state[0].status + " waits for the exact receipt and closes once", () => {
    const hidden = closeSlot(state, id);
    assert.equal(hidden.state[0].status, "closing");
    assert.equal(hidden.state[0].unconfirmed, state === unknown);
    assert.deepEqual(hidden.effects, []);
    assert.equal(selectSidePaneView(hidden.state[0]).echo, "");
    assert.equal(closeSlot(hidden.state, id).state, hidden.state);
    const waiting = resolve(hidden.state, uncertain);
    assert.equal(waiting.state[0].status, "closing");
    assert.equal(waiting.state[0].unconfirmed, true);
    assert.deepEqual(resolve(waiting.state, failure), { state: [], effects: [] });
    const accepted = resolve(waiting.state, success);
    assert.deepEqual(accepted, { state: [], effects: [close] });
    assert.deepEqual(resolve(accepted.state, success).effects, []);
    assert.deepEqual(closeSlot(accepted.state, id).effects, []);
  });
}

test("retry owns a fresh request and retains the exact text, ordinal and tab", () => {
  assert.equal(beginSideSubmit(failed, input, id).accepted, false);
  const retry = beginSideSubmit(failed, second, id);
  assert.ok(retry.accepted);
  assert.deepEqual(retry.state, [{ ...creating[0], requestId: "B", createdAt: 20 }]);
  assert.equal(retry.effects[0].slot.prompt, input.prompt);
  assert.equal(beginSideSubmit(retry.state, { ...input, requestId: "C" }, id).accepted, false);
  assert.equal(resolve(retry.state, success).state, retry.state);
  assert.equal(onCreateResolved(retry.state, owner, "B", success).state[0].status, "watching");
  assert.deepEqual(closeSlot(failed, id), { state: [], effects: [] });
  assert.equal(beginSideSubmit([], second, id).accepted, false);
});

test("conflict inspection cannot associate the new prompt or close intent with an older child", () => {
  const conflict = resolve(creating, { kind: "unknown", originalRequestId: "older" }).state;
  assert.equal(inspectionId(conflict[0]), "older");
  assert.equal(conflict[0].requestId, "A");
  assert.equal(conflict[0].prompt, input.prompt);
  assert.equal(resolve(conflict, success).state, conflict);
  assert.equal(beginSideSubmit(conflict, second).accepted, false);
  for (const state of [conflict, closeSlot(conflict, id).state]) {
    const answer = onCreateResolved(state, owner, "older", success);
    assert.deepEqual(answer.effects, []);
    const original = answer.state.find((slot) => slot.childId === "child")!;
    assert.equal(original.requestId, "older");
    assert.equal(original.ordinal, 2);
    assert.equal(selectSidePaneView(original).echo, "");
    const attempted = answer.state.find((slot) => slot.requestId === "A");
    if (state === conflict) {
      assert.equal(attempted?.status, "failed");
      assert.equal(attempted?.prompt, input.prompt);
      assert.equal(attempted?.childId, undefined);
    } else assert.equal(attempted, undefined);
  }
});

test("initial read failure, empty shell and retry preserve exactly one source for the first user item", () => {
  for (const baseline of [
    undefined,
    { turns: [] },
    { turns: [{ items: [] }] },
    { turns: [{ items: [{ type: "agentMessage" }] }] },
  ]) {
    for (const readError of [undefined, "offline"]) {
      assert.deepEqual(selectSidePaneView(watching[0], baseline, readError), {
        live: false,
        echo: input.prompt,
        readError,
      });
    }
  }
  const projected = { turns: [{ items: [{ type: "userMessage" }] }] };
  assert.deepEqual(selectSidePaneView(watching[0], projected), {
    live: true,
    echo: "",
    readError: undefined,
  });
  assert.equal(selectSidePaneView({ ...watching[0], prompt: "" }, { turns: [] }).live, true);
  assert.equal(settleSideSlot(watching, id, "other")[0], watching[0]);
  assert.equal(settleSideSlot(watching, "other", "child")[0], watching[0]);
  assert.equal(live[0].prompt, "");
  assert.equal(live[0].status, "live");
  assert.equal(selectSidePaneView(live[0]).echo, "");
});

for (const text of ["", " ", "new draft"]) {
  for (const hasFiles of [false, true]) {
    for (const hasContextSelections of [false, true]) {
      test(
        "restore requires an empty draft " +
          JSON.stringify({ text, hasFiles, hasContextSelections }),
        () => {
          assert.equal(
            canRestoreSidePrompt({ text, hasFiles, hasContextSelections }),
            text === "" && !hasFiles && !hasContextSelections,
          );
        },
      );
    }
  }
}

test("empty conflict replaces the placeholder with only the earlier receipt", () => {
  const attempt = beginSideSubmit([], { ...input, prompt: "" });
  const conflict = resolve(attempt.state, { kind: "unknown", originalRequestId: "older" }).state;
  const recovered = onCreateResolved(conflict, owner, "older", success);
  assert.deepEqual(recovered.effects, []);
  assert.equal(recovered.state.length, 1);
  const [child] = recovered.state;
  assert.equal(child.requestId, "older");
  assert.equal(child.slotId, "child");
  assert.equal(getWatchableChildId(child), "child");
  assert.equal(child.prompt, "");
});
