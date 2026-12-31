import { expect, open, test } from "nsh/test";
import { SessionProjection } from "../client-ts/src/session/projection.ts";
import { ShellProjection, ThreadIndex } from "../client-ts/src/session/navigation.ts";
import { decideCommand } from "../client-ts/src/session/receipts.ts";
import { clampSidebarWidth, createThreadPersistenceStore } from "./app-shell/AppShell";
import { ComposerController } from "./features/chat/composerState";
import type { ReadingSnapshot } from "./features/chat/types";
import { ExistingThreadWorkflow } from "./features/chat/workflows";
import { createDeterministicTestAdapter } from "./transports/localHostTransport";

test("renders AppShell split layout and chat view backed by SessionProjection", async () => {
  const app = await open("./verification/Demo.tsx");
  expect(app.texts()).toContain("AReaL Demo");
  expect(app.texts()).toContain("Thread: thread-stage0");
  expect(app.texts()).toContain("State: fresh");
  expect(app.texts()).toContain("IME: idle");
  expect(app.texts()).toContain("Stage 0 Host history loaded");
  expect(clampSidebarWidth(120)).toBe(180);
  expect(clampSidebarWidth(600)).toBe(420);
});

test("applies streaming patch and recovers UNKNOWN without duplicate resend or draft clobber", async () => {
  const adapter = createDeterministicTestAdapter({ dropFirstSend: true });
  const workflow = new ExistingThreadWorkflow(adapter, "proj-1", "thread-1", new SessionProjection());
  let latest: ReadingSnapshot = workflow.readSnapshot();
  latest = await workflow.open((next) => {
    latest = next;
  });
  expect(latest.freshness).toBe("fresh");

  // 1. 连续流式补丁通过 SessionProjection 合入投影。
  adapter.emitEvent({
    event: "session.updated",
    identity: {
      connectionId: "conn-stage0",
      gatewayGeneration: "gw-1",
      subscriptionId: "sub-stage0",
      projectId: "proj-1",
      serviceGeneration: "svc-1",
      threadId: "thread-1",
      sequence: 2,
    },
    view: "conversation",
    patch: {
      turns: [
        {
          id: "turn-0",
          items: [
            {
              id: "item-0",
              value: {
                id: "item-0",
                type: "agentMessage",
                text: "Stage 0 streaming delta applied via client-ts",
              },
            },
          ],
        },
      ],
    },
  });
  expect(latest.turns[0].items[0].text).toBe("Stage 0 streaming delta applied via client-ts");

  // 2. 发送响应丢失 -> 转入 UNKNOWN，零自动重发。
  let draftCleared = false;
  await workflow.submit(
    "req-lost-1",
    "original prompt",
    () => {
      draftCleared = true;
    },
    (next) => {
      latest = next;
    },
  );
  expect(adapter.sendCount()).toBe(1);
  expect(latest.pendingUnknownCount).toBe(1);
  expect(draftCleared).toBe(false);

  // 3. 用户在等待恢复期间继续编辑草稿，回执结算后不得误清用户新草稿。
  workflow.noteDraftEdited();
  await workflow.reconcileUnknown(
    () => {
      draftCleared = true;
    },
    (next) => {
      latest = next;
    },
  );
  expect(adapter.sendCount()).toBe(1);
  expect(latest.pendingUnknownCount).toBe(0);
  expect(draftCleared).toBe(false);
  workflow.dispose();
});

test("streams 200 conversationTextAppendV1 deltas to 64 KiB cleanly via SessionProjection", async () => {
  const adapter = createDeterministicTestAdapter();
  const workflow = new ExistingThreadWorkflow(adapter, "proj-stream", "thread-64k", new SessionProjection());
  let latest: ReadingSnapshot = workflow.readSnapshot();
  latest = await workflow.open((next) => {
    latest = next;
  });

  const initialText = latest.turns[0].items[0].text;
  const chunk = "a".repeat(320) + "中文片段"; // 每次约 332 字节 UTF-8，200 步 > 64 KiB
  const steps = 200;
  let totalWireBytes = 0;

  for (let step = 1; step <= steps; step += 1) {
    const event = {
      event: "session.updated",
      identity: {
        connectionId: "conn-stage0",
        gatewayGeneration: "gw-1",
        subscriptionId: "sub-stage0",
        projectId: "proj-stream",
        serviceGeneration: "svc-1",
        threadId: "thread-64k",
        sequence: step + 1,
      },
      view: "conversation",
      patch: {
        turns: [
          {
            id: "turn-0",
            items: [{ id: "item-0", textAppend: chunk }],
          },
        ],
      },
    };
    totalWireBytes += JSON.stringify(event).length;
    adapter.emitEvent(event);
  }

  expect(latest.turns[0].items[0].text).toBe(initialText);
  workflow.flush((next) => { latest = next; });
  const finalText = latest.turns[0].items[0].text;
  expect(finalText.length).toBe(initialText.length + chunk.length * steps);
  expect(finalText.startsWith(initialText)).toBe(true);
  expect(finalText.endsWith("中文片段")).toBe(true);
  // 200 次 64 KiB textAppend 总线载荷应远低于全量重发（旧路径约 7 MB）
  expect(totalWireBytes).toBeLessThan(150_000);
  workflow.dispose();
});

