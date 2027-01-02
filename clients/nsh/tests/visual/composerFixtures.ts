import type {
  RemoteCommandResult,
  RemoteConfiguration,
  RemoteSessionControlParams,
  RemoteSessionSendParams,
  WorkbenchExecutionCoreModelParameters,
  WorkbenchWorktreeOperation,
} from "../../../client-ts/generated/host-protocol";
import type { ContextUsageResponse } from "../../../client-ts/src/usage";
import { sessionActions } from "../../features/chat/actions";
import type { Catalog, Project } from "../../features/chat/composer/catalog";
import type { Queue } from "../../features/chat/composer/controller";
import type {
  Attachment,
  OpenSessionResult,
  ShellHostAdapter,
  SideCommandParams,
  TimelineTurn,
} from "../../features/chat/types";

const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const VALID_PNG_BYTES = 70;
const BLOB_IMG_URI = "areal://blob/" + "5".repeat(64);

export const COMPOSER_PROJECT: Project = {
  projectId: "proj-composer-1",
  serviceGeneration: "svc-composer-1",
  alias: { sourceId: "src-local", projectId: "proj-composer-1" },
};

export function makeComposerCatalog(options?: {
  empty?: boolean;
  fullAccessAvailable?: boolean;
  goals?: boolean;
}): Catalog {
  return {
    projectId: COMPOSER_PROJECT.projectId,
    serviceGeneration: COMPOSER_PROJECT.serviceGeneration,
    gatewayGeneration: "gw-composer-1",
    grantRevision: 1,
    features: {
      conversation: true,
      promptPrediction: false,
      ordinaryTurnSubmit: true,
      idleQueueSteer: false,
      editLastMessage: true,
      permissionPresets: true,
      permissionFullAccess: options?.fullAccessAvailable ?? false,
      forkPreview: false,
      sideExecutableV2: true,
      sidePreview: true,
      sideWorkspaceRead: true,
      goals: options?.goals ?? true,
      tasks: true,
      processes: true,
      executions: true,
    },
    models: options?.empty
      ? []
      : [
          {
            providerId: "openai",
            providerName: "OpenAI",
            modelId: "gpt-5.4",
            displayName: "GPT-5.4",
            available: true,
            reasoningEffortOptions: ["none", "low", "medium", "high", "xhigh"],
            supportedParams: {
              temperature: false,
              maxOutputTokens: true,
              contextWindowTokens: true,
              reasoningEffort: true,
              reasoningSummary: true,
              serviceTier: true,
            },
          },
          {
            providerId: "openai",
            providerName: "OpenAI",
            modelId: "gpt-5.4-mini",
            displayName: "GPT-5.4 Mini",
            available: true,
            reasoningEffortOptions: ["low", "medium", "high"],
            supportedParams: {
              temperature: false,
              maxOutputTokens: true,
              contextWindowTokens: true,
              reasoningEffort: true,
              reasoningSummary: true,
              serviceTier: false,
            },
          },
          {
            providerId: "anthropic",
            providerName: "Anthropic",
            modelId: "claude-opus-4-6",
            displayName: "Claude Opus 4.6",
            available: true,
            reasoningEffortOptions: ["low", "medium", "high", "max"],
            supportedParams: {
              temperature: false,
              maxOutputTokens: true,
              contextWindowTokens: true,
              reasoningEffort: true,
              reasoningSummary: false,
              serviceTier: false,
            },
          },
          {
            providerId: "anthropic",
            providerName: "Anthropic",
            modelId: "claude-legacy-3",
            displayName: "Claude Legacy 3",
            available: false,
            unavailableReason: "quota_exceeded",
          },
        ],
  };
}

