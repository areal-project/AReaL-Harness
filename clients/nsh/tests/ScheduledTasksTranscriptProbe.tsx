import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell, createThreadPersistenceStore } from "../app-shell/AppShell";
import type { TimelineItem, TimelineTurn } from "../features/chat/types";
import { createMockWorkbenchHost } from "./NativeSettingsTasksProbe";
import { makeAuditRecords } from "./scheduledTasksAuditFixture";

const host = createMockWorkbenchHost({ enableSchedules: true, resolveTaskOutcome: "inspectorOnly" });
const openThread = host.openThread;
const [current, legacy] = makeAuditRecords();
const receipt = { requestId: "schedule:request", method: "areal/task/create" };
const payload = {
  task: { ...current, id: current.taskId },
  receipt,
  result: { status: "completed", taskId: current.taskId, revision: 1 },
};

function tool(id: string, body: unknown, name = "scheduled_task_create"): TimelineItem {
  return {
    id, tool: name, type: "dynamicToolCall", text: "", status: "completed", success: true,
    arguments: {}, contentItems: [{ type: "inputText", text: JSON.stringify(body) }],
  };
}

const turns: TimelineTurn[] = [
  {
    id: "dispatch", status: "completed", goal: { origin: "initial" },
    items: [{ id: "triggered", type: "userMessage", text: "Run nightly checks" }, tool("create", payload)],
  },
  {
    id: "followup", status: "completed",
    items: [
      { id: "ordinary", type: "userMessage", text: "What changed?" },
      tool("legacy", {
        task: { id: legacy.taskId, mode: "scheduled", objective: legacy.objective, scheduleV2: legacy.schedule, paused: true },
        receipt,
      }),
      tool("rejected", { ...payload, result: { status: "rejected", error: "conflict" } }),
      tool("other", payload, "read_file"),
    ],
  },
];

host.openThread = async (...args) => {
  const opened = await openThread(...args);
  if (opened.identity.threadId === "thread-task-101") {
    Object.assign(opened.snapshot.thread as object, { turns });
  }
  return opened;
};

const store = createThreadPersistenceStore("scheduled-transcript-probe");
mount(() => (
  <Window id="main" defaultSize={{ width: 1400, height: 1100 }}>
    <AppShell adapter={host} demo={false} store={store} nativeLocale="zh-CN" />
  </Window>
));
