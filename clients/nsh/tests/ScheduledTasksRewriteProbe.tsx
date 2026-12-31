import { Storage, Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import type { ScheduleRecord } from "../../client-ts/generated/host-protocol";
import { scheduleRow } from "../../client-ts/src/schedules/index.ts";
import {
  ScheduledTaskCard,
  ScheduledTriggerNotice,
  parseSavedScheduleToolItem,
  resolveScheduledTurnTaskName,
} from "../features/chat/ScheduledTriggerNotice";
import type { ScheduleApi, ScheduleEvent, ShellHostAdapter, TimelineItem, TimelineTurn } from "../features/chat/types";
import { ScheduledTasksWorkspace } from "../features/tasks";
import {
  AUDIT_NOW_MS,
  AUDIT_PROJECTS,
  AUDIT_WARNINGS,
  makeAuditRecords,
} from "./scheduledTasksAuditFixture";

function makeGlobalTaskWithRun(): ScheduleRecord {
  return {
    taskId: "task-global-history",
    scopeKind: "global_internal",
    projectId: null,
    revision: 2,
    title: "全局行业动态巡检",
    objective: "每日汇总公开行业动态。",
    schedule: {
      version: 1,
      overlap: "skip",
      misfire: { kind: "skip", maxLatenessSeconds: 300 },
      rule: {
        kind: "calendar",
        frequency: "daily",
        interval: 1,
        localTime: "08:30",
        timeZone: "Asia/Shanghai",
        anchorDate: "2026-12-01",
      },
    },
    paused: false,
    nextRunAt: Math.floor(Date.UTC(2026, 11, 27, 0, 30, 0) / 1000),
    healthState: "healthy",
    healthReason: null,
    importBlocked: false,
    sourceThreadId: null,
    threadId: "internal-thread-1",
    tokenBudget: 100_000,
    maxTurns: 10,
    maxActiveSeconds: 600,
    tokensUsed: 4_500,
    reservedTokens: 0,
    remainingBudget: 95_500,
    deleteRequested: false,
    runs: [
      {
        runId: "run-global-1",
        status: "completed",
        scheduledAt: Math.floor(Date.UTC(2026, 11, 24, 0, 30, 0) / 1000),
        cancelRequested: false,
        trigger: "schedule",
        threadId: "internal-thread-1",
        completedAt: Math.floor(Date.UTC(2026, 11, 24, 0, 31, 10) / 1000),
      },
    ],
  };
}

function makeActiveRunningTask(): ScheduleRecord {
  return {
    ...makeAuditRecords()[0],
    taskId: "task-running-live",
    title: "正在执行的巡检任务",
    runs: [
      {
        runId: "run-live-1",
        status: "running",
        scheduledAt: Math.floor(Date.UTC(2026, 11, 25, 1, 0, 0) / 1000),
        cancelRequested: false,
        trigger: "manual",
        threadId: "thread-live-1",
        completedAt: null,
      },
    ],
  };
}

function mountApp() {
  const ready = signal(false);
  const scenario = signal("default");
  const away = signal(false);
  const viewportWidth = signal(1280);
  const stats = signal({
    subscribeCalls: 0,
    listCalls: 0,
    readCalls: 0,
    editCalls: 0,
    editedTitle: "",
    createCalls: 0,
    createdProject: "",
    readProject: "",
    createId: "",
    receiptIds: [] as string[],
    receiptCalls: 0,
    runHistoryCalls: 0,
    openedThreads: [] as string[],
    copiedTexts: [] as string[],
  });

  let records = makeAuditRecords();
  let streamSeq = 1;
  let viewEpoch = "epoch-1";
  let recovery: { backupPath: string; recoveredAt: number } | undefined;
  let editConflictArmed = false;
  let dropNextCreate = false;
  const listeners = new Set<(event: ScheduleEvent) => void>();

  const bumpStat = (patch: Partial<ReturnType<typeof stats>>) => {
    stats.set({ ...stats(), ...patch });
  };

  const emitChanged = (ev: ScheduleEvent) => {
    for (const listener of listeners) listener(ev);
  };

  const scheduleApi: ScheduleApi = {
    async call(method, params) {
      if (method === "schedules.subscribe") {
        bumpStat({ subscribeCalls: stats().subscribeCalls + 1 });
        return {
          tasks: records,
          warnings: AUDIT_WARNINGS,
          ...(recovery ? { schedulesRecovery: recovery } : {}),
          streamSeq,
          viewEpoch,
          subscriptionId: `sub-${stats().subscribeCalls}`,
        } as never;
      }
      if (method === "schedules.list") {
        bumpStat({ listCalls: stats().listCalls + 1 });
        return {
          tasks: records,
          warnings: AUDIT_WARNINGS,
          ...(recovery ? { schedulesRecovery: recovery } : {}),
          streamSeq,
          viewEpoch,
          subscriptionId: `sub-${stats().subscribeCalls}`,
        } as never;
      }
      if (method === "schedules.unsubscribe") {
        return { closed: true } as never;
      }
      if (method === "schedules.read") {
        const p = params as { taskId: string };
        bumpStat({ readCalls: stats().readCalls + 1 });
        const found = records.find((r) => r.taskId === p.taskId) ?? records[0];
        bumpStat({ readProject: found.projectId ?? "" });
        return { task: found } as never;
      }
      if (method === "schedules.runHistory") {
        const p = params as { taskId: string; runId: string };
        bumpStat({ runHistoryCalls: stats().runHistoryCalls + 1 });
        return {
          taskId: p.taskId,
          runId: p.runId,
          messages: ["[global_internal] 巡检完成：发现 2 项更新"],
        } as never;
      }
      if (method === "schedules.edit") {
        const p = params as { taskId: string; title: string; objective: string; expectedRevision: number };
        bumpStat({ editCalls: stats().editCalls + 1, editedTitle: p.title });
        if (editConflictArmed) {
          editConflictArmed = false;
          records = records.map((r) =>
            r.taskId === p.taskId
              ? { ...r, revision: r.revision + 1, title: "远端已更新的新标题" }
              : r,
          );
          return { taskId: p.taskId, status: "rejected", error: "revision_conflict" } as never;
        }
        records = records.map((r) =>
          r.taskId === p.taskId
            ? { ...r, revision: r.revision + 1, title: p.title, objective: p.objective }
            : r,
        );
        return { taskId: p.taskId, revision: p.expectedRevision + 1, status: "completed" } as never;
      }
      if (method === "schedules.create") {
        const p = params as { requestId: string; projectId?: string; objective: string };
        if (scenario() === "empty") {
          records = [{ ...makeAuditRecords()[2], taskId: "task-created-99", objective: p.objective }];
        }
        bumpStat({ createCalls: stats().createCalls + 1, createdProject: p.projectId, createId: p.requestId });
        if (scenario() === "alias" && p.projectId === "canonical") {
          records = [{ ...records[0], taskId: "task-created-99", projectId: p.projectId }];
        }
        if (dropNextCreate) {
          dropNextCreate = false;
          throw new Error("Simulated network drop");
        }
        return { taskId: "task-created-99", revision: 1, status: "completed" } as never;
      }
      if (method === "schedules.receipt") {
        const p = params as { method: string; requestId: string };
        bumpStat({ receiptCalls: stats().receiptCalls + 1, receiptIds: [...stats().receiptIds, p.method + ":" + p.requestId] });
        if (scenario() === "unsettled" && stats().receiptCalls < 3) throw Error("receipt unavailable");
        return { taskId: "task-created-99", revision: 1, status: "completed" } as never;
      }
      const p = params as { taskId?: string };
      return { taskId: p.taskId ?? "task-active", revision: 3, status: "completed" } as never;
    },
    listen(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  const host: ShellHostAdapter = {
    authority: () => ({
      hostId: "host-rewrite-test",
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
    connectionIdentity: () => ({ connectionId: "conn-1", generation: "gen-1" }),
    schedules: scheduleApi,
    subscribeShell: async () => {},
    openThread: async () => {
      throw new Error("unused");
    },
    sendTurn: async () => ({ outcome: "stillUnknown" }),
    checkCommandReceipt: async () => ({ outcome: "stillUnknown" }),
    onSessionEvent: () => () => {},
    close: () => {},
  };

  void Storage.getItem("scenario").then((sc) => {
    const mode = sc ?? "default";
    scenario.set(mode);
    if (mode === "with-global-and-running") {
      records = [...makeAuditRecords(), makeGlobalTaskWithRun(), makeActiveRunningTask()];
    } else if (mode === "empty") {
      records = [];
    } else if (mode === "long-title") {
      records[0].title = "a".repeat(68);
    } else if (mode === "conflict") {
      editConflictArmed = true;
    } else if (mode === "drop-create" || mode === "unsettled") {
      dropNextCreate = true;
    } else if (mode === "recovery-v1") {
      recovery = { backupPath: "/tmp/areal-backup-1.json", recoveredAt: 1798000000 };
    } else if (mode === "recovery-v2") {
      recovery = { backupPath: "/tmp/areal-backup-2.json", recoveredAt: 1798009999 };
    } else if (mode === "width-1024") {
      viewportWidth.set(1024);
    } else if (mode === "width-640") {
      viewportWidth.set(640);
    }
    ready.set(true);
  });

  mount(() => (
    <Window id="main" title="Scheduled Tasks Rewrite Probe" defaultSize={{ width: 1280, height: 900 }}>
      {() => {
        if (!ready()) return <View class="flex-1 bg-background" />;
        const mode = scenario();
        if (away()) return <Button testID="probe.back" onPress={() => away.set(false)}>Back</Button>;

        if (mode === "in-thread") {
          const normalized = makeAuditRecords().map((r) =>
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
            <View testID="probe.inThread" class="flex-1 bg-background p-8 flex-col gap-4">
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

        return (
          <View class="flex-1 flex-col bg-background">
            <View class="flex-1 min-h-0 flex-col">
              <ScheduledTasksWorkspace
                host={host}
                projects={mode === "alias" ? [{
                  projectId: "canonical", name: "Bound Project",
                  alias: { projectId: "legacy", sourceId: "local" },
                }] : AUDIT_PROJECTS}
                locale={mode === "en" ? "en" : "zh-CN"}
                viewportWidth={viewportWidth()}
                nowMs={AUDIT_NOW_MS}
                clipboardWriter={async (text) => {
                  bumpStat({ copiedTexts: [...stats().copiedTexts, text] });
                  return "written";
                }}
                chrome={{
                  sidebarVisible: true,
                  headerPaddingLeft: 12,
                  onBackToChat: () => {},
                }}
                navigation={{
                  allocateNavEpoch: () => 1,
                  getCurrentNavEpoch: () => 1,
                  getLiveServiceGeneration: () => "svc-1",
                  openResolvedThread: async (target) => {
                    bumpStat({
                      openedThreads: [
                        ...stats().openedThreads,
                        `${target.projectId}:${target.threadId}`,
                      ],
                    });
                    return true;
                  },
                }}
              />
            </View>
            {/* Hidden deterministic triggers & telemetry for headless verification */}
            <View class="flex-row items-center gap-1 px-2 py-0.5 bg-surface border-t border-border">
              <Button
                size="xs"
                variant="ghost"
                testID="probe.pushSeqAdvance"
                onPress={() => {
                  const prev = streamSeq;
                  streamSeq += 1;
                  records = [
                    ...records,
                    {
                      ...makeAuditRecords()[2],
                      taskId: "task-pushed-seq",
                      title: "实时推送新增任务",
                    },
                  ];
                  emitChanged({
                    event: "schedules.changed",
                    subscriptionId: `sub-${stats().subscribeCalls}`,
                    viewEpoch,
                    prevStreamSeq: prev,
                    streamSeq,
                  });
                }}
              >
                PushSeq
              </Button>
              <Button
                size="xs"
                variant="ghost"
                testID="probe.pushEpochGap"
                onPress={() => {
                  viewEpoch = "epoch-2";
                  streamSeq = 10;
                  emitChanged({
                    event: "schedules.changed",
                    subscriptionId: `sub-${stats().subscribeCalls}`,
                    viewEpoch,
                    prevStreamSeq: 9,
                    streamSeq: 10,
                  });
                }}
              >
                PushGap
              </Button>
              {mode === "unsettled" ? <Button testID="probe.away" onPress={() => away.set(true)}>Leave</Button> : null}
              <Text testID="probe.stats" class="text-[10px] text-muted-foreground">
                {() => JSON.stringify(stats())}
              </Text>
            </View>
          </View>
        );
      }}
    </Window>
  ));
}

mountApp();
