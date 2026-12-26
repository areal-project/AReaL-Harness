import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import type { ShellHostAdapter } from "../features/chat/types";
import { NativeTasksWorkspace } from "../features/tasks";
import { WINDOW_BACKDROP } from "../ui-kit/design";
import { createTasksParityFixture } from "./visual/tasksParityFixtures";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export type TasksParityProbeMode = "main" | "empty" | "draft" | "interactions" | "readonly" | "partial";

export function mountTasksParityProbe(mode: TasksParityProbeMode) {
  const fixture = createTasksParityFixture({
    empty: mode === "empty" || mode === "draft",
    readOnly: mode === "readonly",
    canStopTaskRun: mode !== "readonly",
    canAnswer: mode !== "readonly",
    canSend: mode !== "readonly",
  });

  const stats = signal({
    coreMaxLimit: 0,
    resumedDocs: false,
    writeCount: 0,
    previewCalls: 0,
    stopCalls: 0,
    stopChecked: 0,
    replyCalls: 0,
    replyChecked: 0,
    draftConfirmCalls: 0,
    draftReceiptChecks: 0,
    historyLoads: 0,
    unwatchCalls: 0,
    watchedCiRun: false,
    jumpedWeekly: false,
  });

  const bump = (patch: Partial<ReturnType<typeof stats>>) => {
    stats.set({ ...stats(), ...patch });
  };

  let host: ShellHostAdapter = fixture.host;

  if (mode === "partial") {
    const authority = host.authority!()!;
    host = { ...host, authority: () => ({
      ...authority, capabilities: { ...authority.capabilities, managementRestartRequired: true },
    }) };
  }
  if (mode === "interactions" || mode === "readonly") {
    let failDocsOnce = mode === "interactions";
    let draftPolls = 0;
    const baseRead = fixture.host.workbenchRead!.bind(fixture.host);
    const baseWrite = fixture.host.workbenchWrite!.bind(fixture.host);

    const unavailableModels = [
      {
        providerId: "openai",
        providerName: "OpenAI",
        modelId: "gpt-5.4",
        displayName: "GPT-5.4",
        available: false,
        unavailableReason: "Provider disabled in test",
        reasoningEffortOptions: ["low", "medium", "high"],
      },
      {
        providerId: "anthropic",
        providerName: "Anthropic",
        modelId: "claude-sonnet-4",
        displayName: "Claude Sonnet 4",
        available: true,
        reasoningEffortOptions: ["low", "medium", "high"],
      },
    ];

    host = {
      ...fixture.host,
      workbenchRead: (async <T,>(
        method: Parameters<NonNullable<ShellHostAdapter["workbenchRead"]>>[0],
        params: Record<string, unknown>,
      ): Promise<T> => {
        if (method === "tasks.read" && params.projectId === "proj-docs" && failDocsOnce) {
          failDocsOnce = false;
          throw new Error("Docs core temporarily unreachable");
        }
        if (method === "tasks.read" && params.projectId === "proj-core") {
          const lim = Number(params.limit ?? 0);
          if (lim > stats().coreMaxLimit) bump({ coreMaxLimit: lim });
        }
        if (method === "manage.read" && params.operation === "taskSchedulePreview") {
          bump({ previewCalls: stats().previewCalls + 1 });
        }
        if (method === "manage.read" && params.operation === "task") {
          const full = await baseRead<Record<string, unknown>>(method, params);
          if (String(params.taskId ?? "") === "task-weekly-audit") {
            const runs = full.runs as Array<{ usage: Record<string, unknown> }>;
            for (const r of runs) {
              if (r && r.usage) delete r.usage.cachedInputTokens;
            }
          }
          return full as unknown as T;
        }
        if (method === "manage.read" && params.operation === "taskRuns" && !params.cursor) {
          const page = await baseRead<{ data: Array<{ usage: Record<string, unknown> }> }>(
            method,
            params,
          );
          if (String(params.taskId ?? "") === "task-weekly-audit" && page.data[0]?.usage) {
            delete page.data[0].usage.cachedInputTokens;
          }
          return page as unknown as T;
        }
        if (method === "desktop.command") {
          if (params.command === "connect") {
            const req = (params.request ?? {}) as Record<string, unknown>;
            if (req.projectId === "proj-docs" && req.resumeScheduling === true) {
              bump({ resumedDocs: true });
            }
            return {
              projectId: String(req.projectId ?? "proj-docs"),
              state: "ready",
            } as unknown as T;
          }
          if (params.command === "projectless" && mode === "interactions") {
            const req = (params.request ?? {}) as Record<string, unknown>;
            if (req.operation === "catalog") {
              return { models: clone(unavailableModels) } as unknown as T;
            }
          }
          const req = (params.request ?? {}) as Record<string, unknown>;
          if (req.operation === "taskDraftRead") {
            draftPolls += 1;
            if (draftPolls === 1) {
              return {
                ...clone(fixture.draftView),
                running: true,
                proposal: null,
                digest: null,
              } as unknown as T;
            }
            return clone(fixture.draftView) as unknown as T;
          }
          if (req.operation === "taskDraftConfirm") {
            bump({ draftConfirmCalls: stats().draftConfirmCalls + 1 });
            throw new Error("Connection lost waiting for draft confirm ack");
          }
        }
        if (method === "tasks.read" && params.operation === "receipt") {
          bump({ draftReceiptChecks: stats().draftReceiptChecks + 1 });
          return {
            requestId: String(params.requestId ?? ""),
            submissionUnknown: false,
            receipt: clone(fixture.weeklyTaskFull),
          } as unknown as T;
        }
        return baseRead<T>(method, params);
      }) as ShellHostAdapter["workbenchRead"],
      workbenchWrite: (async <T,>(
        method: Parameters<NonNullable<ShellHostAdapter["workbenchWrite"]>>[0],
        params: Record<string, unknown>,
        options: { commandId: string; expectedConnectionId?: string },
      ) => {
        if (method === "manage.command" && params.operation === "taskStopRun") {
          bump({ stopCalls: stats().stopCalls + 1 });
          throw new Error("Lost stop ack");
        }
        bump({ writeCount: stats().writeCount + 1 });
        return baseWrite<T>(method, params, options);
      }) as ShellHostAdapter["workbenchWrite"],
      readWorkbenchCommandReceipt: async () => {
        bump({ stopChecked: stats().stopChecked + 1 });
        return {
          status: "accepted" as const,
          receipt: { ...clone(fixture.weeklyTaskFull), revision: fixture.weeklyTaskFull.revision + 1 },
        };
      },
      readFrozenReceipt: async (_projectId: string, commandId: string) => {
        bump({ replyChecked: stats().replyChecked + 1 });
        return {
          commandId,
          method: "task.question.reply",
          submissionUnknown: false,
          target: {
            taskId: "task-weekly-audit",
            runId: "run-weekly-3",
            questionId: "q-weekly-1",
          },
          admissionState: "accepted",
          receipt: {
            accepted: true,
            taskId: "task-weekly-audit",
            runId: "run-weekly-3",
            messageId: "msg-reply-1",
            channelSequence: 4,
          },
        };
      },
      composerModels: async (projectId: string) => ({
        projectId,
        gatewayGeneration: "gw-tasks-s4",
        grantRevision: 1,
        models:
          mode === "interactions"
            ? clone(unavailableModels)
            : (await fixture.host.composerModels!(projectId, "gen-core-1")).models,
      }),
      replyTaskQuestion: async () => {
        bump({ replyCalls: stats().replyCalls + 1 });
        throw new Error("Lost question reply ack");
      },
      watchThread: async (projectId, threadId, serviceGeneration) => {
        if (threadId === "thread-ci-run-1") bump({ watchedCiRun: true });
        return fixture.host.watchThread!(projectId, threadId, serviceGeneration);
      },
      unwatchThread: async (identity) => {
        bump({ unwatchCalls: stats().unwatchCalls + 1 });
        return fixture.host.unwatchThread!(identity);
      },
      actions: (identity) => {
        const inner = fixture.host.actions!(identity);
        return {
          ...inner,
          history: async (cursor: string, sequence: number) => {
            bump({ historyLoads: stats().historyLoads + 1 });
            return inner.history(cursor, sequence);
          },
        };
      },
    };
  }

  mount(() => (
    <Window
      id="main"
      title="AReaL Tasks Parity Probe"
      backdrop={WINDOW_BACKDROP}
      defaultSize={{ width: 1180, height: 1080 }}
    >
      <View style={{ flex: 1 }}>
        <NativeTasksWorkspace
          host={host}
          projects={fixture.projects}
          locale="en"
          readOnly={mode === "readonly"}
          chrome={{
            sidebarVisible: true,
            headerPaddingLeft: 16,
            onBackToChat: () => {},
          }}
          navigation={{
            allocateNavEpoch: () => 1,
            getCurrentNavEpoch: () => 1,
            getLiveServiceGeneration: (pid) =>
              pid === "proj-docs" ? "gen-docs-1" : "gen-core-1",
            openResolvedThread: async ({ threadId }) => {
              if (threadId === "thread-task-weekly") bump({ jumpedWeekly: true });
              return true;
            },
          }}
          initial={{
            draftOpen: mode === "draft",
            draftView: mode === "draft" ? fixture.draftView : undefined,
          }}
        />
        {mode === "interactions" || mode === "readonly" ? (
          <View style={{ height: 1, overflow: "hidden" }}>
            <Text testID="probe.stats">{() => JSON.stringify(stats())}</Text>
          </View>
        ) : null}
      </View>
    </Window>
  ));
}