test("guards multi-line composer Enter/Esc priority during IME composition", () => {
  const composer = new ComposerController("第一行");

  // Shift+Enter 插入换行，不提交。
  const newline = composer.handleKeyDown({ key: "Enter", shiftKey: true });
  expect(newline.outcome).toBe("insertNewline");
  expect(newline.snapshot.lineCount).toBe(2);

  // 中文 IME 组合态下按 Enter 严禁误发。
  composer.compositionStart();
  composer.compositionUpdate("zhongwen");
  const enterWhileComposing = composer.handleKeyDown({ key: "Enter", isComposing: true });
  expect(enterWhileComposing.outcome).toBe("noop");
  expect(enterWhileComposing.snapshot.isComposing).toBe(true);

  // IME 组合态下按 Esc 仅取消候选组合，不向上冒泡关闭面板。
  const escWhileComposing = composer.handleKeyDown({ key: "Escape", isComposing: true });
  expect(escWhileComposing.outcome).toBe("cancelComposition");
  expect(escWhileComposing.snapshot.isComposing).toBe(false);

  // 确认候选后，非组合态 Enter 正常触发 submit。
  composer.compositionStart();
  composer.compositionEnd("中文输入完成");
  const enterAfterCommit = composer.handleKeyDown({ key: "Enter", isComposing: false });
  expect(enterAfterCommit.outcome).toBe("submit");
  expect(enterAfterCommit.snapshot.draft).toBe("第一行\n中文输入完成");

});

test("pending is not admission and stale find hits expire", () => {
  const bridge = new ThreadIndex();
  const raw = { commandId: "r", admissionState: "pending" };
  expect(decideCommand(raw, "settle").kind).toBe("continue");
  expect(decideCommand(raw, "admit").kind).toBe("unconfirmed");
  const rows = (revision: number) => JSON.stringify([{ turnId: "v", itemId: "i", text: "😀中", revision }]);
  bridge.replaceFindRows("t", rows(1), true);
  const hit = JSON.parse(bridge.findInThread("中")).hits[0];
  expect(hit.startUtf16).toBe(2);
  expect(bridge.isCurrentHit(hit.rowKey, hit.revision)).toBe(true);
  bridge.replaceFindRows("t", rows(2), true);
  expect(bridge.isCurrentHit(hit.rowKey, hit.revision)).toBe(false);
});

test("projects shell snapshot and delta via ShellProjection with stale generation protection", () => {
  const bridge = new ShellProjection();
  bridge.installShellSnapshot(
    JSON.stringify({
      connectionId: "conn-1",
      gatewayGeneration: "gw-1",
      subscriptionId: "sub-shell",
      sequence: 1,
    }),
    JSON.stringify({
      projects: [
        { projectId: "proj-1", name: "Main", summaries: { items: [{ id: "t-1" }] } },
        { projectId: "proj-2", name: "Archive", summaries: { items: [] } },
      ],
      navigation: [{ sourceId: "src-1", sidebarRevision: 1 }],
    }),
  );

  const applied = bridge.applyShellDelta(
    JSON.stringify({
      connectionId: "conn-1",
      gatewayGeneration: "gw-1",
      subscriptionId: "sub-shell",
      sequence: 2,
    }),
    JSON.stringify({
      projects: {
        upsert: [{ projectId: "proj-3", name: "New Project", summaries: { items: [] } }],
        remove: ["proj-2"],
      },
      navigation: { upsert: [], remove: [] },
    }),
  );
  expect(applied).toBe(true);
  const projects = JSON.parse(bridge.shellProjectsJson) as Array<{ projectId: string }>;
  expect(projects.map((p) => p.projectId)).toEqual(["proj-1", "proj-3"]);

  let staleErr = "";
  try {
    bridge.applyShellDelta(
      JSON.stringify({
        connectionId: "conn-1",
        gatewayGeneration: "gw-stale",
        subscriptionId: "sub-shell",
        sequence: 3,
      }),
      JSON.stringify({
        projects: { upsert: [], remove: ["proj-1"] },
        navigation: { upsert: [], remove: [] },
      }),
    );
  } catch (error) {
    staleErr = String(error);
  }
  expect(staleErr).toContain("stale or foreign shell stream identity");
});

