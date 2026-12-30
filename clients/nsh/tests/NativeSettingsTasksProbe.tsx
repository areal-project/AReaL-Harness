import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell, createThreadPersistenceStore } from "../app-shell/AppShell";
import type { WorkbenchHost } from "../app-shell/contracts";
import type { ScheduleRecord } from "../../client-ts/generated/host-protocol";
import type { ScheduleApi, ShellFrame, WorkbenchWriteMethod } from "../features/chat/types";
import type { TerminalChannelLike } from "../features/terminal/TerminalPane";
import { NativeSettingsView } from "../features/settings";
import {
  ScheduledTasksWorkspace,
  resetPendingTaskCreateStoreForTests,
  type NativeTaskRecord,
} from "../features/tasks";
import type { ScopedAppearancePreference } from "../features/surfaces/ManageWindow";
import { WINDOW_BACKDROP } from "../ui-kit/design";

export type ProbeMode = "settings" | "settings-readonly" | "tasks" | "shell-pty";

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    async getItem(key: string) {
      return map.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

export const SAMPLE_SCHEDULE_RECORDS: ScheduleRecord[] = [
  {
    taskId: "task-nightly-bench",
    scopeKind: "project",
    projectId: "proj-areal",
    revision: 3,
    title: "Run nightly Rust Core & NSH visual matrix verification",
    objective:
      "Run nightly Rust Core & NSH visual matrix verification and summarize any contrast or layout regressions",
    schedule: {
      version: 1,
      overlap: "skip",
      misfire: { kind: "coalesce" },
      rule: {
        kind: "calendar",
        frequency: "daily",
        interval: 1,
        localTime: "02:30",
        timeZone: "Asia/Shanghai",
        anchorDate: "2026-12-01",
      },
    },
    paused: false,
    nextRunAt: 1797865200,
    healthState: "healthy",
    healthReason: null,
    importBlocked: false,
    sourceThreadId: null,
    threadId: "thread-task-101",
    tokenBudget: 200_000,
    maxTurns: 20,
    maxActiveSeconds: 1800,
    tokensUsed: 12_400,
    reservedTokens: 0,
    remainingBudget: 187_600,
    deleteRequested: false,
    runs: [
      {
        runId: "run-101",
        status: "completed",
        scheduledAt: 1797778800,
        cancelRequested: false,
        trigger: "schedule",
        threadId: "thread-task-101",
        completedAt: 1797778920,
      },
      {
        runId: "run-100",
        status: "failed",
        scheduledAt: 1797692400,
        cancelRequested: false,
        trigger: "manual",
        threadId: null,
        completedAt: 1797692455,
      },
    ],
  },
  {
    taskId: "task-worktree-audit",
    scopeKind: "global_internal",
    projectId: null,
    revision: 2,
    title: "Audit stale worktrees across local repositories",
    objective: "Audit stale worktrees across local repositories and prepare cleanup report",
    schedule: {
      version: 1,
      overlap: "skip",
      misfire: { kind: "coalesce" },
      rule: {
        kind: "calendar",
        frequency: "weekly",
        interval: 1,
        localTime: "09:00",
        timeZone: "Asia/Shanghai",
        weekdays: [1],
        anchorDate: "2026-12-01",
      },
    },
    paused: true,
    nextRunAt: null,
    healthState: "healthy",
    healthReason: null,
    importBlocked: false,
    sourceThreadId: null,
    threadId: null,
    tokenBudget: 100_000,
    maxTurns: 12,
    maxActiveSeconds: 1800,
    tokensUsed: 0,
    reservedTokens: 0,
    remainingBudget: 100_000,
    deleteRequested: false,
    runs: [
      {
        runId: "run-201",
        status: "paused",
        scheduledAt: 1797600000,
        cancelRequested: false,
        trigger: "schedule",
        threadId: null,
        completedAt: null,
      },
    ],
  },
];

export const SAMPLE_TASKS: NativeTaskRecord[] = [
  {
    id: "task-nightly-bench",
    projectId: "proj-areal",
    projectName: "AReaL-Harness",
    scope: "project",
    objective:
      "Run nightly Rust Core & NSH visual matrix verification and summarize any contrast or layout regressions",
    paused: false,
    enabled: true,
    cancelled: false,
    revision: 3,
    runCount: 14,
    delivery: "thread",
    nextRunAt: 1797865200,
    scheduleV2: {
      version: 1,
      overlap: "skip",
      misfire: { kind: "coalesce" },
      rule: {
        kind: "calendar",
        frequency: "daily",
        interval: 1,
        localTime: "02:30",
        timeZone: "Asia/Shanghai",
      },
    },
    latestRun: {
      id: "run-101",
      status: "completed",
      scheduledAt: 1797778800,
      startedAt: 1797778801,
      completedAt: 1797778920,
      threadId: "thread-task-101",
      trigger: "schedule",
    },
    runs: [
      {
        id: "run-101",
        status: "completed",
        scheduledAt: 1797778800,
        startedAt: 1797778801,
        completedAt: 1797778920,
        threadId: "thread-task-101",
        trigger: "schedule",
      },
      {
        id: "run-100",
        status: "failed",
        scheduledAt: 1797692400,
        startedAt: 1797692402,
        completedAt: 1797692455,
        reason: "Offline fixture check failed before core thread attachment",
        trigger: "manual",
      },
    ],
  },
  {
    id: "task-worktree-audit",
    projectId: "proj-independent",
    scope: "independent",
    objective: "Audit stale worktrees across local repositories and prepare cleanup report",
    paused: true,
    enabled: false,
    cancelled: false,
    revision: 2,
    runCount: 4,
    delivery: "newThread",
    nextRunAt: null,
    scheduleV2: {
      version: 1,
      overlap: "skip",
      misfire: { kind: "coalesce" },
      rule: {
        kind: "calendar",
        frequency: "weekly",
        interval: 1,
        localTime: "09:00",
        timeZone: "Asia/Shanghai",
        weekdays: [1],
      },
    },
    latestRun: {
      id: "run-201",
      status: "paused",
      scheduledAt: 1797600000,
      trigger: "schedule",
    },
  },
];

export function createMockWorkbenchHost(options?: {
  workbench?: Promise<string | null | undefined>;
  readOnly?: boolean;
  olderHost?: boolean;
  partialHost?: boolean;
  enableSchedules?: boolean;
  canSend?: boolean;
  failProjectModels?: boolean;
  unknownNextWrite?: boolean;
  reconcileStatus?: "accepted" | "rejected" | "stillUnknown";
  taskReceiptOutcome?: "accepted" | "rejected" | "stillUnknown";
  resolveTaskOutcome?: "coreThread" | "inspectorOnly";
  writeMethods?: string[];
  scopedSettingsCapabilities?: { pages: string[]; writableOps: string[] };
  onWrite?: (method: string, params: Record<string, unknown>, commandId: string) => void;
}): WorkbenchHost & {
  writeCalls: Array<{ method: string; params: Record<string, unknown>; commandId: string }>;
  reconcileCalls: Array<{ commandId: string; method: string }>;
  taskReceiptCalls: Array<{ projectId: string; requestId: string }>;
  projectlessCalls: string[];
} {
  const writeCalls: Array<{ method: string; params: Record<string, unknown>; commandId: string }> =
    [];
  const reconcileCalls: Array<{ commandId: string; method: string }> = [];
  const taskReceiptCalls: Array<{ projectId: string; requestId: string }> = [];
  const projectlessCalls: string[] = [];
  let unknownArmed = options?.unknownNextWrite === true;

  const host: WorkbenchHost & {
    writeCalls: typeof writeCalls;
    reconcileCalls: typeof reconcileCalls;
    taskReceiptCalls: typeof taskReceiptCalls;
    projectlessCalls: typeof projectlessCalls;
  } = {
    writeCalls,
    reconcileCalls,
    taskReceiptCalls,
    projectlessCalls,
    authority: () => ({
      hostId: "host-native-test",
      principal: "local-desktop",
      capabilities: {
        canOpen: true,
        canCreate: true,
        canSend: options?.canSend !== undefined ? options.canSend : !options?.readOnly,
        canInterrupt: !options?.readOnly,
        canApprove: !options?.readOnly,
        canLoadHistory: false,
        canCheckReceipt: true,
        canManage: !options?.readOnly,
        canManageSurface: !options?.readOnly && !options?.olderHost,
        canSurfaceBootstrap: !options?.readOnly && !options?.olderHost,
        canSettingsReadOnlyBootstrap: options?.readOnly === true,
        canChooseProjectlessDirectory: !options?.readOnly && !options?.olderHost,
        canTerminal: true,
        hostRestartRequired: options?.olderHost === true,
        managementRestartRequired: options?.partialHost === true,
        restartGuidance: options?.olderHost || options?.partialHost
          ? "Desktop app owns this Host. Restart it from that app when idle. NSH will reconnect automatically."
          : undefined,
        ...(options?.scopedSettingsCapabilities
          ? { scopedSettingsCapabilities: options.scopedSettingsCapabilities }
          : {}),
        writeMethods:
          options?.writeMethods !== undefined
            ? options.writeMethods
            : options?.olderHost
              ? []
              : [
                  "library.command",
                  "worktree.read",
                  "worktree.command",
                  "providers.read",
                  "providers.command",
                  "plugins.read",
                  ...(options?.partialHost ? [] : ["plugins.command"]),
                  "manage.read",
                  "manage.command",
                  "tasks.read",
                  ...(options?.enableSchedules
                    ? [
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
                      ]
                    : []),
                  "desktop.command",
                  "session.control",
                  "project.models",
                  "command.read",
                ],
      },
    }),
    schedules:
      options?.olderHost || !options?.enableSchedules
        ? undefined
        : ({
          async call(method, params) {
            if (method === "schedules.subscribe" || method === "schedules.list") {
              return {
                tasks: SAMPLE_SCHEDULE_RECORDS,
                warnings: [],
                streamSeq: 1,
                viewEpoch: "epoch-native-1",
                subscriptionId: "sub-native-1",
              } as never;
            }
            if (method === "schedules.read") {
              const p = params as { taskId: string };
              const found =
                SAMPLE_SCHEDULE_RECORDS.find((t) => t.taskId === p.taskId) ??
                SAMPLE_SCHEDULE_RECORDS[0];
              return { task: found } as never;
            }
            if (method === "schedules.unsubscribe") {
              return { closed: true } as never;
            }
            if (method === "schedules.runHistory") {
              const p = params as { taskId: string; runId: string };
              return { taskId: p.taskId, runId: p.runId, messages: ["Recorded run output"] } as never;
            }
            if (method === "schedules.create") {
              const p = params as { requestId: string };
              writeCalls.push({ method, params: params as Record<string, unknown>, commandId: p.requestId });
              options?.onWrite?.(method, params as Record<string, unknown>, p.requestId);
              if (unknownArmed) {
                unknownArmed = false;
                throw new Error("Simulated transport drop after dispatch");
              }
              return { taskId: "task-created-1", revision: 1, status: "completed" } as never;
            }
            if (method === "schedules.receipt") {
              return { taskId: "task-created-1", revision: 1, status: "completed" } as never;
            }
            const p = params as { taskId?: string; requestId?: string };
            return { taskId: p.taskId ?? "task-nightly-bench", revision: 4, status: "completed" } as never;
          },
          listen() {
            return () => {};
          },
        } satisfies ScheduleApi),
    httpOrigin: () => "http://127.0.0.1:41909",
    connectionIdentity: () => ({ connectionId: "conn-native-1", generation: "gen-native-1" }),
    liveServiceGeneration: (projectId) => (projectId === "proj-areal" ? "svc-1" : "svc-2"),
    async subscribeShell(listener: (frame: ShellFrame) => void) {
      const scene = await options?.workbench;
      listener({
        connectionId: "conn-native-1",
        gatewayGeneration: "gen-native-1",
        subscriptionId: "shell-native-1",
        sequence: 1,
        snapshot: {
          projects: scene === "empty" ? [] : [
            {
              projectId: "proj-areal",
              name: "AReaL-Harness",
              serviceGeneration: "svc-1",
              summaries: {
                items: [
                  { id: "thread-main", name: "Native UI settings rollout", updatedAt: 5000 },
                  { id: "thread-task-101", name: "Nightly benchmark run #101", updatedAt: 4000 },
                ],
              },
            },
            ...(options?.workbench ? [{ projectId: "B", name: "Beta", serviceGeneration: "svc-2", summaries: {
              items: scene === "terminal" ? [{ id: "thread-beta", name: "Other thread", updatedAt: 3000 }] : [],
            } }] : []),
          ],
          navigation: [
            {
              sourceId: "src-1",
              state: "available",
              settings: {
                preventSleep: true,
                busyEnter: scene === "steer" ? "steer" : "queue",
                terminalInheritSystemProfile: true,
                terminalFontFamily: "SF Mono",
                browserLinkTarget: "external",
                browserLocalTarget: "internal",
                browserFullAddress: false,
                projectlessDirectory: "/workspace/areal-tasks",
              },
            },
          ],
          browserProviderEffective: {
            effectiveMode: "hostChromium",
            configuredMode: "auto",
            reason: "autoResolved",
            restartRequiredToApply: false,
          },
        },
      });
    },
    async openThread(projectId, threadId) {
      return {
        identity: {
          connectionId: "conn-native-1",
          gatewayGeneration: "gen-native-1",
          subscriptionId: `sub-${threadId}`,
          projectId,
          serviceGeneration: projectId === "proj-areal" ? "svc-1" : "svc-2",
          threadId,
          sequence: 1,
        },
        writable: !options?.readOnly,
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            updatedAt: 5000,
            turns: [
              {
                id: "turn-1",
                status: ["steer", "queue"].includes(await options?.workbench ?? "") ? "inProgress" : "completed",
                items: [
                  { id: "a1", type: "agentMessage", text: `Loaded thread ${threadId}` },
                ],
              },
            ],
            desktop: {
              configuration: {
                revision: 2,
                readOnly: options?.readOnly === true,
                model: { providerId: "anthropic", modelId: "claude-sonnet-4" },
                options: { permissionPreset: "autoReview" },
              },
              interactions: [],
            },
          },
          history: { view: "own", complete: true },
        },
      };
    },
    async sendTurn() {
      return { outcome: "accepted", turnId: "turn-ok" };
    },
    async checkCommandReceipt() {
      return { outcome: "accepted", turnId: "turn-ok" };
    },
    async setProjectlessDirectory(path) {
      projectlessCalls.push(path);
      return { directory: path };
    },
    async readWorkbenchCommandReceipt(commandId, method) {
      reconcileCalls.push({ commandId, method });
      return { status: options?.reconcileStatus ?? "accepted" };
    },
    async resolveTaskRunThread({ runId }) {
      if (options?.resolveTaskOutcome === "inspectorOnly" || runId === "run-100") {
        return { kind: "inspectorOnly", reason: "noCoreThread" };
      }
      return {
        kind: "coreThread",
        projectId: "proj-areal",
        serviceGeneration: "svc-1",
        threadId: "thread-task-101",
      };
    },
    async workbenchRead<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      if (options?.workbench && method === "trajectory.read") return { records: [{ id: "upload", turn_id: "turn-1" }] } as T;
      if (options?.workbench && method === "feedback.read") throw Error("offline");
      if (method === "projectless.summary") {
        return {
          directoryConfigured: true,
          directory: "/workspace/areal-tasks",
        } as T;
      }
      if (method === "providers.read") {
        return {
          path: "/workspace/providers.json",
          revision: "prov-rev-4",
          defaultModel: { providerId: "anthropic", modelId: "claude-sonnet-4" },
          credentialStates: { anthropic: "present", openai: "present" },
          credentialSources: { anthropic: "storage", openai: "storage" },
          effective: {},
          projects: [],
          pendingApply: false,
          application: { state: "idle" },
          definitions: [
            {
              id: "anthropic",
              name: "Anthropic",
              kind: "api",
              protocol: "responses",
              baseUrl: "https://api.anthropic.com/v1",
              models: [],
            },
          ],
          data: [
            {
              id: "anthropic",
              name: "Anthropic",
              baseUrl: "https://api.anthropic.com/v1",
              protocol: "responses",
              enabled: true,
              connection: {
                definitionId: "anthropic",
                connectionId: "conn-anthropic",
                billing: "api",
                authentication: "apiKey",
                credentialSource: "storage",
                region: null,
                discovery: { supported: true },
                capabilityDefaults: { tools: true, vision: true, reasoning: true },
              },
              models: [
                {
                  id: "claude-sonnet-4",
                  name: "Claude Sonnet 4",
                  enabled: true,
                  parameters: {},
                  capabilities: { tools: true, vision: true, reasoning: true },
                },
                {
                  id: "claude-opus-4",
                  name: "Claude Opus 4",
                  enabled: true,
                  parameters: {},
                  capabilities: { tools: true, vision: true, reasoning: true },
                },
              ],
            },
            {
              id: "openai",
              name: "OpenAI",
              baseUrl: "https://api.openai.com/v1",
              protocol: "responses",
              enabled: true,
              connection: {
                definitionId: "openai",
                connectionId: "conn-openai",
                billing: "api",
                authentication: "apiKey",
                credentialSource: "storage",
                region: null,
                discovery: { supported: true },
                capabilityDefaults: { tools: true, vision: true, reasoning: true },
              },
              models: [
                {
                  id: "gpt-5.4",
                  name: "GPT-5.4",
                  enabled: true,
                  parameters: {},
                  capabilities: { tools: true, vision: true, reasoning: true },
                },
              ],
            },
          ],
        } as T;
      }
      if (method === "project.models") {
        if (options?.failProjectModels) {
          throw new Error("MODEL_CATALOG_LIMIT_EXCEEDED");
        }
        return { data: [] } as T;
      }
      if (method === "worktree.read") {
        return {
          revision: 7,
          defaultRoot: "/workspace/worktrees",
          settings: {
            worktreeRoot: "/workspace/worktrees",
            branchPrefix: "areal",
            fetchBeforeCreate: true,
            autoCleanup: false,
            keepCount: 5,
          },
          projects: [{ id: "proj-areal", name: "AReaL-Harness" }],
          worktrees: [
            {
              requestId: "wt-1",
              branch: "areal/nsh-native-ui",
              projectId: "proj-areal",
              state: "ready",
            },
          ],
        } as T;
      }
      if (method === "browser.runtime.status") {
        return {
          phase: "ready",
          version: "136.0.7103.92",
          recoveryAction: null,
          restartRequired: false,
        } as T;
      }
      if (method === "browser.provider.effective") {
        return {
          effectiveMode: "hostChromium",
          configuredMode: "auto",
          reason: "autoResolved",
          restartRequiredToApply: false,
        } as T;
      }
      if (method === "plugins.read") {
        if (params?.operation === "plugins") {
          return {
            revision: 3,
            marketplaces: [],
            errors: [],
            data: [
              {
                id: "plugin-review",
                name: "plugin-review",
                displayName: "Code Review Suite",
                description: "Automated code review rules and checks",
                installed: true,
                version: "1.2.0",
                installedVersion: "1.2.0",
                enabled: true,
                revision: 3,
                source: "/workspace/plugins/plugin-review",
                sourceDigest: "sha256:rev1",
                installedDigest: "sha256:rev1",
              },
            ],
          } as T;
        }
        return {
          revision: 3,
          data: [
            {
              id: "mcp-github",
              name: "mcp-github",
              displayName: "GitHub MCP",
              enabled: true,
              server: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
            },
          ],
        } as T;
      }
      if (method === "manage.read") {
        if (params?.operation === "skills") {
          return {
            data: [{ id: "skill-tdd", name: "Test-Driven Development", available: true }],
          } as T;
        }
        if (params?.operation === "pluginMcp") {
          return { data: [] } as T;
        }
        if (params?.operation === "pluginHooks") {
          return { data: [] } as T;
        }
        if (params?.operation === "taskRuns") {
          return { data: SAMPLE_TASKS[0].runs, runCount: SAMPLE_TASKS[0].runs?.length ?? 0, hasMore: false, nextCursor: null } as T;
        }
      }
      if (method === "desktop.command") {
        const cmd = params?.command;
        if (cmd === "manage") {
          return {
            configuration: {
              revision: 2,
              readOnly: options?.readOnly === true,
              model: { providerId: "anthropic", modelId: "claude-sonnet-4" },
              options: { permissionPreset: "autoReview", readOnly: false },
            },
          } as T;
        }
        if (cmd === "projectless") {
          return { projectId: "proj-independent", cwd: "/workspace/areal-tasks" } as T;
        }
      }
      if (method === "tasks.read") {
        if (params?.operation === "receipt") {
          const projectId = String(params.projectId ?? "");
          const requestId = String(params.requestId ?? "");
          taskReceiptCalls.push({ projectId, requestId });
          if (options?.taskReceiptOutcome === "rejected") {
            throw Object.assign(new Error("Invalid schedule workspace"), {
              rpcError: true,
              submissionUnknown: false,
            });
          }
          if (options?.taskReceiptOutcome === "stillUnknown") {
            return { requestId, submissionUnknown: true } as T;
          }
          return {
            requestId,
            submissionUnknown: false,
            receipt: {
              id: "task-settled-900",
              revision: 1,
              channelSequence: 0,
              owner: "local-desktop",
              mode: "scheduled",
              interactionMode: "interactive",
              objective: "Recovered nightly task",
              paused: false,
              cancelled: false,
              runs: [],
            },
          } as T;
        }
        return { data: SAMPLE_TASKS, errors: [], owners: [], hasMore: false } as T;
      }
      return {} as T;
    },
    async workbenchWrite<T>(
      method: WorkbenchWriteMethod,
      params: Record<string, unknown>,
      opts: { commandId: string; expectedConnectionId?: string },
    ) {
      writeCalls.push({ method, params, commandId: opts.commandId });
      options?.onWrite?.(method, params, opts.commandId);
      if (unknownArmed) {
        unknownArmed = false;
        throw Object.assign(new Error("socket_eof_after_admission"), {
          submissionUnknown: true,
          commandId: opts.commandId,
          method,
        });
      }
      return {
        commandId: opts.commandId,
        method,
        admissionState: "accepted",
        submissionUnknown: false,
        receipt: ({ revision: 8, ...params } as unknown) as T,
      };
    },
    async command<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      writeCalls.push({ method, params: params ?? {}, commandId: "session-cmd" });
      return {} as T;
    },
    onSessionEvent: () => () => {},
    close: () => {},
  };
  return host;
}

