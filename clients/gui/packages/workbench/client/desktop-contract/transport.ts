export type Requests = import("../desktop-contract.js").Requests;
export type DesktopError = import("../desktop-contract.js").DesktopError;
export type CommandName = keyof typeof commandDefinitions;

export type CommandEffect = {
  effect: "read" | "subscription" | "mutation";
  requestId?: "requestId" | "draftId";
};
const read: CommandEffect = Object.freeze({ effect: "read" });
const subscription: CommandEffect = Object.freeze({ effect: "subscription" });
const mutation: CommandEffect = Object.freeze({ effect: "mutation" });
const recoverable: CommandEffect = Object.freeze({ effect: "mutation", requestId: "requestId" });
const operations = (semantics: CommandEffect, names: string) =>
  Object.fromEntries(names.split(" ").map((name) => [name, semantics]));

const commandDefinitions = Object.freeze({
  recovery: [
    "service",
    "app",
    { inspect: read, history: read, openWorkspace: mutation, importProvider: recoverable },
  ],
  cloud: ["service", "app", { status: read, save: mutation }],
  cloudSession: [
    "service",
    "project",
    {
      ...operations(subscription, "open"),
      ...operations(mutation, "create reconnect send stop"),
    },
  ],
  connect: ["service", "project", subscription],
  list: ["service", "project", read],
  open: ["service", "thread", subscription],
  history: [
    "service",
    "thread",
    operations(read, "acquire loadOlder loadItem retain ensureAnchor release"),
  ],
  create: ["service", "project", recoverable],
  prepareCreator: ["service", "project", mutation],
  fork: ["service", "project", recoverable],
  side: [
    "service",
    "project",
    {
      ...operations(read, "recover context list"),
      ...operations(recoverable, "start send create close"),
    },
  ],
  // 只补一条可丢弃的建议，不占独立业务身份：按读处理，断线不重发。
  prediction: ["service", "thread", read],
  send: ["service", "thread", recoverable],
  editMessage: ["service", "thread", recoverable],
  continue: ["service", "thread", recoverable],
  stop: ["service", "thread", recoverable],
  respond: ["service", "thread", mutation],
  reconcile: ["service", "project", read],
  configure: ["service", "thread", recoverable],
  queue: ["service", "thread", read],
  queueEdit: ["service", "thread", recoverable],
  library: [
    "service",
    "app",
    operations(
      mutation,
      "dropSidebar renameProject renameThread pinThread pinProject createSection renameSection removeSection orderSection moveThread moveProject readThread markAllRead orderSidebarThread hideProject orderProject orderThread settings",
    ),
  ],
  manage: [
    "service",
    "project",
    {
      ...operations(
        read,
        "pluginComponents pluginStoreSnapshot pluginStoreDoctor pluginHooks pluginMcp plugins plugin providers mcp profile skills skill inspect context inheritedHistory plan processes process processWait goal permissions interactions processOutput executions execution executionTrace executionTraceResult executionArtifact executionWait agents agentWait workflows server workflow workgroupPolicy workgroups workgroup workgroupWait workgroupArtifact workgroupArtifactStatus workgroupCapabilities workgroupSubmission pluginCapabilities pluginReadiness pluginSubmission processSubmission agentSubmission tasks task taskInbox taskChannel taskDraftHistory taskDraftRead taskSchedulePreview taskScheduleContext taskHistoryCapabilities taskRuns taskRun",
      ),
      ...operations(subscription, "taskWatch taskUnwatch"),
      ...operations(
        recoverable,
        "pluginUserConfigSave pluginDevelopmentLink pluginDevelopmentUnlink pluginHooksConfigure hookAcknowledge pluginAuthConfigure pluginConnection pluginComponentConfigure pluginSetup providerSave providerRemove archive unarchive processCloseStdin processStart processWrite processResize processTerminate goalCreate goalUpdate goalPause goalResume goalClear workgroupStart workflowStart workgroupRevise agentSpawn taskCreate taskUpdate taskRunNow taskPause taskResume taskStopRun taskResumeRun taskCancel taskDelete taskReply taskDraftSend",
      ),
      ...operations(
        mutation,
        "pluginInstall pluginUninstall pluginResolve pluginConfigure marketplaceAdd marketplaceAddGit marketplaceRemove marketplaceUpdate marketplaceSyncDefault mcpSave pluginAuth pluginAuthCredential mcpExtensionCall executionCancel executionApply serverDrain serverGc workgroupApplyArtifact workgroupCancel closeResources planUpdate toolAcknowledge contextCompact permissionsForget providerProbe taskDraftConfirm",
      ),
      taskDraftStart: { effect: "mutation", requestId: "draftId" },
    },
  ],
  workspace: [
    "service",
    "project",
    {
      ...operations(
        read,
        "worktreeList worktreeOptions worktreeRead list search localDirectoryReference read review reviewCommits reviewBranches turnReview status info gitState",
      ),
      ...operations(recoverable, "worktreeCreate worktreeAction worktreeDelete"),
      ...operations(
        mutation,
        "worktreeSettings worktreeEnvironmentSave worktreeEnvironmentDelete worktreeCancel worktreeOpen save gitStage gitUnstage gitCommit gitPush",
      ),
    },
  ],
  media: [
    "service",
    "thread",
    { ...operations(read, "list read"), upload: mutation, release: recoverable },
  ],
  steer: ["service", "thread", recoverable],
  dismissRecovery: ["service", "project", mutation],
  providers: [
    "service",
    "app",
    {
      ...operations(read, "list discover"),
      ...operations(
        mutation,
        "probe apply save saveAndApply removeAndApply defaultAndApply remove default authorizeStorage resetStorage",
      ),
    },
  ],
  chatgpt: [
    "service",
    "app",
    operations(mutation, "status login forget logout selectAccount cancel probe"),
  ],
  analytics: ["service", "app", { ...operations(read, "read sync") }],
  resources: [
    "service",
    "app",
    {
      ...operations(read, "hooks builtinSkill skills skillRead"),
      ...operations(mutation, "hooksSave skillToggle skillSave"),
    },
  ],
  projectless: [
    "service",
    "app",
    { catalog: read, directory: mutation, prepare: recoverable, scratch: mutation },
  ],
  tasks: ["service", "app", operations(read, "list inbox preview observe")],
  trajectory: ["service", "app", { status: read, ...operations(mutation, "retry setEnabled") }],
  feedback: [
    "service",
    "app",
    {
      ...operations(read, "status read"),
      ...operations(mutation, "preference prepare draft refine submit close"),
    },
  ],
  remoteControl: ["service", "app", mutation],
} satisfies Record<
  Exclude<keyof Requests, Exclude<keyof import("./desktop-control.js").Requests, "remoteControl">>,
  readonly [
    "main" | "service",
    "app" | "project" | "thread",
    CommandEffect | Record<string, CommandEffect>,
  ]
>);
function commandSemantics(name: string, request: Record<string, unknown>): CommandEffect {
  // Main 消费原生选择票据后仍借后台提交导入；界面不得通过通用 IPC 提交路径。
  if (name === "manage" && request.operation === "pluginArchiveImport") return recoverable;
  const definition = commandDefinitions[name as CommandName];
  if (!definition) invalid();
  const declared = definition[2] as CommandEffect | Record<string, CommandEffect>;
  const selected =
    typeof declared.effect === "string"
      ? (declared as CommandEffect)
      : (declared as Record<string, CommandEffect>)[String(request.operation)];
  if (!selected || !["read", "subscription", "mutation"].includes(selected.effect)) invalid();
  return selected;
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function identifier(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 256;
}
function invalid(): never {
  throw Object.assign(new Error("无效桌面操作或参数"), { code: "INVALID_DESKTOP_REQUEST" });
}
function isUnsettledOutcomeKind(kind: unknown) {
  return kind === "admitted" || kind === "unconfirmed";
}
function desktopError(error: unknown): DesktopError {
  const value = record(error) || error instanceof Error ? error : {};
  const code = "code" in value ? value.code : undefined;
  const requestId = "requestId" in value ? value.requestId : undefined;
  const reason =
    "data" in value && record(value.data) && typeof value.data.reason === "string"
      ? value.data.reason
      : "reason" in value && typeof value.reason === "string"
        ? value.reason
        : undefined;
  const data = "data" in value && record(value.data) ? value.data : {};
  const rawOutcome = "outcome" in value ? value.outcome : data.outcome;
  const rawRecovery = "recovery" in value ? value.recovery : data.recovery;
  let outcome: DesktopError["outcome"];
  if (record(rawOutcome) && (rawOutcome.kind === "noMutation" || rawOutcome.kind === "rejected"))
    outcome = { kind: rawOutcome.kind };
  if (
    record(rawOutcome) &&
    isUnsettledOutcomeKind(rawOutcome.kind) &&
    record(rawOutcome.operation)
  ) {
    const op = rawOutcome.operation;
    const target = op.target;
    if (
      typeof op.method === "string" &&
      /^[A-Za-z][A-Za-z0-9/]*$/.test(op.method) &&
      op.method.length <= 128 &&
      (op.requestId === undefined || identifier(op.requestId)) &&
      record(target)
    ) {
      let safeTarget: import("../../../runtime-client/core.js").OperationTarget | undefined;
      if (target.kind === "project") safeTarget = { kind: "project" };
      if (target.kind === "thread" && identifier(target.threadId))
        safeTarget = { kind: "thread", threadId: String(target.threadId) };
      if (target.kind === "task" && identifier(target.taskId))
        safeTarget = { kind: "task", taskId: String(target.taskId) };
      if (safeTarget)
        outcome = {
          kind: rawOutcome.kind,
          operation: {
            method: op.method,
            ...(typeof op.requestId === "string" ? { requestId: op.requestId } : {}),
            target: safeTarget,
          },
        };
    }
  }
  const recovery: DesktopError["recovery"] =
    record(rawRecovery) &&
    ["retryRead", "queryOriginal", "needsUser", "none"].includes(String(rawRecovery.kind))
      ? {
          kind: rawRecovery.kind as NonNullable<DesktopError["recovery"]>["kind"],
        }
      : undefined;
  const originalId = outcome && "operation" in outcome ? outcome.operation.requestId : requestId;
  // 桌面直连有时只返回错误码；有原回执或明确标志时以它们为准。
  const reportedUnknown = "submissionUnknown" in value ? value.submissionUnknown : undefined;
  const unknown = outcome
    ? isUnsettledOutcomeKind(outcome.kind)
    : typeof reportedUnknown === "boolean"
      ? reportedUnknown
      : code === "SUBMISSION_UNKNOWN";
  return {
    message: typeof value.message === "string" ? value.message.slice(0, 4096) : "桌面操作失败",
    ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
    ...(unknown || code === "SUBMISSION_UNKNOWN" ? { submissionUnknown: unknown } : {}),
    ...(typeof originalId === "string" && identifier(originalId) ? { requestId: originalId } : {}),
    ...(reason ? { reason: reason.slice(0, 128) } : {}),
    ...(("delivery" in value ? value.delivery : data.delivery) === "resultUnavailable"
      ? { delivery: "resultUnavailable" as const }
      : {}),
    ...(outcome ? { outcome } : {}),
    ...(recovery ? { recovery } : {}),
  };
}

/** 无明确拒绝或结算证据的断连、坏回执仍需核对原操作。 */
function outcomeUnknown(error: unknown) {
  if (!record(error)) return true;
  if (typeof error.submissionUnknown === "boolean") return error.submissionUnknown;
  return typeof error.code !== "string" || error.code === "SUBMISSION_UNKNOWN";
}

/** A malformed response does not establish whether a write was admitted. */
function commandResponseError(
  name: string,
  params: Record<string, unknown>,
  cause: unknown,
  semantics: CommandEffect = commandSemantics(name, params),
) {
  const write = semantics.effect === "mutation";
  const requestId = semantics.requestId ? params[semantics.requestId] : undefined;
  return Object.assign(new Error("Invalid Desktop command response", { cause }), {
    code: "DESKTOP_RESPONSE_INVALID",
    ...(typeof requestId === "string" ? { requestId } : {}),
    ...(write
      ? {
          submissionUnknown: true,
          outcome: { kind: "unconfirmed" },
          recovery: { kind: "queryOriginal" },
        }
      : { outcome: { kind: "noMutation" }, recovery: { kind: "retryRead" } }),
  });
}

export {
  commandDefinitions,
  commandSemantics,
  desktopError,
  commandResponseError,
  outcomeUnknown,
  isUnsettledOutcomeKind,
  record,
  identifier,
  invalid,
};
