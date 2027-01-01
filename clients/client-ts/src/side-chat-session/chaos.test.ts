import {
  awaitingCreation,
  beginSideSubmit,
  belongsTo,
  closeSlot,
  getWatchableChildId,
  onCreateResolved,
  selectSidePaneView,
  settleSideClose,
  settleSideSlot,
  type SideSlot,
  type SideState,
} from "./index.ts";
import { SeededRandom } from "../testing/deterministicSim.ts";

const random = new SeededRandom(405);
let step = 0;
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(`seed ${random.seed}, step ${step}: ${message}`);
}

const owners = ["a", "b"].map((projectId) => ({ projectId, parentThreadId: "parent" }));
const covered = new Set<string>();
let state: SideState = [];
function resolve(slot: SideSlot, kind: "success" | "failed" | "unknown") {
  const childId = "child-" + slot.requestId;
  const result = { kind, childId, error: "offline" };
  const change = onCreateResolved(state, slot, slot.requestId, result);
  state = change.state;
  const next = state.find((s) => s.slotId === slot.slotId);
  const closing = slot.status === "closing";
  const cleanup = closing && kind === "success";
  check(change.effects.length === Number(cleanup), "unexpected cleanup");
  if (cleanup) {
    const [effect] = change.effects;
    check(effect.type === "closeChild" && effect.childId === childId, "wrong cleanup target");
    covered.add("late-close");
  }
  if (kind === "unknown") {
    check(next?.status === (closing ? "closing" : "unknown"), "lost pending request");
    return;
  }
  if (slot.status === "unknown") covered.add("recovered");
  if (closing) check(!next, "close stuck after definitive receipt");
  else if (kind === "success")
    check(next?.status === "watching" && next.childId === childId, "watch");
  else check(next?.status === "failed", "failure not retryable");
  const replay = onCreateResolved(state, slot, slot.requestId, result);
  check(replay.state === state && !replay.effects.length, "duplicate receipt had effects");
}

for (; step < 500; step++) {
  const owner = random.pick(owners);
  const siblings = state.filter((s) => belongsTo(s, owner));
  const other = state.filter((s) => !belongsTo(s, owner));
  const pending = siblings.find(awaitingCreation);
  const slot = siblings.length ? random.pick(siblings) : undefined;
  const action = random.integer(6);
  if (!slot || action === 0 || (slot.status === "failed" && action === 1)) {
    const retry = slot?.status === "failed" ? slot : undefined;
    const change = beginSideSubmit(
      state,
      {
        owner,
        requestId: String(step),
        now: step,
        prompt: "question-" + step,
      },
      retry?.slotId,
    );
    check(change.accepted === !pending, "creation gate stuck or bypassed");
    if (change.accepted) {
      const created = change.effects[0].slot;
      check(created.status === "creating" && change.state.includes(created), "missing create");
      if (retry) {
        check(
          created.slotId === retry.slotId &&
            created.prompt === retry.prompt &&
            created.ordinal === retry.ordinal,
          "retry lost identity",
        );
        covered.add("retry");
      }
    } else check(change.state === state, "rejected submit mutated slots");
    state = change.state;
  } else if (action === 2) {
    const change = closeSlot(state, slot.slotId);
    state = change.state;
    if (slot.childId) {
      const [effect] = change.effects;
      check(effect?.type === "closeChild" && effect.childId === slot.childId, "close target");
      const currentRecord = {
        method: "areal/side/close",
        requestId: String(step),
        sourceThreadId: owner.parentThreadId,
        threadId: slot.childId,
      };
      const request = {
        originalRequest: String(step),
        parentTarget: owner.parentThreadId,
        childTarget: slot.childId,
        currentRecord,
        cleanupConfirmed: true,
        definiteRejection: false,
      };
      check(
        settleSideClose({ ...request, receipt: { requestId: "old" } }) === "keep",
        "stale close",
      );
      check(settleSideClose(request) === "remove", "confirmed close stuck");
      state = state.filter((s) => s !== slot);
      covered.add("close");
    } else if (awaitingCreation(slot)) {
      check(state.find((s) => s.slotId === slot.slotId)?.status === "closing", "lost close intent");
      check(closeSlot(state, slot.slotId).state === state, "duplicate close");
    } else check(!state.includes(slot), "failed slot not dismissed");
  } else if (pending) {
    const stale = onCreateResolved(state, owner, "stale", { kind: "success", childId: "other" });
    check(stale.state === state && !stale.effects.length, "stale reconnect");
    resolve(pending, action === 3 ? "unknown" : action === 4 ? "failed" : "success");
  } else if (slot.childId) {
    state = settleSideSlot(state, slot.slotId, slot.childId);
    const live = state.find((s) => s.slotId === slot.slotId);
    check(live?.status === "live" && !selectSidePaneView(live).echo, "watch stuck");
    check(settleSideSlot(state, slot.slotId, slot.childId).includes(live), "duplicate baseline");
    covered.add("live");
  }

  check(
    other.every((s) => state.includes(s)),
    "changed another project",
  );
  check(new Set(state.map((s) => s.slotId)).size === state.length, "duplicate slot");
  for (const parent of owners) {
    const slots = state.filter((s) => belongsTo(s, parent));
    check(slots.filter(awaitingCreation).length <= 1, "parallel creates");
    check(new Set(slots.map((s) => s.ordinal)).size === slots.length, "duplicate tab");
    for (const s of slots) {
      const watchable = s.status === "live" || s.status === "watching";
      check(getWatchableChildId(s) === (watchable ? s.childId : null), "invalid watch");
    }
  }
}
for (const slot of state.filter(awaitingCreation)) resolve(slot, "success");
check(!state.some(awaitingCreation), "reconnect left pending slots");
for (const name of ["late-close", "recovered", "retry", "close", "live"])
  check(covered.has(name), "missed " + name);