export function mountNativeShellPtyProbe() {
  const host = createMockWorkbenchHost();
  const store = createThreadPersistenceStore("native-pty-probe", createMemoryStorage());
  let ptyStarts = 0;
  const ptyTerms = signal(0);
  const ptyFactory = (): TerminalChannelLike => {
    let closed = false;
    return {
      async call(operation: string) {
        if (operation === "start") {
          ptyStarts += 1;
          return JSON.stringify({ leaseId: "lease-1", streamGeneration: "gen-1" });
        }
        if (operation === "terminate") {
          closed = true;
          ptyTerms.set(ptyTerms() + 1);
          return JSON.stringify({ accepted: true });
        }
        return JSON.stringify({
          dataBase64: "",
          byteCursor: 0,
          seq: 1,
          streamGeneration: "gen-1",
          gap: false,
          truncated: false,
          closed,
          exitCode: closed ? 0 : null,
        });
      },
      close() {
        closed = true;
      },
    };
  };

  mount(() => (
    <Window
      id="main"
      title="AReaL Harness"
      titleBar={{ style: "hidden", height: 46, controlsOffset: { x: 14, y: 15 } }}
      backdrop={WINDOW_BACKDROP}
      defaultSize={{ width: 1280, height: 820 }}
    >
      <AppShell adapter={host} demo={false} store={store} terminalChannelFactory={ptyFactory} />
    </Window>
  ));
  return { host, ptyStarts: () => ptyStarts, ptyTerms };
}