export function createActiveComposerFixture(options?: {
  completedTurns?: number;
  threadId?: string;
  planMode?: boolean;
  running?: boolean;
  emptyCatalog?: boolean;
  usageMode?: "ready" | "unavailable" | "unlimited";
  withQueue?: boolean;
  triggerUnknownSend?: boolean;
  rejectConfigureOnRead?: boolean;
  failNextReceipt?: boolean;
}) {
  const threadId = options?.threadId ?? "thread-composer-1";
  const calls: Array<{ method: string; params?: unknown; commandId?: string }> = [];
  const planSuffix =
    "\n\n[AReaL Harness: plan mode]\n当前处于计划模式。只进行读取、分析、澄清和计划整理，不修改文件、不执行有副作用的操作、不启动写入任务。给出可执行的计划后结束本轮，等待用户批准。用户在界面点击批准并执行后才会切换到执行模式。\n[/AReaL Harness: plan mode]";

  let config: RemoteConfiguration & {
    revision: number;
    parameters?: WorkbenchExecutionCoreModelParameters;
  } = {
    revision: 3,
    model: { providerId: "openai", modelId: "gpt-5.4" },
    parameters: { reasoningEffort: "medium", serviceTier: "default" },
    permissions: { fullAccessAvailable: false },
    options: {
      permissionPreset: "ask",
      readOnly: Boolean(options?.planMode),
      appendInstructions: options?.planMode ? planSuffix : "",
    },
  };

  let queue: Queue | undefined = options?.withQueue
    ? {
        revision: 4,
        paused: false,
        complete: true,
        items: [
          {
            id: "q-1",
            status: "pending",
            input: [{ type: "text", text: "Run smoke checks after the patch settles" }],
          },
          {
            id: "q-2",
            status: "pending",
            input: [
              { type: "text", text: "Verify Retina screenshot contrast with screenshot.png" },
              { type: "image", url: BLOB_IMG_URI },
            ],
          },
        ],
      }
    : undefined;

  let usageMode = options?.usageMode ?? "ready";
  let lastCommandId = "";
  let lastMethod: "session.control" | "session.send" = "session.send";
  let lastOperation: string | undefined;
  let lastRevision = config.revision;
  let openSeq = 0;
  let eventSequence = 1;
  let liveIdentity: OpenSessionResult["identity"] | null = null;
  const listeners = new Set<(eventJson: string) => void>();

  const turns: TimelineTurn[] = [
    {
      id: "turn-c-1",
      status: "completed",
      durationMs: 1120,
      configuration: options?.planMode
        ? {
            revision: 3,
            model: { providerId: "openai", modelId: "gpt-5.4" },
            options: {
              permissionPreset: "ask",
              readOnly: true,
              appendInstructions: planSuffix,
            },
          }
        : {
            revision: 3,
            model: { providerId: "openai", modelId: "gpt-5.4" },
            options: {
              permissionPreset: "ask",
              readOnly: false,
            },
          },
      items: [
        {
          id: "u-c-1",
          type: "userMessage",
          text: "",
          content: [{ type: "text", text: "Draft a migration plan for the native NSH Composer." }],
        },
        {
          id: "a-c-1",
          type: "agentMessage",
          text: options?.planMode
            ? "### Implementation Plan\n1. Wire `ComposerModelPopover`, `ComposerPermissionMenu`, `ComposerModeChips`, and `ContextMeterPopover`.\n2. Keep dual **Stop + Send** buttons while running and add `ComposerQueueBar`.\n3. Wire `DraftComposerView` and `WorktreeStarter` into `AppShell`."
            : "The native Composer controls, slash/mention triggers, queue bar, and draft worktree starter are ready for verification.",
        },
      ],
    },
  ];

  for (let n = 2; n <= (options?.completedTurns ?? 1); n++) {
    turns.push({ ...turns[0], id: "turn-c-" + n,
      items: turns[0].items.map(item => ({ ...item, id: item.id + "-" + n })),
    });
  }
  if (options?.running) {
    turns.push({
      id: "turn-c-running",
      status: "inProgress",
      items: [
        {
          id: "u-c-2",
          type: "userMessage",
          text: "",
          content: [{ type: "text", text: "Run the isolated loopback verification suite." }],
        },
        {
          id: "a-c-2",
          type: "agentMessage",
          text: "Running `local-host-e2e.mjs composer` against the isolated loopback Host…",
        },
      ],
    });
  }

  const makeIdentity = (): OpenSessionResult["identity"] => {
    const id: OpenSessionResult["identity"] = {
      connectionId: "conn-comp-1",
      gatewayGeneration: "gw-composer-1",
      subscriptionId: `sub-comp-${++openSeq}`,
      projectId: COMPOSER_PROJECT.projectId,
      serviceGeneration: COMPOSER_PROJECT.serviceGeneration,
      threadId,
      sequence: 1,
    };
    eventSequence = id.sequence;
    liveIdentity = id;
    return id;
  };

  const host: ShellHostAdapter = {
    authority: () => ({
      hostId: "host-composer",
      principal: "local-desktop",
      capabilities: {
        canOpen: true,
        canCreate: true,
        canSend: true,
        canInterrupt: true,
        canApprove: true,
        canLoadHistory: true,
        canCheckReceipt: true,
        readMethods: [
          "project.models",
          "project.models.page",
          "manage.read",
          "plugins.read",
          "worktree.read",
          "desktop.command",
        ],
        writeMethods: [
          "session.send",
          "session.control",
          "session.create",
          "manage.command",
          "worktree.command",
          "desktop.command",
          "command.read",
        ],
      },
    }),
    composerLive: (identity) => identity === liveIdentity,
    composerModels: async () => {
      calls.push({ method: "project.models" });
      return makeComposerCatalog({ empty: options?.emptyCatalog });
    },
    composerConfigure: async (_identity, selection) => {
      calls.push({ method: "desktop.command:configure", params: selection });
      config = {
        ...config,
        revision: selection.expectedRevision + 1,
        model: selection.model,
        parameters: {
          ...selection.parameters,
          reasoningEffort:
            selection.parameters.reasoningEffort === "default"
              ? undefined
              : selection.parameters.reasoningEffort,
        },
      };
    },
    composerControl: async (_identity, commandId, params: RemoteSessionControlParams) => {
      calls.push({ method: `session.control:${params.operation}`, params, commandId });
      lastCommandId = commandId;
      lastMethod = "session.control";
      lastOperation = params.operation;
      lastRevision = params.expectedRevision;
      if (params.operation === "configure") {
        if (options?.rejectConfigureOnRead) throw Error("Transport closed");
        config = {
          ...config,
          revision: config.revision + 1,
          ...(params.values.model ? { model: params.values.model } : {}),
          ...(params.values.parameters
            ? { parameters: { ...config.parameters, ...params.values.parameters } }
            : {}),
          ...(params.values.options
            ? { options: { ...config.options, ...params.values.options } }
            : {}),
        };
      }
      if (queue && params.operation === "queuePause") queue = { ...queue, revision: queue.revision + 1, paused: true };
      if (queue && params.operation === "queueResume") queue = { ...queue, revision: queue.revision + 1, paused: false };
      if (queue && params.operation === "queueRemove") {
        queue = {
          ...queue,
          revision: queue.revision + 1,
          items: queue.items.filter((i) => i.id !== params.values.queueItemId),
        };
      }
      if (queue && params.operation === "queueUpdate") {
        queue = {
          ...queue,
          revision: queue.revision + 1,
          items: queue.items.map((i) =>
            i.id === params.values.queueItemId
              ? { ...i, input: [{ type: "text", text: params.values.text }] }
              : i,
          ),
        };
      }
      if (queue && params.operation === "queueReorder") {
        const order = params.values.queueItemIds;
        const byId = new Map(queue.items.map((i) => [i.id, i]));
        queue = {
          ...queue,
          revision: queue.revision + 1,
          items: order.map((id: string) => byId.get(id)!).filter(Boolean),
        };
      }
      return {
        commandId,
        method: "session.control",
        admissionState: "accepted",
        submissionUnknown: false,
        target: {
          projectId: COMPOSER_PROJECT.projectId,
          threadId,
          operation: params.operation,
          expectedRevision: params.expectedRevision,
        },
      } as RemoteCommandResult;
    },
    composerSend: async (_identity, commandId, params: Extract<RemoteSessionSendParams, {threadId:string}>) => {
      calls.push({ method: "session.send", params, commandId });
      lastCommandId = commandId;
      lastMethod = "session.send";
      lastOperation = undefined;
      lastRevision = params.expectedConfigRevision ?? config.revision;
      if (options?.triggerUnknownSend) {
        throw Object.assign(new Error("Transport closed while awaiting send receipt"), {
          submissionUnknown: true,
        });
      }
      return {
        commandId,
        method: "session.send",
        receipt: { queueItemId: "queued-" + commandId },
        admissionState: "accepted",
        submissionUnknown: false,
        target: {
          projectId: COMPOSER_PROJECT.projectId,
          threadId,
          expectedConfigRevision: params.expectedConfigRevision,
        },
      } as RemoteCommandResult;
    },
    readFrozenReceipt: async (_projectId, commandId) => {
      calls.push({ method: "command.read", commandId });
      return {
        commandId,
        method: lastMethod,
        ...(lastMethod === "session.send" && { receipt: { queueItemId: "queued-" + commandId } }),
        admissionState: options?.rejectConfigureOnRead && lastOperation === "configure" ? "rejected" : "accepted",
        submissionUnknown: false,
        target: {
          projectId: COMPOSER_PROJECT.projectId,
          threadId,
          ...(lastOperation ? { operation: lastOperation, expectedRevision: lastRevision } : {}),
          ...(lastMethod === "session.send" ? { expectedConfigRevision: lastRevision } : {}),
        },
      };
    },
    workbenchRead: async <T,>(method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "desktop.command" && params?.command === "manage") {
        const req = params.request as { operation: string };
        if (req.operation === "inspect") {
          return {
            configuration: config,
            activeTurnId: options?.running ? "turn-c-running" : null,
          } as T;
        }
        if (req.operation === "context") {
          const basis = {
            provider: config.model?.providerId ?? "openai",
            model: config.model?.modelId ?? "gpt-5.4",
            configurationRevision: config.revision,
            defaultModelRevision: null,
            turnId: "turn-c-1",
          };
          const sessionUsage: ContextUsageResponse["sessionUsage"] = {
            usage: { inputTokens: 84_000, cachedInputTokens: 12_000, outputTokens: 2_400 },
            generation: {
              outputTokens: 2_400,
              durationMs: 1_120,
              measuredRequests: 1,
              unmeasuredRequests: 0,
              usageRequests: 1,
              missingUsageRequests: 0,
            },
            knownTurns: 1,
            unknownTurns: 0,
            partialTurns: 0,
            scope: "ownTurns",
          };
          if (usageMode === "unavailable") {
            const resp: ContextUsageResponse = {
              threadId,
              contextUsage: {
                kind: "unavailable",
                reason: "instructionBasisChanged",
                basis,
                budget: null,
              },
              sessionUsage,
            };
            return resp as T;
          }
          const windowTokens = usageMode === "unlimited" ? 0 : 200_000;
          const resp: ContextUsageResponse = {
            threadId,
            contextUsage: {
              kind: "ready",
              basis,
              scope: { kind: "recordedHistory" },
              budget: {
                windowTokens,
                outputReserveTokens: 16_000,
                inputLimitTokens: windowTokens > 0 ? windowTokens - 16_000 : 0,
                windowSource: "provider",
              },
              estimate: {
                tokens: 84_000,
                parts: [
                  { kind: "systemPrompt", name: "System & Policy", estimatedTokens: 12_000 },
                  { kind: "toolDefinitions", name: "Tool Schemas", estimatedTokens: 18_000 },
                  { kind: "conversation", name: "Conversation History", estimatedTokens: 46_000 },
                  { kind: "attachments", name: "Attachments & Context", estimatedTokens: 8_000 },
                ],
              },
            },
            sessionUsage,
          };
          return resp as T;
        }
      }
      if (method === "manage.read" && params?.operation === "skills") {
        return {
          loaded: {},
          data: [
            {
              id: "skill-verify",
              name: "verify-areal-harness",
              description: "Drive and prove real user-facing behavior",
              available: true,
              revision: "rev-sk-1",
              resourceRoot: null,
              resources: null,
            },
          ],
        } as T;
      }
      if (method === "plugins.read" && params?.operation === "plugins") {
        return {
          revision: 1,
          marketplaces: [],
          data: [
            {
              revision: 1,
              id: "plug-github",
              name: "github-mcp",
              displayName: "GitHub MCP",
              description: "GitHub issues and pull requests integration",
              enabled: true,
              installed: true,
              source: "marketplace:official",
              sourceDigest: "a1b2c3d4e5f6",
              components: ["mcp"],
              diagnostics: [],
              skills: [],
              installedDigest: "a1b2c3d4e5f6",
              installedComponentSupport: {
                digest: "a1b2c3d4e5f6",
                manifestFormat: "portable1",
                components: [],
                compatibility: { state: "allowed", reasonCodes: [] },
                validation: {
                  scope: "project",
                  provider: "marketplace",
                  platform: "macos",
                  distribution: "desktop",
                },
              },
            },
          ],
          errors: ["optional-marketplace-offline"],
        } as T;
      }
      if (method === "desktop.command" && params?.command === "workspace") {
        return {
          truncated: true,
          entries: [
            { path: "clients/nsh/features/chat/ChatFeature.tsx", name: "ChatFeature.tsx", dir: false },
            { path: "clients/nsh/features/chat/ComposerControls.tsx", name: "ComposerControls.tsx", dir: false },
            { path: "clients/nsh/features/chat/DraftComposerView.tsx", name: "DraftComposerView.tsx", dir: false },
          ],
        } as T;
      }
      throw new Error(`Unexpected workbenchRead ${method}`);
    },
    workbenchWrite: async <T,>(method: string, params: Record<string, unknown>, opts: { commandId: string }) => {
      calls.push({ method, params, commandId: opts.commandId });
      return {
        commandId: opts.commandId,
        method: method as "manage.command",
        admissionState: "accepted",
        submissionUnknown: false,
        receipt: { ok: true } as T,
      };
    },
    sideCommand: async <T,>(params: SideCommandParams) => {
      calls.push({ method: "desktop.command:side", params });
      return {
        requestId: "requestId" in params.request ? params.request.requestId : "side-req-1",
        threadId: "side-thread-42",
      } as T;
    },
    openThread: async () => {
      const identity = makeIdentity();
      return {
        identity,
        access: { kind: "live" },
        writable: true,
        snapshot: {
          thread: {
            id: threadId,
            turns,
            goals: { revision: 2, eventSequence: 0, goal: null },
            desktop: {
              configuration: config,
              queue,
            },
          },
          history: { view: "own", complete: true },
        },
      };
    },
    actions: (identity) =>
      sessionActions(
        identity,
        async <T,>(method: string, params: Record<string, unknown>) => {
          calls.push({ method, params });
          if (method === "attachment.upload" && params.mimeType === "image/png" &&
              params.base64 === VALID_PNG_BASE64 && params.threadId === identity.threadId) {
            return { uploadId: params.uploadId, receivedBytes: params.sizeBytes,
              attachment: { uri: BLOB_IMG_URI, mimeType: params.mimeType, sizeBytes: params.sizeBytes } } as T;
          }
          if (method === "attachment.upload" && params.threadId === identity.threadId &&
              params.offset === 0 && typeof params.base64 === "string" &&
              atob(params.base64).length === params.sizeBytes &&
              ((params.mimeType === "text/plain" && atob(params.base64).startsWith("import ")) ||
               (params.mimeType === "application/pdf" && atob(params.base64).startsWith("%PDF-")))) {
            return { uploadId: params.uploadId, receivedBytes: params.sizeBytes,
              attachment: { uri: "areal://blob/" + "6".repeat(64), mimeType: params.mimeType, sizeBytes: params.sizeBytes } } as T;
          }
          if (method === "attachment.read") {
            return {
              projectId: identity.projectId,
              serviceGeneration: identity.serviceGeneration,
              threadId: identity.threadId,
              uri: String(params.uri),
              mimeType: "image/png",
              offset: 0,
              totalBytes: VALID_PNG_BYTES,
              nextOffset: null,
              base64: VALID_PNG_BASE64,
            } as T;
          }
          throw new Error(`Unexpected action query ${method}`);
        },
        async <T,>(method: string, params: Record<string, unknown>) => {
          calls.push({ method, params });
          return {
            commandId: String(params.commandId ?? ""),
            method, target: { threadId: params.threadId, expectedTurnId: params.expectedTurnId },
            admissionState: "accepted",
            submissionUnknown: false,
          } as T;
        },
      ),
    sendTurn: async (req) => {
      calls.push({ method: "sendTurn", params: req });
      return { outcome: "accepted", turnId: "turn-sent-1" };
    },
    checkCommandReceipt: async () => ({ outcome: "accepted" }),
    onSessionEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeShell: async () => {},
    close: () => {},
  };

  return {
    host,
    calls,
    patch(patch: Record<string, unknown>, step = 1) {
      if (!liveIdentity) throw Error("No subscription");
      eventSequence += step;
      const payload = JSON.stringify({
        event: "session.updated", view: "conversation", patch,
        identity: { ...liveIdentity, sequence: eventSequence },
      });
      for (const listener of listeners) listener(payload);
    },
    setModel(modelId: string) {
      config = { ...config, revision: config.revision + 1, model: { providerId: "openai", modelId } };
      this.patch({ head: { thread: { id: threadId, desktop: { configuration: config } } }, turns: [] });
    },
    setUsageMode(next: "ready" | "unavailable" | "unlimited") {
      usageMode = next;
    },
    getLastCommandId: () => lastCommandId,
    getConfig: () => config,
    sampleImageAttachment: (): Attachment => ({
      type: "image",
      name: "mockup.png",
      url: BLOB_IMG_URI,
      mimeType: "image/png",
    }),
  };
}

