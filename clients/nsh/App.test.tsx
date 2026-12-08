import { expect, open, test } from "nsh/test";
import { SessionBridge } from "areal-nsh-native";
import type { ReadingSnapshot } from "./features/chat/types";
import { ExistingThreadWorkflow } from "./features/chat/workflows";
import { createDeterministicTestAdapter } from "./transports/localHostTransport";

test("renders AppShell chat view backed by Rust SessionBridge", async () => {
  const app = await open("./App.tsx");
  expect(app.texts()).toContain("Thread: thread-stage0");
  expect(app.texts()).toContain("State: fresh");
  expect(app.texts()).toContain("Stage 0 Host history loaded");
});

test("applies streaming patch and recovers UNKNOWN without duplicate resend or draft clobber", async () => {
  const adapter = createDeterministicTestAdapter({ dropFirstSend: true });
  const workflow = new ExistingThreadWorkflow(adapter, "proj-1", "thread-1", new SessionBridge());
  let latest: ReadingSnapshot = workflow.readSnapshot();
  latest = await workflow.open((next) => {
    latest = next;
  });
  expect(latest.freshness).toBe("fresh");

  // 1. 连续流式补丁通过 Rust SessionClientCore 合入投影。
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
                text: "Stage 0 streaming delta applied via Rust",
              },
            },
          ],
        },
      ],
    },
  });
  expect(latest.turns[0].items[0].text).toBe("Stage 0 streaming delta applied via Rust");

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