export function mountNativeSettingsDemo(options?: {
  olderHost?: boolean;
  partialHost?: boolean;
  initialPage?: "general" | "appearance" | "models" | "worktree" | "browser" | "session" | "plugins";
  failProjectModels?: boolean;
  readOnly?: boolean;
}) {
  const host = createMockWorkbenchHost({
    olderHost: options?.olderHost,
    partialHost: options?.partialHost,
    failProjectModels: options?.failProjectModels,
    readOnly: options?.readOnly,
  });
  const appearance = signal<ScopedAppearancePreference>({ theme: "system", uiFontSize: 14 });
  mount(() => (
    <Window id="main" title="AReaL Settings" backdrop={WINDOW_BACKDROP} defaultSize={{ width: 1040, height: 720 }}>
      <NativeSettingsView
        host={host}
        snapshot={{
          librarySettings: {
            preventSleep: true,
            busyEnter: "queue",
            terminalInheritSystemProfile: true,
            terminalFontFamily: "SF Mono",
            browserLinkTarget: "external",
            browserLocalTarget: "internal",
            browserFullAddress: false,
            projectlessDirectory: "/workspace/areal-tasks",
          },
          browserProviderEffective: {
            effectiveMode: "hostChromium",
            configuredMode: "auto",
            reason: "autoResolved",
            restartRequiredToApply: false,
          },
          projects: [
            {
              projectId: "proj-areal",
              name: "AReaL-Harness",
              threads: [{ threadId: "thread-main", title: "Native UI settings rollout" }],
            },
          ],
          activeTarget: { projectId: "proj-areal", threadId: "thread-main" },
        }}
        appearance={appearance()}
        initialPage={options?.initialPage ?? "models"}
        readOnly={options?.readOnly}
        onAppearanceChange={(next) => appearance.set(next)}
        onPickFolder={async () => "/workspace/picked-worktrees"}
      />
    </Window>
  ));
}