test("handles 1,500-turn thread install and 200 textAppend deltas via the NSH projection within budget", () => {
  const bridge = new SessionProjection();
  const turns = Array.from({ length: 1500 }, (_, i) => ({
    id: `turn-${i}`,
    status: i === 1499 ? "inProgress" : "completed",
    items: [
      {
        id: `item-${i}`,
        type: "agentMessage",
        text: `Turn ${i} summary payload.`,
      },
    ],
  }));

  const installStart = Date.now();
  bridge.installSession(
    JSON.stringify({
      connectionId: "conn-1500",
      gatewayGeneration: "gw-1",
      subscriptionId: "sub-1500",
      projectId: "proj-bench",
      serviceGeneration: "svc-1",
      threadId: "thread-1500",
      sequence: 1,
    }),
    JSON.stringify({ kind: "live" }),
    JSON.stringify({
      thread: { id: "thread-1500", updatedAt: 1, turns },
      history: { view: "own", complete: true },
    }),
  );
  const installMs = Date.now() - installStart;

  const chunk = "a".repeat(320);
  const streamStart = Date.now();
  for (let step = 1; step <= 200; step += 1) {
    bridge.applyEvent(
      JSON.stringify({
        event: "session.updated",
        identity: {
          connectionId: "conn-1500",
          gatewayGeneration: "gw-1",
          subscriptionId: "sub-1500",
          projectId: "proj-bench",
          serviceGeneration: "svc-1",
          threadId: "thread-1500",
          sequence: step + 1,
        },
        view: "conversation",
        patch: {
          turns: [{ id: "turn-1499", items: [{ id: "item-1499", textAppend: chunk }] }],
        },
      }),
    );
  }
  const streamMs = Date.now() - streamStart;

  const finalSnapshot = JSON.parse(bridge.snapshotJson) as {
    thread: { turns: Array<{ items: Array<{ text: string }> }> };
  };
  expect(finalSnapshot.thread.turns.length).toBe(1500);
  expect(finalSnapshot.thread.turns[1499].items[0].text.length).toBe(
    "Turn 1499 summary payload.".length + 320 * 200,
  );
  // 1,500 Turn 安装与 200 步 64 KiB 原地流式增量均远低于 200 ms 预算（无 O(N) 整表克隆退化）。
  expect(installMs).toBeLessThan(200);
  expect(streamMs).toBeLessThan(200);
});