export function createDraftWorktreeFixture(options?: {
  createMode?: "accept" | "unknown" | "hold";
  worktreeRecordState?: WorkbenchWorktreeOperation["state"];
}) {
  const calls: Array<{ method: string; params?: unknown }> = [];
  let createdCommandId = "";
  let createdThreadId = "thread-draft-new-1";
  let liveId: OpenSessionResult["identity"] | null = null;
  let recordState: WorkbenchWorktreeOperation["state"] = options?.worktreeRecordState ?? "settingUp";
  let recordRev = 1;

  const host: ShellHostAdapter = {
    authority: () => ({
      hostId: "host-draft",
      principal: "local-desktop",
      capabilities: {
        canOpen: true,
        canCreate: true,
        canSend: true,
        canLoadHistory: true,
        canCheckReceipt: true,
        readMethods: ["project.models", "worktree.read", "manage.read", "plugins.read", "desktop.command"],
      },
    }),
    composerLive: (id) => id === liveId,
    composerModels: async () => makeComposerCatalog({ fullAccessAvailable: true, goals: true }),
    composerSend: async (_id, commandId, params) => {
      calls.push({ method: "session.send", params });
      return {
        commandId,
        method: "session.send",
        receipt: { queueItemId: "queued-" + commandId },
        admissionState: "accepted",
        submissionUnknown: false,
        target: {
          projectId: COMPOSER_PROJECT.projectId,
          threadId: createdThreadId,
          expectedConfigRevision: params.expectedConfigRevision,
        },
      } as RemoteCommandResult;
    },
    composerControl: async (_id, commandId, params) => {
      calls.push({ method: `session.control:${params.operation}`, params });
      return {
        commandId,
        method: "session.control",
        admissionState: "accepted",
        submissionUnknown: false,
        target: {
          projectId: COMPOSER_PROJECT.projectId,
          threadId: createdThreadId,
          operation: params.operation,
          expectedRevision: params.expectedRevision,
        },
      } as RemoteCommandResult;
    },
    command: async <T,>(method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "session.create") {
        createdCommandId = String(params?.commandId ?? params?.requestId ?? "");
        if (options?.createMode === "unknown") {
          throw Object.assign(new Error("Gateway dropped during session.create"), {
            submissionUnknown: true,
          });
        }
        if (options?.createMode === "hold") {
          return new Promise<T>(() => {});
        }
        return {
          commandId: createdCommandId,
          method: "session.create",
          admissionState: "accepted",
          submissionUnknown: false,
          threadId: createdThreadId,
          turnId: "created-turn",
          target: { projectId: COMPOSER_PROJECT.projectId, requestId: createdCommandId },
          receipt: { result: { executionProjectId: COMPOSER_PROJECT.projectId } },
        } as T;
      }
      throw new Error(`Unexpected command ${method}`);
    },
    readFrozenReceipt: async (_projectId, commandId) => {
      calls.push({ method: "command.read", params: { commandId } });
      return {
        commandId,
        method: "session.create",
        admissionState: "accepted",
        submissionUnknown: false,
        threadId: createdThreadId,
        turnId: "created-turn",
        target: { projectId: COMPOSER_PROJECT.projectId, requestId: commandId },
        receipt: { result: { executionProjectId: COMPOSER_PROJECT.projectId } },
      };
    },
    workbenchRead: async <T,>(method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "worktree.read" && params?.operation === "worktreeOptions") {
        return {
          defaultRoot: "/tmp/worktrees",
          settings: {
            branchPrefix: "areal",
            worktreeRoot: "/tmp/worktrees",
            fetchBeforeCreate: true,
            autoCleanup: true,
            keepCount: 5,
          },
          worktrees: [{ root: "/workspace/AReaL-Harness", branch: "feat/nsh-v1-replacement" }],
          branches: ["main", "feat/nsh-v1-replacement", "release/0.1", "fix/composer-ime"],
          environments: [
            {
              id: "env-mac",
              name: "macOS Dev",
              setup: { default: "pnpm install" },
              cleanup: { default: "" },
              actions: [],
            },
            {
              id: "env-ci",
              name: "CI Sandbox",
              setup: { default: "make test" },
              cleanup: { default: "" },
              actions: [],
            },
          ],
          environmentRevision: 7,
        } as T;
      }
      if (method === "worktree.read" && params?.operation === "worktreeRead") {
        return {
          kind: "thread",
          requestId: String(params.requestId ?? createdCommandId),
          projectId: COMPOSER_PROJECT.projectId,
          parameters: {},
          state: recordState,
          recordRevision: ++recordRev,
          path: "/tmp/worktrees/areal-feat-nsh",
        } as T;
      }
      if (method === "manage.read") return { loaded: {}, data: [] } as T;
      if (method === "plugins.read") return { revision: 0, marketplaces: [], data: [], errors: [] } as T;
      if (method === "desktop.command") return { truncated: false, entries: [] } as T;
      throw new Error(`Unexpected workbenchRead ${method}`);
    },
    workbenchWrite: async <T,>(method: string, params: Record<string, unknown>, opts: { commandId: string }) => {
      calls.push({ method, params });
      if (method === "worktree.command" && params.operation === "worktreeCancel") {
        recordState = "cancelled";
        return {
          commandId: opts.commandId,
          method: "worktree.command",
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: {
            kind: "thread",
            requestId: String(params.worktreeRequestId),
            projectId: COMPOSER_PROJECT.projectId,
            parameters: {},
            state: "cancelled",
            recordRevision: ++recordRev,
          } as T,
        };
      }
      throw new Error(`Unexpected workbenchWrite ${method}`);
    },
    openThread: async (_pid, tid) => {
      liveId = {
        connectionId: "conn-draft-1",
        gatewayGeneration: "gw-composer-1",
        subscriptionId: "sub-draft-1",
        projectId: COMPOSER_PROJECT.projectId,
        serviceGeneration: COMPOSER_PROJECT.serviceGeneration,
        threadId: tid,
        sequence: 1,
      };
      return {
        identity: liveId,
        access: { kind: "live" },
        writable: true,
        snapshot: {
          thread: {
            id: tid,
            turns: [],
            desktop: {
              configuration: { revision: 1, model: { providerId: "openai", modelId: "gpt-5.4" } },
            },
            goals: { revision: 0 },
          },
          history: { view: "own", complete: true },
        },
      };
    },
    actions: (identity) =>
      sessionActions(
        identity,
        async () => {
          throw new Error("No query");
        },
        async <T,>() =>
          ({
            commandId: "up-1",
            admissionState: "accepted",
            submissionUnknown: false,
          }) as T,
      ),
    sendTurn: async () => ({ outcome: "accepted" }),
    checkCommandReceipt: async () => ({ outcome: "accepted" }),
    onSessionEvent: () => () => {},
    subscribeShell: async () => {},
    close: () => {},
  };

  return {
    host,
    calls,
    setWorktreeState(next: WorkbenchWorktreeOperation["state"]) {
      recordState = next;
    },
  };
}