export function mountNativeTasksDemo() {
  const host = createMockWorkbenchHost({ enableSchedules: true });
  host.surfaceBootstrap = {
    mint: async () => { throw Error("No web content in headless probe"); },
    redeem: async () => { throw Error("No web content in headless probe"); },
    revoke: async () => ({ revoked: true }),
  };
  const store = createThreadPersistenceStore("native-tasks-visual", createMemoryStorage());
  let ptyStarts = 0;
  let ptyTerms = 0;
  const ptyFactory = (): TerminalChannelLike => {
    let closed = false;
    return {
      async call(operation: string) {
        if (operation === "start") {
          ptyStarts += 1;
          return JSON.stringify({ leaseId: "lease-visual-1", streamGeneration: "gen-visual-1" });
        }
        if (operation === "terminate") {
          closed = true;
          ptyTerms += 1;
          return JSON.stringify({ accepted: true });
        }
        return JSON.stringify({
          dataBase64: "",
          byteCursor: 0,
          seq: 1,
          streamGeneration: "gen-visual-1",
          gap: false,
          truncated: false,
          closed,
          exitCode: closed ? 0 : null,
        });
      },
      close() {
        closed = true;
      },
    };
  };
  (globalThis as Record<string, unknown>).__AREAL_NATIVE_TASKS_PTY_STATS__ = () => ({
    ptyStarts,
    ptyTerms,
  });
  mount(() => (
    <Window
      id="main"
      title="AReaL Harness"
      titleBar={{ style: "hidden", height: 46, controlsOffset: { x: 14, y: 15 } }}
      backdrop={WINDOW_BACKDROP}
      defaultSize={{ width: 1440, height: 900 }}
    >
      <AppShell
        adapter={host}
        demo={false}
        store={store}
        supportsIsolatedStore={async () => true}
        terminalChannelFactory={ptyFactory}
      />
    </Window>
  ));
}

