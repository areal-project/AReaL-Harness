import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import type { ShellHostAdapter } from "../features/chat/types";
import { NativeTasksWorkspace, TaskDraftPanel, type NativeTaskProjectRef } from "../features/tasks";
import { WINDOW_BACKDROP } from "../ui-kit/design";
import { createTasksParityFixture } from "./visual/tasksParityFixtures";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export type R1ProbeScenario =
  | "draft-independent-coexist"
  | "draft-independent-empty"
  | "draft-independent-prepare-fail"
  | "draft-independent-remount"
  | "draft-independent-retry"
  | "draft-switch-busy"
  | "workspace-r1-guards";

export function mountTasksR1Probe(scenario: R1ProbeScenario) {
  const fx = createTasksParityFixture();
  const baseRead = fx.host.workbenchRead!.bind(fx.host);
  const baseWrite = fx.host.workbenchWrite!.bind(fx.host);

  const trace = signal<Record<string, unknown>>({
    prepareCalls: 0,
    prepareIds: [] as string[],
    receiptChecks: [] as Array<{ projectId: string; requestId: string }>,
    draftFrames: [] as Array<{ op: string; projectId: string; cwd?: string }>,
    updatePayloads: [] as Array<Record<string, unknown>>,
    stopCalls: 0,
    replyCalls: 0,
    questionChecks: 0,
    questionCheckIds: [] as string[],
    questionAnswers: null as Record<string, string> | null,
    detailLoads: 0,
    moreRunsCalls: 0,
  });

  const patchTrace = (fn: (prev: Record<string, unknown>) => Record<string, unknown>) => {
    trace.set(fn({ ...trace() }));
  };

  if (scenario.startsWith("draft-")) {
    const projects: NativeTaskProjectRef[] =
      scenario === "draft-independent-empty"
        ? []
        : [
            { projectId: "proj-alpha", name: "Alpha Repo", alias: { sourceId: "src-r1", projectId: "proj-alpha" } },
            { projectId: "proj-beta", name: "Beta Repo", alias: { sourceId: "src-r1", projectId: "proj-beta" } },
          ];

    let holdGate: (() => void) | null = null;
    const hold = () =>
      new Promise<void>((res) => {
        holdGate = res;
      });
    const busyMode = signal<"starting" | "sending" | "confirming" | "checking" | "none">("none");
    const panelMountEpoch = signal(1);
    const prepareOwnerByReqId = new Map<string, { projectId: string; cwd: string }>();
    let prepareSeq = 0;
    const retry = scenario === "draft-independent-retry";
    const starts: string[] = [];

    const draftHost: ShellHostAdapter = {
      ...fx.host,
      liveServiceGeneration: () => "gen-r1",
      workbenchRead: (async <T,>(
        method: Parameters<NonNullable<ShellHostAdapter["workbenchRead"]>>[0],
        params: Record<string, unknown>,
      ): Promise<T> => {
        if (method === "desktop.command" && params.command === "projectless") {
          const req = (params.request ?? {}) as Record<string, unknown>;
          if (req.operation === "prepare") {
            const reqId = String(req.requestId ?? "");
            patchTrace((t) => ({
              ...t,
              prepareCalls: Number(t.prepareCalls) + 1,
              prepareIds: [...(t.prepareIds as string[]), reqId],
            }));
            if (scenario === "draft-independent-prepare-fail") {
              throw new Error("Scratch prepare denied");
            }
            if (scenario === "draft-independent-remount" || retry) {
              let assigned = prepareOwnerByReqId.get(reqId);
              if (!assigned) {
                prepareSeq += 1;
                assigned = {
                  projectId: `proj-scratch-distinct-${prepareSeq}`,
                  cwd: `/workspace/scratch/distinct-${prepareSeq}`,
                };
                prepareOwnerByReqId.set(reqId, assigned);
              }
              return assigned as unknown as T;
            }
            return {
              projectId: "proj-scratch-frozen",
              cwd: "/workspace/scratch/frozen-1",
            } as unknown as T;
          }
          if (req.operation === "catalog") {
            return {
              models: [
                {
                  providerId: "openai",
                  providerName: "OpenAI",
                  modelId: "gpt-5.4",
                  displayName: "GPT-5.4",
                  available: true,
                  reasoningEffortOptions: ["low", "high"],
                },
              ],
            } as unknown as T;
          }
        }
        if (method === "desktop.command" && params.command === "manage") {
          const req = (params.request ?? {}) as Record<string, unknown>;
          const op = String(req.operation ?? "");
          const pid = String(req.projectId ?? "");
          patchTrace((t) => ({
            ...t,
            draftFrames: [
              ...(t.draftFrames as Array<{ op: string; projectId: string; cwd?: string }>),
              { op, projectId: pid, ...(typeof req.cwd === "string" ? { cwd: req.cwd } : {}) },
            ],
          }));
          if (scenario === "draft-switch-busy" && pid === "proj-alpha") {
            if (
              (busyMode() === "starting" && op === "taskDraftStart") ||
              (busyMode() === "sending" && op === "taskDraftSend") ||
              (busyMode() === "confirming" && op === "taskDraftConfirm")
            ) {
              await hold();
              throw new Error("aborted after project switch");
            }
          }
          if (op === "taskDraftStart") {
            if (retry) {
              starts.push(String(req.draftId));
              patchTrace((t) => ({ ...t, starts: [...starts] }));
              if (starts.length === 1) {
                throw Object.assign(new Error("Start rejected"), { code: "TASK_REJECTED" });
              }
              throw new Error("Lost start ack");
            }
            return { threadId: `th-${pid}`, requestId: String(req.draftId ?? "d1") } as unknown as T;
          }
          if (op === "taskDraftSend") {
            return { threadId: `th-${pid}`, turnId: "tu-1" } as unknown as T;
          }
          if (op === "taskDraftRead") {
            return {
              ...clone(fx.draftView),
              threadId: `th-${pid}`,
              turnId: "tu-1",
            } as unknown as T;
          }
          if (op === "taskDraftConfirm") {
            if (scenario === "draft-independent-remount") {
              throw new Error("Lost confirm ack for independent draft");
            }
            return { ...clone(fx.weeklyTaskFull), id: `created-${pid}` } as unknown as T;
          }
        }
        if (method === "tasks.read" && params.operation === "receipt") {
          patchTrace((t) => ({
            ...t,
            receiptChecks: [
              ...(t.receiptChecks as Array<{ projectId: string; requestId: string }>),
              {
                projectId: String(params.projectId ?? ""),
                requestId: String(params.requestId ?? ""),
              },
            ],
          }));
          if (retry) return { requestId: params.requestId, submissionUnknown: true } as T;
          if (scenario === "draft-switch-busy" && busyMode() === "checking") {
            await hold();
          }
          return {
            requestId: String(params.requestId ?? ""),
            submissionUnknown: false,
            receipt: {
              ...clone(fx.weeklyTaskFull),
              id: `created-${String(params.projectId ?? "ind")}`,
            },
          } as unknown as T;
        }
        return baseRead<T>(method, params);
      }) as ShellHostAdapter["workbenchRead"],
      composerModels: async (projectId: string) => ({
        projectId,
        gatewayGeneration: "gw-tasks-s4",
        grantRevision: 1,
        models: [
          {
            providerId: projectId === "proj-beta" ? "anthropic" : "openai",
            providerName: projectId === "proj-beta" ? "Anthropic" : "OpenAI",
            modelId: projectId === "proj-beta" ? "claude-sonnet-4" : "gpt-5.4",
            displayName: projectId === "proj-beta" ? "Claude Sonnet 4" : "GPT-5.4",
            available: true,
            reasoningEffortOptions: ["low", "high"],
          },
        ],
      }),
    };

    mount(() => (
      <Window id="main" title="R1 Draft Probe" backdrop={WINDOW_BACKDROP} defaultSize={{ width: 1080, height: 900 }}>
        <View style={{ flex: 1, padding: 12, gap: 8 }}>
          {scenario === "draft-switch-busy" ? (
            <View style={{ flexDirection: "row", gap: 6 }}>
              {(["starting", "sending", "confirming", "checking", "none"] as const).map((m) => (
                <Button
                  testID={`probe.busy.${m}`}
                  size="xs"
                  variant="outline"
                  onPress={() => busyMode.set(m)}
                >
                  {m}
                </Button>
              ))}
              <Button
                testID="probe.releaseHold"
                size="xs"
                variant="outline"
                onPress={() => {
                  const fn = holdGate;
                  holdGate = null;
                  fn?.();
                }}
              >
                release
              </Button>
            </View>
          ) : null}
          {scenario === "draft-independent-remount" || retry ? (
            <View style={{ flexDirection: "row", gap: 6 }}>
              <Button
                testID="probe.remount"
                size="xs"
                variant="outline"
                onPress={() => panelMountEpoch.set(panelMountEpoch() + 1)}
              >
                remount
              </Button>
            </View>
          ) : null}
          {() => {
            void panelMountEpoch();
            return (
              <TaskDraftPanel
                host={draftHost}
                projects={projects}
                locale="en"
                onCreated={() => {}}
                onClose={() => {}}
              />
            );
          }}
          <View style={{ height: 1, overflow: "hidden" }}>
            <Text testID="probe.trace">{() => JSON.stringify(trace())}</Text>
          </View>
        </View>
      </Window>
    ));
    return;
  }

  // workspace-r1-guards: tests P1-2 (unbound edit + catalog error), P1-3 (runActionBusy & loadingMoreRuns reset),
  // P1-4 (orphan answered question UNKNOWN Check), P2-2 (detail failure & run control reread failure),
  // P2-4 (past once objective edit + invalid numeric validation), P2-5 (constructor/prototype/__proto__ UI submit)
  const questionAnsweredAfterLostAck = signal(false);
  const failNextDetail = signal(false);
  const failDetailAt = signal(0);
  const failCatalog = signal(false);
  let detailLoadCount = 0;
  let lastReplyCmdId = "";

  const protoQuestionRead = {
    projectId: "proj-core",
    serviceGeneration: "gen-core-1",
    taskId: "task-weekly-audit",
    runId: "run-weekly-3",
    questionId: "q-weekly-1",
    kind: "asyncQuestion" as const,
    taskPaused: false,
    taskCancelled: false,
    runStatus: "waitingForInput",
    status: "pending",
    expiresAt: null,
    complete: true,
    questions: [
      { id: "constructor", title: "Choose constructor mode", options: ["strict", "loose"], allowFreeText: false },
      { id: "prototype", title: "Prototype note", options: [], allowFreeText: true },
      { id: "__proto__", title: "Proto flag", options: ["safe"], allowFreeText: true },
    ],
  };

  const wsHost: ShellHostAdapter = {
    ...fx.host,
    workbenchRead: (async <T,>(
      method: Parameters<NonNullable<ShellHostAdapter["workbenchRead"]>>[0],
      params: Record<string, unknown>,
    ): Promise<T> => {
      if (method === "desktop.command" && params.command === "projectless") {
        if (failCatalog()) throw new Error("Catalog offline");
      }
      if (method === "manage.read" && params.operation === "task") {
        detailLoadCount += 1;
        patchTrace((t) => ({ ...t, detailLoads: detailLoadCount }));
        if (failNextDetail() || (failDetailAt() > 0 && detailLoadCount === failDetailAt())) {
          failNextDetail.set(false);
          failDetailAt.set(0);
          throw new Error("Authoritative detail unavailable");
        }
        if (String(params.taskId ?? "") === "task-monthly-docs") {
          // Unbound past-once task for P1-2 & P2-4
          const raw = await baseRead<Record<string, unknown>>(method, params);
          return {
            ...raw,
            paused: false,
            cancelled: false,
            model: null,
            parameters: null,
            scheduleV2: {
              version: 1,
              rule: { kind: "once", at: 1700000037 },
              misfire: { kind: "coalesce" },
              overlap: "skip",
            },
          } as unknown as T;
        }
      }
      if (method === "manage.read" && params.operation === "taskRuns") {
        if (params.cursor) {
          patchTrace((t) => ({ ...t, moreRunsCalls: Number(t.moreRunsCalls) + 1 }));
        }
      }
      if (method === "desktop.command" && params.command === "manage") {
        const req = (params.request ?? {}) as Record<string, unknown>;
        if (req.operation === "taskChannel" && questionAnsweredAfterLostAck()) {
          const ch = await baseRead<{ data: Array<Record<string, unknown>> }>(method, params);
          return {
            ...ch,
            data: ch.data.map((m) =>
              m.id === "q-weekly-1" ? { ...m, status: "answered" } : m,
            ),
          } as unknown as T;
        }
      }
      return baseRead<T>(method, params);
    }) as ShellHostAdapter["workbenchRead"],
    workbenchWrite: (async <T,>(
      method: Parameters<NonNullable<ShellHostAdapter["workbenchWrite"]>>[0],
      params: Record<string, unknown>,
      options: { commandId: string; expectedConnectionId?: string },
    ) => {
      if (method === "manage.command" && params.operation === "taskUpdate") {
        patchTrace((t) => ({
          ...t,
          updatePayloads: [...(t.updatePayloads as Array<Record<string, unknown>>), clone(params)],
        }));
      }
      if (method === "manage.command" && params.operation === "taskStopRun") {
        patchTrace((t) => ({ ...t, stopCalls: Number(t.stopCalls) + 1 }));
      }
      return baseWrite<T>(method, params, options);
    }) as ShellHostAdapter["workbenchWrite"],
    composerModels: async (projectId: string, gen: string) => {
      if (failCatalog()) throw new Error("Catalog offline");
      return fx.host.composerModels!(projectId, gen);
    },
    readTaskQuestion: async () => clone(protoQuestionRead),
    replyTaskQuestion: async (
      _pid: string,
      _gen: string,
      payload: { answers: Record<string, string> },
      commandId: string,
    ) => {
      lastReplyCmdId = commandId;
      const entries = Object.keys(payload.answers).map((k) => [k, payload.answers[k]]);
      patchTrace((t) => ({
        ...t,
        replyCalls: Number(t.replyCalls) + 1,
        questionAnswerEntries: entries,
      }));
      // Simulate lost ack + question immediately transitioning to answered on server
      questionAnsweredAfterLostAck.set(true);
      throw new Error("Lost reply ack");
    },
    readFrozenReceipt: async (_pid: string, commandId: string) => {
      patchTrace((t) => ({
        ...t,
        questionChecks: Number(t.questionChecks) + 1,
        questionCheckIds: [...(t.questionCheckIds as string[]), commandId],
      }));
      return {
        commandId,
        method: "task.question.reply",
        submissionUnknown: false,
        admissionState: "accepted",
        target: {
          taskId: "task-weekly-audit",
          runId: "run-weekly-3",
          questionId: "q-weekly-1",
        },
        receipt: {
          accepted: true,
          taskId: "task-weekly-audit",
          runId: "run-weekly-3",
          messageId: "msg-r1-ans",
          channelSequence: 4,
        },
      };
    },
  };

  mount(() => (
    <Window id="main" title="R1 Workspace Guards Probe" backdrop={WINDOW_BACKDROP} defaultSize={{ width: 1180, height: 1080 }}>
      <View style={{ flex: 1 }}>
        <NativeTasksWorkspace
          host={wsHost}
          projects={fx.projects}
          locale="en"
          chrome={{
            sidebarVisible: true,
            headerPaddingLeft: 16,
            onBackToChat: () => {},
          }}
          navigation={{
            allocateNavEpoch: () => 1,
            getCurrentNavEpoch: () => 1,
            getLiveServiceGeneration: (pid) => (pid === "proj-docs" ? "gen-docs-1" : "gen-core-1"),
            openResolvedThread: async () => true,
          }}
        />
        <View style={{ position: "absolute", top: 6, left: 260, flexDirection: "row", gap: 6 }}>
          <Button testID="probe.failDetail" size="xs" variant="outline" onPress={() => failNextDetail.set(true)}>
            failDetail
          </Button>
          <Button testID="probe.armFailDetail6" size="xs" variant="outline" onPress={() => failDetailAt.set(6)}>
            armFail6
          </Button>
          <Button testID="probe.failCatalog" size="xs" variant="outline" onPress={() => failCatalog.set(true)}>
            failCatalog
          </Button>
          <Button testID="probe.okCatalog" size="xs" variant="outline" onPress={() => failCatalog.set(false)}>
            okCatalog
          </Button>
          <Text testID="probe.lastReplyCmdId">{() => lastReplyCmdId}</Text>
        </View>
        <View style={{ height: 1, overflow: "hidden" }}>
          <Text testID="probe.trace">{() => JSON.stringify(trace())}</Text>
        </View>
      </View>
    </Window>
  ));
}