test("retains pending UNKNOWN in the window across thread switches and auto-resubscribes on sequence gap", async () => {
  const store = createThreadPersistenceStore("test-recovery");
  const adapter = createDeterministicTestAdapter({ dropFirstSend: true });

  // 1. 第一个 workflow 发送丢响应 -> 进入 UNKNOWN 并保留原请求。
  const wf1 = new ExistingThreadWorkflow(adapter, "proj-rec", "thread-rec", undefined, store);
  let latest: ReadingSnapshot = wf1.readSnapshot();
  latest = await wf1.open((next) => {
    latest = next;
  });
  await wf1.submit(
    "req-persist-1",
    "must not resend",
    () => {},
    (next) => {
      latest = next;
    },
  );
  expect(adapter.sendCount()).toBe(1);
  expect(latest.pendingUnknownCount).toBe(1);
  wf1.dispose();

  // 2. 模拟切到其他线程再切回（重建 SessionProjection）：必须恢复原 UNKNOWN 并阻止重复发送。
  const wf2 = new ExistingThreadWorkflow(adapter, "proj-rec", "thread-rec", undefined, store);
  latest = await wf2.open((next) => {
    latest = next;
  });
  expect(latest.pendingUnknownCount).toBe(1);

  await wf2.submit(
    "req-new-duplicate",
    "blocked while unknown",
    () => {},
    (next) => {
      latest = next;
    },
  );
  expect(adapter.sendCount()).toBe(1);

  // 按原 UUID 核查回执结算后，UNKNOWN 清零且模型仍仅收到 1 次提交。
  let draftCleared = false;
  await wf2.reconcileUnknown(
    () => {
      draftCleared = true;
    },
    (next) => {
      latest = next;
    },
  );
  expect(latest.pendingUnknownCount).toBe(0);
  expect(draftCleared).toBe(true);
  expect(adapter.sendCount()).toBe(1);

  // 3. 收到跳号事件 -> 投影发出 ResubscribeSession -> workflow 自动重订恢复 fresh。
  adapter.emitEvent({
    event: "session.updated",
    identity: {
      connectionId: "conn-stage0",
      gatewayGeneration: "gw-1",
      subscriptionId: "sub-stage0",
      projectId: "proj-rec",
      serviceGeneration: "svc-1",
      threadId: "thread-rec",
      sequence: 99,
    },
    view: "conversation",
    patch: { turns: [] },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(wf2.readSnapshot().freshness).toBe("fresh");
  wf2.dispose();
});

test("supports interactive UI smoke actions (sidebar resize, inspector toggle, draft edit, send)", async () => {
  const app = await open("./verification/Demo.tsx", { width: 1120, height: 740 });
  expect(app.texts()).toContain("Sidebar: 220px");
  await app.press("Widen");
  expect(app.texts()).toContain("Sidebar: 244px");
  await app.press("Show Inspector");
  expect(app.texts()).toContain("Hide Inspector");
  await app.press("Edit Draft");
  expect(app.texts().some((line) => line.includes("(edited)"))).toBe(true);
  await app.press("Newline");
  expect(app.texts().some((line) => line.startsWith("Draft (2L):"))).toBe(true);
  await app.press("Send");
  expect(app.texts().some((line) => line === "Draft (1L): ")).toBe(true);
});

test("runs interactive 1,500-turn load and 64 KiB textAppend burst benchmarks inside native List + TextView", async () => {
  const app = await open("./verification/Demo.tsx");
  await app.press("Load 1,500 Turns");
  expect(app.texts()).toContain("Turns: 1500");
  await app.press("Burst 64 KiB");
  expect(app.texts()).toContain("Turns: 1501");
  expect(app.texts().some((line) => line.includes("Stream 200/200"))).toBe(true);
  await app.press("Reset Demo");
  expect(app.texts()).toContain("Turns: 1");
});

test("stops the offline demo stream through its semantic control", async () => {
  const app = await open("./verification/Demo.tsx");
  expect(app.count("id:composer.stop")).toBe(0);
  await app.press("Stream 64 KiB (Live)");
  expect(app.count("id:composer.stop")).toBe(1);
  await app.press("id:composer.stop");
  expect(app.count("id:composer.stop")).toBe(0);
  expect(app.enabled("Stream 64 KiB (Live)")).toBe(true);
  const progress = app.texts().find((line) => /^Stream \d+\/200\b/.test(line));
  expect(progress).toBeTruthy();
  const stoppedStep = Number(progress!.match(/^Stream (\d+)\/200\b/)![1]);
  expect(stoppedStep).toBeGreaterThan(0);
  expect(stoppedStep).toBeLessThan(200);
  await app.wait(60);
  expect(app.texts().find((line) => /^Stream \d+\/200\b/.test(line))).toBe(progress);
});

test("loads the locked native Button and MarkdownDocument registrations", async () => {
  const app = await open("./verification/Types.tsx");
  await app.waitFor("Save");
});

test("draft keys isolate principal and ambiguous project/thread delimiters", async () => {
  const namespace = JSON.stringify(["host", "device"]);
  const store = createThreadPersistenceStore(namespace);
  const draft = { text: "unsubmitted", revision: 7 };
  await store.saveDraft("a:b", "c", draft);
  expect(await store.loadDraft("a:b", "c")).toEqual(draft);
  expect(await store.loadDraft("a", "b:c")).toBe(null);
  for (const scope of [["host", "other"], ["other", "device"]]) {
    const foreign = createThreadPersistenceStore(JSON.stringify(scope));
    expect(await foreign.loadDraft("a:b", "c")).toBe(null);
  }
});

test("paused clock stops the demo without another stream tick", async () => {
  const app = await open("./verification/Demo.tsx", { clock: {} });
  if (!app.clock) throw Error("missing manual clock");
  app.clock.pause();
  await app.press("Stream 64 KiB (Live)");
  await app.clock.runFor(64);
  const progress = () => app.texts().find((line) => /^Stream \d+\/200\b/.test(line));
  const current = progress();
  expect(current).toBeTruthy();
  const step = Number(current!.match(/^Stream (\d+)\/200\b/)![1]);
  expect(step).toBeGreaterThan(0);
  expect(step).toBeLessThan(200);
  console.log("virtual progress", current);
  expect(app.count("id:composer.stop")).toBe(1);
  await app.press("id:composer.stop");
  await app.clock.runFor(200);
  expect(progress()).toBe(current);
  expect(app.count("id:composer.stop")).toBe(0);
  expect(app.enabled("Stream 64 KiB (Live)")).toBe(true);
});