export function mountStandaloneTasksOnly() {
  const host = createMockWorkbenchHost({ enableSchedules: true });
  mount(() => (
    <Window id="main" title="AReaL Tasks" defaultSize={{ width: 1120, height: 740 }}>
      <ScheduledTasksWorkspace
        host={host}
        projects={[{ projectId: "proj-areal", name: "AReaL-Harness" }]}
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
        initial={{ staticSnapshot: { tasks: SAMPLE_SCHEDULE_RECORDS, warnings: [] } }}
      />
    </Window>
  ));
}

export function mountScopedReadOnlyTasksProbe() {
  const host = createMockWorkbenchHost({
    scopedSettingsCapabilities: {
      pages: ["general", "appearance"],
      writableOps: ["library.command.settings"],
    },
  });
  mount(() => (
    <Window id="main" title="AReaL Tasks (Scoped RO)" defaultSize={{ width: 1120, height: 740 }}>
      <ScheduledTasksWorkspace
        host={host}
        projects={[{ projectId: "proj-areal", name: "AReaL-Harness" }]}
        readOnly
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
          staticSnapshot: { tasks: SAMPLE_SCHEDULE_RECORDS, warnings: [] },
          selectedTaskId: "task-nightly-bench",
        }}
      />
    </Window>
  ));
}

