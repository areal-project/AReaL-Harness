import { Storage, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { scheduleRow } from "../../../client-ts/src/schedules/index.ts";
import {
  ScheduledTaskCard,
  ScheduledTriggerNotice,
  parseSavedScheduleToolItem,
  resolveScheduledTurnTaskName,
} from "../../features/chat/ScheduledTriggerNotice";
import type { ShellHostAdapter, TimelineItem, TimelineTurn } from "../../features/chat/types";
import { ScheduledTasksWorkspace } from "../../features/tasks";
import {
  AUDIT_NOW_MS,
  AUDIT_PROJECTS,
  AUDIT_WARNINGS,
  makeAuditRecords,
} from "../scheduledTasksAuditFixture";

const noopHost: ShellHostAdapter = {
  authority: () => ({
    hostId: "host-visual-fixture",
    principal: "local-desktop",
    capabilities: {
      canManage: true,
      canSend: true,
      canLoadHistory: true,
      canCheckReceipt: true,
      writeMethods: [
        "schedules.list",
        "schedules.subscribe",
        "schedules.unsubscribe",
        "schedules.read",
        "schedules.create",
        "schedules.edit",
        "schedules.pause",
        "schedules.resume",
        "schedules.runNow",
        "schedules.stop",
        "schedules.delete",
        "schedules.receipt",
        "schedules.runHistory",
      ],
    },
  }),
  connectionIdentity: () => ({ connectionId: "conn-visual", generation: "gen-visual" }),
  subscribeShell: async () => {},
  openThread: async () => {
    throw new Error("unused");
  },
  sendTurn: async () => ({ outcome: "stillUnknown" }),
  checkCommandReceipt: async () => ({ outcome: "stillUnknown" }),
  onSessionEvent: () => () => {},
  close: () => {},
};

const ready = signal(false);
const viewMode = signal("table");

void Storage.getItem("view").then((v) => {
  viewMode.set(v ?? "table");
  ready.set(true);
});

mount(() => (
  <Window id="main" title="Scheduled Tasks Visual Parity" defaultSize={{ width: 1440, height: 900 }}>
    {() => {
      if (!ready()) return <View class="flex-1 bg-background" />;
      const mode = viewMode();
      const records = makeAuditRecords();

      if (mode === "in-thread") {
        const normalized = records.map((r) =>
          scheduleRow(r, [{ id: "proj-areal", name: "AReaL-Harness" }]),
        );
        const turn: TimelineTurn = {
          id: "turn-sched-1",
          status: "completed",
          goal: { origin: "initial" },
          items: [{ id: "item-u1", type: "userMessage", text: "巡检" }],
        };
        const triggerName = resolveScheduledTurnTaskName(turn, normalized, "thread-active-1") ?? "";
        const toolItem: TimelineItem = {
          id: "item-tool-1",
          type: "dynamicToolCall",
          tool: "scheduled_task_create",
          status: "completed",
          success: true,
          text: "",
          contentItems: [
            {
              type: "inputText",
              text: JSON.stringify({
                task: {
                  id: normalized[0].id,
                  title: normalized[0].title,
                  objective: normalized[0].objective,
                  mode: "scheduled",
                  paused: false,
                  nextRunAt: Math.floor(Date.UTC(2026, 11, 26, 1, 0, 0) / 1000),
                  scheduleV2: normalized[0].scheduleV2,
                },
                receipt: { requestId: "req-1", method: "areal/task/create" },
              }),
            },
          ],
        };
        const parsed = parseSavedScheduleToolItem(toolItem);
        return (
          <View testID="visual.inThread" class="flex-1 bg-background px-10 py-10 flex-col gap-5">
            {triggerName ? <ScheduledTriggerNotice name={triggerName} locale="zh-CN" /> : null}
            {parsed?.task.scheduleV2 ? (
              <ScheduledTaskCard
                task={{
                  id: parsed.task.id,
                  title: parsed.task.title ?? "",
                  objective: parsed.task.objective,
                  paused: false,
                  cancelled: false,
                  nextRunAt: parsed.task.nextRunAt ?? null,
                  scheduleV2: parsed.task.scheduleV2,
                }}
                locale="zh-CN"
                nowMs={AUDIT_NOW_MS}
              />
            ) : null}
            <ScheduledTaskCard
              task={normalized[1]}
              locale="zh-CN"
              nowMs={AUDIT_NOW_MS}
            />
          </View>
        );
      }

      const empty = mode === "empty";
      const selectedTaskId =
        mode === "split-inspector" ||
        mode === "split-inspector-en" ||
        mode === "inspector-prompt-expanded" ||
        mode === "inspector-overflow-menu" ||
        mode === "create-modal" ||
        mode === "create-modal-advanced" ||
        mode === "edit-modal-advanced"
          ? "task-review"
          : null;

      return (
        <ScheduledTasksWorkspace
          host={noopHost}
          projects={AUDIT_PROJECTS}
          locale={mode === "split-inspector-en" ? "en" : "zh-CN"}
          viewportWidth={1440}
          nowMs={AUDIT_NOW_MS}
          chrome={{
            sidebarVisible: true,
            headerPaddingLeft: 12,
            onBackToChat: () => {},
          }}
          navigation={{
            allocateNavEpoch: () => 1,
            getCurrentNavEpoch: () => 1,
            getLiveServiceGeneration: () => "svc-1",
            openResolvedThread: async () => true,
          }}
          initial={{
            selectedTaskId,
            promptExpanded:
              mode === "inspector-prompt-expanded" ||
              mode === "inspector-overflow-menu" ||
              mode === "create-modal" ||
              mode === "create-modal-advanced" ||
              mode === "edit-modal-advanced",
            menuOpen: mode === "inspector-overflow-menu",
            modalOpen:
              mode === "create-modal" ||
              mode === "create-modal-advanced" ||
              mode === "edit-modal-advanced",
            modalEditTaskId: mode === "edit-modal-advanced" ? "task-review" : null,
            modalAdvancedOpen:
              mode === "create-modal-advanced" || mode === "edit-modal-advanced",
            staticSnapshot: {
              tasks: empty ? [] : records,
              warnings: empty ? [] : AUDIT_WARNINGS,
            },
          }}
        />
      );
    }}
  </Window>
));