export function mountTasksPendingLockProbe() {
  resetPendingTaskCreateStoreForTests();
  const receiptChecks = signal(0);
  const createWrites = signal(0);
  const receiptIds = signal<string[]>([]);
  const baseHost = createMockWorkbenchHost({
    enableSchedules: true,
    unknownNextWrite: true,
  });
  const baseSchedules = baseHost.schedules!;
  baseHost.schedules = {
    listen: baseSchedules.listen,
    async call(method, params) {
      if (method === "schedules.create") {
        createWrites.set(createWrites() + 1);
        throw new Error("Simulated transport drop after dispatch");
      }
      if (method === "schedules.receipt") {
        const p = params as { method: string; requestId: string };
        receiptChecks.set(receiptChecks() + 1);
        receiptIds.set([...receiptIds(), p.requestId]);
        return { taskId: "task-settled-ui-1", revision: 1, status: "completed" } as never;
      }
      return baseSchedules.call(method, params);
    },
  };

  const store = createThreadPersistenceStore("tasks-pending-lock-probe", createMemoryStorage());
  mount(() => (
    <Window
      id="main"
      title="AReaL Harness"
      titleBar={{ style: "hidden", height: 46, controlsOffset: { x: 14, y: 15 } }}
      backdrop={WINDOW_BACKDROP}
      defaultSize={{ width: 1440, height: 900 }}
    >
      <View style={{ flex: 1 }}>
        <AppShell adapter={baseHost} demo={false} store={store} />
        <Text testID="tasks.lock.probe.stats" style={{ height: 1, fontSize: 1 }}>
          {() => {
            const ids = receiptIds();
            const hasReceipt = ids.length >= 1 && ids[0].length > 0;
            return `creates=${createWrites()} checks=${receiptChecks()} hasReceipt=${hasReceipt}`;
          }}
        </Text>
      </View>
    </Window>
  ));
}
