import { allocate, worktreeOptions } from "../../worktree/model";
import type { DesktopSwarm } from "../../swarm/desktop";
import { tr } from "../../../shared/i18n";
import { localImage, rememberImage } from "./thumbnails";
import { CreationOutbox, firstMessagePreview, openCreatedThread, previewEditor, selectWorktree, nonGitFolder, type FirstMessagePreview, isConfirmedDefiniteRejection } from "../../../../client-ts/src/composer-session/index.ts";
import { finishUpload } from "../drafts";
import type {
  RemoteCommandResult,
  RemoteCreationWorktree,
  RemoteSessionCreateParams,
  WorkbenchWorktreeOperation,
  WorkbenchWorktreeValue,
} from "../../../../client-ts/generated/host-protocol";
import type {
  ShellHostAdapter,
  Permission,
  Upload,
  Model,
  Attachment,
  PersistedPastedBlock,
} from "../types";
import { threadOutbox } from "./outgoing";
import { Composer, Submissions, scopeKey, messageReceipt } from "./controller";
import {
  type Effort,
  type Project,
  type Catalog,
  modelGroups,
  loadCatalog,
  permissionMenu,
  requirePreset,
  planModeOptions,
  workspaceParams,
  missingAttachments,
  swarmBrief,
  swarmMessage,
} from "./catalog";

type Options = Extract<WorkbenchWorktreeValue, { branches?: string[]; defaultRoot: string }>;

export class WorktreeStarter {
  options?: Options;
  defaultBranch = "HEAD";
  get usesDomain() { return !!this.host.domainTransport?.getConnectionState().domainsV1Negotiated; }
  selection?: RemoteCreationWorktree;
  record?: WorkbenchWorktreeOperation;
  requestId?: string;
  private epoch = 0;
  private disposed = false;
  private cancelling = false;
  cancelCommandId?: string;
  constructor(
    private host: ShellHostAdapter,
    readonly project: Project & { continuedFrom?: string },
    private sourceRoot: string,
  ) {}
  dispose() {
    this.disposed = true;
    this.epoch++;
  }
  async load() {
    if (this.disposed) return;
    const epoch = ++this.epoch;
    if (this.host.domainTransport && this.usesDomain) {
      const options = await worktreeOptions(this.host.domainTransport, this.project.projectId);
      if (this.disposed || epoch !== this.epoch) return;
      this.defaultBranch = options.defaultBranch;
      this.options = {
        defaultRoot: "", branches: [...options.branches], worktrees: [], environmentRevision: 0,
        settings: { branchPrefix: "", worktreeRoot: "", fetchBeforeCreate: false, autoCleanup: false, keepCount: 10 },
        environments: options.environments.map(({ id, name }) => ({
          id, name, setup: { default: "" }, cleanup: { default: "" }, actions: [],
        })),
      };
      if (this.project.continuedFrom && !this.selection) this.choose(this.defaultBranch);
      return this.options;
    }
    const result = await this.host.workbenchRead!<Options>("worktree.read", {
      ...workspaceParams(this.project),
      operation: "worktreeOptions",
      sourceRoot: this.sourceRoot,
    });
    if (this.disposed || epoch !== this.epoch) return;
    if (!Array.isArray(result.branches) || !result.settings)
      throw Error("Invalid worktree options");
    this.options = result;
    if (nonGitFolder(result) && !this.requestId) this.selection = undefined;
    return result;
  }
  branches(query: string) {
    return (
      this.options?.branches?.filter((b) => b.toLowerCase().includes(query.toLowerCase())) ?? []
    );
  }
  choose(ref = "HEAD", environmentId?: string, branch = "") {
    const selection = this.options && selectWorktree(this.options, this.sourceRoot, ref, environmentId, branch);
    if (this.requestId || this.cancelCommandId || !selection) throw Error("Selection unavailable");
    this.selection = selection;
  }
  fallback() {
    if (
      this.cancelling ||
      this.cancelCommandId ||
      (this.requestId && !["cancelled", "failed"].includes(this.record?.state ?? ""))
    )
      throw Error("Creation unsettled");
    this.cancelCommandId = undefined;
    this.requestId = undefined;
    this.record = undefined;
    this.selection = undefined;
    this.epoch++;
  }
  track(id: string) {
    if (this.requestId && this.requestId !== id) throw Error("Creation pending");
    this.requestId = id;
  }
  /** 仅在明确确认命令未派发（notDispatched）时清理对应 requestId，恢复 fallback 能力。 */
  clearNotDispatched(id: string) {
    if (this.requestId === id && !this.record && !this.cancelCommandId) {
      this.requestId = undefined;
      this.epoch++;
    }
  }
  private adopt(result: WorkbenchWorktreeOperation) {
    if (
      !this.requestId ||
      result.requestId !== this.requestId ||
      result.projectId !== workspaceParams(this.project).projectId
    )
      throw Error("Foreign worktree");
    if (
      this.record &&
      (["cancelled", "failed", "ready"].includes(this.record.state) ||
        Number(this.record.recordRevision ?? 0) > Number(result.recordRevision ?? 0))
    )
      return this.record;
    return (this.record = result);
  }
  async progress() {
    if (this.disposed) return;
    const requestId = this.requestId;
    if (!requestId) throw Error("No creation");
    const epoch = this.epoch;
    const result = await this.host.workbenchRead!<
      WorkbenchWorktreeOperation | { state: "missing" }
    >("worktree.read", {
      ...workspaceParams(this.project),
      operation: "worktreeRead",
      requestId,
      snapshotOnly: true,
    });
    if (this.disposed || epoch !== this.epoch) return;
    if (result.state === "missing") return;
    return this.adopt(result);
  }
  async cancel() {
    if (
      !this.requestId ||
      this.cancelCommandId ||
      this.cancelling ||
      ["ready", "cancelled", "failed"].includes(this.record?.state ?? "")
    )
      throw Error("Cannot cancel");
    this.cancelling = true;
    const commandId = (this.cancelCommandId = crypto.randomUUID());
    try {
      const result = await this.host.workbenchWrite!<WorkbenchWorktreeOperation>(
        "worktree.command",
        {
          ...workspaceParams(this.project),
          operation: "worktreeCancel",
          worktreeRequestId: this.requestId,
          requestId: commandId,
        },
        { commandId },
      );
      if (!result.receipt || result.submissionUnknown !== false)
        throw Error("Cancellation unconfirmed");
      this.cancelCommandId = undefined;
      return this.adopt(result.receipt);
    } catch (error) {
      if (isConfirmedDefiniteRejection(error, commandId)) {
        this.cancelCommandId = undefined;
      }
      throw error;
    } finally {
      this.cancelling = false;
    }
  }
  /** 独立核对未决取消命令（cancelCommandId）回执与工作树状态，确认终态后才解除取消锁。 */
  async checkCancel(): Promise<"accepted" | "rejected" | "unknown"> {
    const commandId = this.cancelCommandId;
    if (!commandId || this.cancelling) return "unknown";
    if (this.host.readWorkbenchCommandReceipt) {
      const connectionId = this.host.connectionIdentity?.()?.connectionId ?? "";
      const receipt = await this.host.readWorkbenchCommandReceipt(
        commandId,
        "worktree.command",
        connectionId,
      );
      if (receipt.status === "accepted" || receipt.status === "rejected") {
        this.cancelCommandId = undefined;
        if (this.requestId) await this.progress();
        return receipt.status;
      }
      return "unknown";
    }
    if (this.host.readFrozenReceipt) {
      const r = (await this.host.readFrozenReceipt(
        this.project.projectId,
        commandId,
      )) as RemoteCommandResult;
      if (
        r &&
        typeof r === "object" &&
        Object.getPrototypeOf(r) === Object.prototype &&
        r.commandId === commandId &&
        r.submissionUnknown === false &&
        (r.admissionState === "accepted" || r.admissionState === "rejected")
      ) {
        this.cancelCommandId = undefined;
        if (this.requestId) await this.progress();
        return r.admissionState;
      }
    }
    return "unknown";
  }
}

export type Draft = {
  text: string;
  pastedBlocks?: PersistedPastedBlock[];
  model?: Model;
  permission: Permission;
  effort?: Effort;
  tier?: "fast" | "default";
  plan?: boolean;
  goal?: boolean;
  files?: Upload[];
  attachments?: Attachment[];
};

export type DraftHandoffPayload = {
  text: string;
  pastedBlocks?: PersistedPastedBlock[];
  files?: Upload[];
  attachments?: Attachment[];
};

export function composeDraftText(draft: Pick<Draft, "text" | "pastedBlocks">): string {
  const parts: string[] = [];
  if (draft.text.trim()) parts.push(draft.text.trim());
  for (const block of draft.pastedBlocks ?? []) {
    if (block.text) parts.push(block.text);
  }
  return parts.join("\n\n");
}

export function creationParams(
  input: Draft,
  catalog: Catalog,
  worktree?: RemoteCreationWorktree,
): RemoteSessionCreateParams {
  const { model, effort, tier, permission, goal, plan, files, attachments } = input;
  const fullText = composeDraftText(input);
  if (
    (!fullText.trim() && !files?.length && !attachments?.length) ||
    missingAttachments(attachments ?? []).length
  )
    throw Error("Missing input or attachment");
  if (goal && (plan || files?.length || attachments?.length || catalog.features?.goals !== true))
    throw Error("Goal requires text only");
  const row =
    model &&
    modelGroups(catalog)
      .get(model.providerId)
      ?.find((m) => m.modelId === model.modelId);
  if (
    (model && !row?.available) ||
    (effort && !row?.efforts.includes(effort)) ||
    (tier === "fast" && !row?.fast)
  )
    throw Error("Invalid model");
  return {
    options: {
      ...requirePreset(permissionMenu(catalog.features), permission),
      ...planModeOptions(!!plan),
    },
    parameters: { reasoningEffort: effort, serviceTier: tier },
    ...(model && { model: { providerId: model.providerId, modelId: model.modelId } }),
    ...(worktree && { worktree }),
  };
}

type DraftPhase =
  | "editing"
  | "creating"
  | "unknown"
  | "created"
  | "sending"
  | "sent"
  | "cancelled"
  | "failed";

type SharedDraftSession = {
  draft: Draft;
  revision: number;
  phase: DraftPhase;
  preview?: FirstMessagePreview;
  pendingFirstMessage?: FirstMessagePreview;
  followUps?: CreationOutbox;
  createdOutbox?: ReturnType<typeof threadOutbox>;
  rewriteHandoff?: boolean;
  contentEdit?: "followUp" | "replacement";
  created?: { projectId: string; threadId: string };
  first?: Composer;
  submitting: boolean;
  revealSwarm?: boolean;
  claiming?: boolean;
  stopped: boolean;
  stopOnAcceptance?: string;
  worktreeRequestId?: string;
  worktreeSelection?: RemoteCreationWorktree;
  worktreeRecord?: WorkbenchWorktreeOperation;
  cancelCommandId?: string;
};

// 进程会话级按主体+项目保留新会话创建、首发未决与草稿修订直至移交完成，防重挂载重建第二线程。
const rejectedRows = new Map<string, CreationOutbox["rows"]>();
const draftSessions = new Map<string, SharedDraftSession>();
// 工作台切换到目标线程可能晚于草稿卸载，按同一授权主体和目标保留首发预览。
const sentPreviews = new Map<string, FirstMessagePreview>();
export function sentPreview(host: ShellHostAdapter, projectId: string, threadId: string) {
  const key = scopeKey(host, { projectId }, threadId);
  const preview = sentPreviews.get(key);
  if (!preview) return;
  return { preview, clear() {
    if (sentPreviews.get(key) === preview) sentPreviews.delete(key);
  } };
}
const draftListeners = new Map<string, Set<() => void>>();

function notifyDraftKey(key: string) {
  const listeners = draftListeners.get(key);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

export function clearSharedDraftSessions() {
  draftSessions.clear();
  rejectedRows.clear();
  sentPreviews.clear();
  draftListeners.clear();
}

export class DraftComposer {
  readonly submissions: Submissions;
  readonly tree: WorktreeStarter;
  private readonly stateKey: string;
  private shared: SharedDraftSession;
  private disposed = false;

  constructor(
    private host: ShellHostAdapter,
    readonly project: Project & { continuedFrom?: string },
    sourceRoot: string,
  ) {
    this.stateKey = scopeKey(host, project);
    this.submissions = new Submissions(host, project, this.stateKey);
    this.tree = new WorktreeStarter(host, project, sourceRoot);

    const existing = draftSessions.get(this.stateKey);
    if (existing) {
      this.shared = existing;
      if (existing.worktreeSelection) this.tree.selection = existing.worktreeSelection;
      if (existing.worktreeRequestId) this.tree.track(existing.worktreeRequestId);
      if (existing.worktreeRecord) this.tree.record = existing.worktreeRecord;
      if (existing.cancelCommandId) this.tree.cancelCommandId = existing.cancelCommandId;
    } else {
      this.shared = {
        draft: { text: "", permission: "ask" },
        revision: 0,
        phase: "editing",
        submitting: false,
        stopped: false,
      };
    }

    const pending = this.submissions.pending;
    if (pending || this.shared.first?.submissions.pending || this.tree.cancelCommandId) {
      if (!this.shared.submitting) this.shared.phase = "unknown";
      if (pending?.worktree) this.tree.track(pending.commandId);
      this.persistShared();
    }
  }

  get preview() {
    return this.shared.preview;
  }
  get editor() {
    const pending = this.shared.pendingFirstMessage;
    const revision = pending && !this.shared.contentEdit ? pending.draftRevision : this.revision;
    return previewEditor(this.shared.draft, revision, this.preview);
  }
  get draft(): Draft {
    return this.shared.draft;
  }
  set draft(value: Draft) {
    this.shared.draft = value;
  }
  get revision(): number {
    return this.shared.revision;
  }
  set revision(value: number) {
    this.shared.revision = value;
  }
  get phase(): DraftPhase {
    return this.shared.phase;
  }
  set phase(value: DraftPhase) {
    this.shared.phase = value;
  }
  get created(): { projectId: string; threadId: string } | undefined {
    return this.shared.created;
  }
  set created(value: { projectId: string; threadId: string } | undefined) {
    this.shared.created = value;
  }
  get stopOnAcceptance() {
    return this.shared.stopOnAcceptance;
  }
  get stoppableRequest() {
    const pending = this.submissions.pending ?? this.shared.first?.submissions.pending;
    if (pending && (pending.firstMessage || pending.method === "session.send")) return pending.commandId;
    const outgoing = this.shared.createdOutbox;
    return outgoing?.acceptedTurn ? outgoing.opening?.creationCommandId : undefined;
  }
  requestStop() {
    const id = this.stoppableRequest;
    if (!id || this.disposed || this.stopOnAcceptance || !this.host.authority?.() ||
        scopeKey(this.host, this.project) !== this.stateKey) return;
    const { created, createdOutbox } = this.shared;
    if (created && createdOutbox?.opening?.creationCommandId === id) {
      createdOutbox.requestStop(createdOutbox.acceptedTurn);
      this.dispatchAcceptedStop(created, createdOutbox);
      this.persistShared();
      return;
    }
    this.shared.stopOnAcceptance = id;
    this.shared.followUps?.fail({ scope: this.stateKey, creationCommandId: id }, tr("Stopped"));
    this.persistShared();
  }
  get followUps() {
    return this.shared.createdOutbox?.rows ?? this.shared.followUps?.rows ?? [];
  }
  get rejected() {
    return rejectedRows.get(this.stateKey) ?? [];
  }
  review(id: string, restore: boolean) {
    const row = this.rejected.find(item => item.id === id);
    if (!row || this.disposed || this.shared.submitting || this.submissions.pending || this.created) return;
    const remaining = this.rejected.filter(item => item !== row);
    if (remaining.length) rejectedRows.set(this.stateKey, remaining);
    else rejectedRows.delete(this.stateKey);
    if (restore) this.change({ text: [this.editor.text, row.text].filter(Boolean).join("\n\n") });
    this.persistShared();
  }
  private get creationKey() {
    const pending = this.submissions.pending;
    if (this.phase === "creating" && pending?.firstMessage && pending.sending &&
        this.shared.pendingFirstMessage?.requestId === pending.commandId)
      return { scope: this.stateKey, creationCommandId: pending.commandId };
  }
  get canQueue() {
    if (this.disposed || this.stopOnAcceptance || !this.host.authority?.()?.capabilities?.canSend ||
        scopeKey(this.host, this.project) !== this.stateKey) return false;
    const key = this.creationKey;
    return key ? !!this.shared.followUps?.canEnqueue(key) : this.phase === "sent" && !!this.shared.createdOutbox?.opening;
  }
  discardFollowUp(id: string) {
    if (!this.canQueue) return;
    const key = this.creationKey;
    if (key) this.shared.followUps?.discard(key, id);
    else this.shared.createdOutbox?.remove(id);
    this.persistShared();
  }
  enqueueFollowUp(text: string, draftRevision: number) {
    if (!this.canQueue || draftRevision !== this.revision || !text.trim() || this.editor.goal ||
        this.editor.files?.length || this.editor.attachments?.length) return false;
    const key = this.creationKey;
    const added = key ? this.shared.followUps?.enqueue(key, { id: crypto.randomUUID(), text, draftRevision })
      : this.shared.createdOutbox?.enqueueOpening(text);
    if (added && this.revision === draftRevision) this.change({ text: "", pastedBlocks: [] });
    return !!added;
  }
  get hasPendingFirstSend(): boolean {
    return Boolean(this.shared.first?.submissions.pending);
  }
  get hasPendingWorktreeCancel(): boolean {
    return Boolean(this.tree.cancelCommandId);
  }

  subscribe(listener: () => void): () => void {
    let set = draftListeners.get(this.stateKey);
    if (!set) {
      set = new Set();
      draftListeners.set(this.stateKey, set);
    }
    set.add(listener);
    const unsubSub = this.submissions.subscribe(listener);
    return () => {
      unsubSub();
      set?.delete(listener);
      if (set?.size === 0) draftListeners.delete(this.stateKey);
    };
  }

  private syncTreeToShared() {
    this.shared.worktreeRequestId = this.tree.requestId;
    this.shared.worktreeSelection = this.tree.selection;
    this.shared.worktreeRecord = this.tree.record;
    this.shared.cancelCommandId = this.tree.cancelCommandId;
  }

  private persistShared() {
    this.syncTreeToShared();
    if (
      this.shared.created ||
      this.shared.submitting ||
      this.submissions.pending ||
      this.shared.first?.submissions.pending ||
      this.tree.requestId ||
      this.tree.cancelCommandId ||
      this.shared.phase !== "editing"
    ) {
      draftSessions.set(this.stateKey, this.shared);
    }
    notifyDraftKey(this.stateKey);
  }

  /** 返回待移交的完整草稿载体（正文、粘贴块、未上传文件与已上传附件），供外层确认接管后再清理共享态。 */
  pendingHandoff(): DraftHandoffPayload | undefined {
    const d = this.shared.draft;
    const hasText = d.text.length > 0;
    const hasBlocks = (d.pastedBlocks?.length ?? 0) > 0;
    const hasFiles = (d.files?.length ?? 0) > 0;
    const hasAttachments = (d.attachments?.length ?? 0) > 0;
    if (!this.shared.rewriteHandoff && !hasText && !hasBlocks && !hasFiles && !hasAttachments) return undefined;
    return {
      text: d.text,
      ...(hasBlocks ? { pastedBlocks: [...(d.pastedBlocks ?? [])] } : {}),
      ...(hasFiles ? { files: [...(d.files ?? [])] } : {}),
      ...(hasAttachments ? { attachments: [...(d.attachments ?? [])] } : {}),
    };
  }

  get canHandoff() {
    return (
      draftSessions.get(this.stateKey) === this.shared &&
      !this.shared.submitting &&
      !this.shared.claiming &&
      !this.submissions.pending &&
      !this.shared.first?.submissions.pending &&
      !this.tree.cancelCommandId &&
      (this.phase === "created" || this.phase === "sent")
    );
  }

  async handoff(receive: (isCurrent: () => boolean) => Promise<boolean | void> | boolean | void) {
    if (!this.canHandoff || this.disposed) return false;
    const revision = this.revision;
    const isCurrent = () =>
      draftSessions.get(this.stateKey) === this.shared && this.revision === revision;
    this.shared.claiming = true;
    try {
      const accepted = await receive(isCurrent);
      if (accepted === false || !isCurrent()) return false;
      this.completeHandoff();
      return true;
    } finally {
      this.shared.claiming = false;
      if (this.revision !== revision && this.canHandoff) this.shared.rewriteHandoff = true;
      if (this.canHandoff && (this.phase === "created" || this.revision !== revision)) notifyDraftKey(this.stateKey);
    }
  }

  /** 在外层确认已接管目标线程与保留草稿后再释放进程级草稿状态，绝不先删状态再通知。 */
  completeHandoff() {
    if (
      draftSessions.get(this.stateKey) !== this.shared ||
      this.shared.submitting ||
      this.submissions.pending ||
      this.shared.first?.submissions.pending ||
      this.tree.cancelCommandId
    )
      return;
    draftSessions.delete(this.stateKey);
    notifyDraftKey(this.stateKey);
  }

  dispose() {
    this.disposed = true;
    this.syncTreeToShared();
    this.tree.dispose();
  }

  change(next: Partial<Draft>) {
    const contentChanged = "text" in next || "pastedBlocks" in next || "files" in next || "attachments" in next;
    this.shared.draft = { ...(contentChanged ? this.editor : this.draft), ...next };
    if (contentChanged && this.shared.pendingFirstMessage && !this.shared.contentEdit)
      this.shared.contentEdit = this.shared.preview ? "followUp" : "replacement";
    this.shared.revision++;
    if (draftSessions.get(this.stateKey) === this.shared) {
      this.persistShared();
    }
  }

  private acceptTurn(result: RemoteCommandResult) {
    const created = this.shared.created!;
    const { turnId, queueItemId } = messageReceipt(result);
    if (!turnId || queueItemId) return;
    const outgoing = threadOutbox(scopeKey(this.host, created, created.threadId));
    const stop = this.stopOnAcceptance === result.commandId;
    outgoing.started(result.commandId, turnId, stop);
    if (stop) this.dispatchAcceptedStop(created, outgoing);
    this.shared.stopOnAcceptance = undefined;
  }

  private dispatchAcceptedStop(created: { projectId: string; threadId: string }, outgoing: ReturnType<typeof threadOutbox>) {
    if (this.host.interruptAccepted && created.projectId === this.project.projectId) {
      const interrupt = this.host.interruptAccepted;
      const generation = this.host.liveServiceGeneration?.(created.projectId) ?? this.project.serviceGeneration;
      outgoing.dispatchStop((target, commandId) => interrupt(created.projectId, created.threadId,
        generation, target, commandId), { connectionId: this.host.connectionIdentity?.()?.connectionId, keepIfUnsent: true });
    }
  }

  private accept(result: RemoteCommandResult, fromReceiptLookup = false) {
    if (scopeKey(this.host, this.project) !== this.stateKey) throw Error("Authority changed");
    if (typeof result.threadId !== "string" || !result.threadId) throw Error("Missing thread");
    const receipt = (
      result.receipt && "result" in result.receipt ? result.receipt.result : undefined
    ) as { executionProjectId?: string; configRevision?: number } | undefined;
    this.shared.created = {
      threadId: result.threadId,
      projectId: receipt?.executionProjectId || this.project.projectId,
    };
    // 同一创建回执已包含首发。先结算原修订，再允许订阅者认领下一份草稿。
    const first = this.shared.pendingFirstMessage;
    if (first && first.requestId === result.commandId) {
      this.acceptTurn(result);
      const batch = this.shared.followUps;
      if (batch) {
        const key = { scope: this.stateKey, creationCommandId: result.commandId };
        const revision = result.configRevision ?? receipt?.configRevision ??
          (result.receipt && "configRevision" in result.receipt ? result.receipt.configRevision : undefined);
        const { turnId, queueItemId } = messageReceipt(result);
        const rows = turnId && !queueItemId && revision !== undefined
          ? batch.handoff(key, revision, fromReceiptLookup) : undefined;
        const outgoing = threadOutbox(scopeKey(this.host, this.shared.created, result.threadId));
        if (rows) {
          this.shared.createdOutbox = outgoing;
          outgoing.adoptCreation(result.commandId, revision, rows);
        } else {
          batch.fail(key, tr("Message not sent. Review settings and send again."));
          // Failed rows can only be retried explicitly, with the live configuration.
          outgoing.adoptCreation(result.commandId, undefined, batch.rows.map(row => ({
            ...row, context: { revision: revision ?? 0 },
          })));
        }
        this.shared.followUps = undefined;
      }
      this.shared.pendingFirstMessage = undefined;
      this.settleFirstSend(this.shared.contentEdit ? first.draftRevision : this.revision, first);
    } else if (!this.shared.submitting) this.shared.phase = "created";
    this.persistShared();
    return this.shared.created;
  }

  // 订阅者可同步认领并释放共享态，故仅修改数据，由调用方在解锁后一次性发布。
  private settleFirstSend(revision?: number, preview = this.shared.preview) {
    const { created } = this.shared;
    if (preview && created && preview.draftRevision === revision && !this.shared.draft.goal) {
      sentPreviews.set(scopeKey(this.host, created, created.threadId), preview);
    }
    this.shared.phase = "sent";
    if (this.shared.revision !== revision) return;
    this.shared.draft = {
      ...this.shared.draft,
      text: "",
      pastedBlocks: [],
      files: [],
      attachments: [],
    };
    this.shared.revision++;
  }

  private restoreFollowUpAndClearFirst() {
    // 只合并预览期间另起的后续输入。原文回到编辑框后的修改由用户决定。
    const first = this.shared.pendingFirstMessage;
    const batch = this.shared.followUps;
    if (first && batch) {
      batch.fail({ scope: this.stateKey, creationCommandId: first.requestId }, tr("Failed"));
      if (batch.rows.length) rejectedRows.set(this.stateKey, [...this.rejected, ...batch.rows]);
      this.shared.followUps = undefined;
    }
    if (!this.shared.created && first && this.shared.contentEdit === "followUp") {
      const draft = this.shared.draft;
      this.shared.draft = { ...draft, text: [first.text, draft.text].filter(Boolean).join("\n\n") };
      this.shared.revision++;
    }

    this.shared.contentEdit = undefined;
    this.shared.preview = undefined;
    this.shared.pendingFirstMessage = undefined;
    this.shared.stopOnAcceptance = undefined;
  }

  // 已建线程、首发、停止和工作树各有独立副作用，不能靠保留草稿解锁。
  dismissCreation(commandId: string, confirmedMissing = false) {
    if ((!confirmedMissing && this.followUps.length) || this.stopOnAcceptance || this.disposed || this.shared.submitting || this.phase !== "unknown" ||
        this.created || this.hasPendingFirstSend || this.tree.requestId || this.tree.cancelCommandId ||
        !this.submissions.dismissCreation(commandId)) return;
    this.restoreFollowUpAndClearFirst();
    this.shared.phase = "editing";
    this.shared.stopped = false;
    this.persistShared();
  }

  async check() {
    if (this.shared.submitting) throw Error("Still sending");
    try {
      if (this.tree.cancelCommandId) {
        await this.tree.checkCancel();
        this.persistShared();
      }
      if (this.shared.first?.submissions.pending) {
        const revision = this.shared.first.submissions.pending.draftRevision;
        const accepted = await this.shared.first.check();
        if (!accepted) {
          this.persistShared();
          return;
        }
        this.acceptTurn(accepted);
        this.settleFirstSend(revision);
        this.persistShared();
        return this.shared.created;
      }
      if (this.submissions.pending) {
        const r = await this.submissions.check(id => this.dismissCreation(id, true));
        if (r) {
          const created = this.accept(r, true);
          if (r.receipt && "result" in r.receipt && (r.receipt.result as { worktreeId?: string })?.worktreeId) {
            this.settleFirstSend(this.revision);
            this.persistShared();
          }
          return created;
        }
      }
      if (
        !this.submissions.pending &&
        !this.shared.first?.submissions.pending &&
        !this.tree.cancelCommandId
      ) {
        this.shared.phase = this.shared.created
          ? "created"
          : this.tree.record?.state === "cancelled"
            ? "cancelled"
            : this.tree.record?.state === "failed"
              ? "failed"
              : this.shared.phase;
        this.persistShared();
      }
      return this.shared.created;
    } catch (error) {
      if (
        !this.submissions.pending &&
        !this.shared.first?.submissions.pending &&
        !this.tree.cancelCommandId
      ) {
        this.restoreFollowUpAndClearFirst();
        this.shared.phase = this.shared.created
          ? "created"
          : this.tree.record?.state === "cancelled"
            ? "cancelled"
            : "failed";
      } else {
        this.shared.phase = "unknown";
      }
      this.persistShared();
      throw error;
    }
  }

  async cancel() {
    if (!this.tree.requestId || this.shared.created) throw Error("No active worktree");
    this.shared.stopped = true;
    this.persistShared();
    try {
      const r = await this.tree.cancel();
      // 若原 session.create 仍处于 UNKNOWN 未决状态，绝不把 phase 覆盖为 cancelled 导致隐藏检查入口。
      if (r.state === "cancelled" && !this.submissions.pending && !this.tree.cancelCommandId) {
        this.shared.phase = "cancelled";
      } else if (this.submissions.pending || this.tree.cancelCommandId) {
        this.shared.phase = "unknown";
      }
      this.persistShared();
      return r;
    } catch (error) {
      if (this.tree.cancelCommandId || this.submissions.pending) {
        this.shared.phase = "unknown";
      }
      this.persistShared();
      throw error;
    }
  }

  fallback() {
    if (
      this.shared.created ||
      this.shared.submitting ||
      this.submissions.pending ||
      this.shared.first?.submissions.pending ||
      this.tree.cancelCommandId
    )
      throw Error("Check original creation");
    this.tree.fallback();
    this.shared.stopped = false;
    this.shared.phase = "editing";
    this.syncTreeToShared();
    draftSessions.delete(this.stateKey);
    notifyDraftKey(this.stateKey);
  }

  // 草稿、工作树与提交器共享同一目标对象。已有副作用时必须继续按原代际核对回执。
  rebindGeneration(generation: string) {
    if (!generation || generation === this.project.serviceGeneration || this.disposed ||
        (this.phase !== "editing" && this.phase !== "failed") || this.shared.submitting ||
        this.created || this.submissions.pending || this.tree.requestId || this.tree.cancelCommandId)
      return false;
    this.project.serviceGeneration = generation;
    return true;
  }

  get revealSwarm() {
    return this.shared.revealSwarm;
  }

  async submit(catalog: Catalog, options?: { preserveText?: boolean; swarm?: DesktopSwarm }) {
    if (
      this.disposed ||
      this.shared.submitting ||
      this.shared.created ||
      this.tree.requestId ||
      this.tree.cancelCommandId ||
      this.shared.stopped ||
      this.submissions.pending ||
      this.shared.first?.submissions.pending ||
      catalog.projectId !== this.project.projectId ||
      catalog.serviceGeneration !== this.project.serviceGeneration
    )
      throw Error("Draft unavailable");
    const draft = this.shared.draft,
      revision = this.shared.revision;
    const fullText = options?.preserveText && !draft.pastedBlocks?.length ? draft.text : composeDraftText(draft);
    const brief = swarmBrief(fullText);
    const swarm = options?.swarm;
    if (brief !== undefined && (!swarm?.available() || draft.goal || draft.plan))
      throw Error(tr("Swarm is unavailable for this conversation."));
    if (brief === "" && (draft.files?.length || draft.attachments?.length))
      throw Error(tr("Add a task to send attachments or references."));
    const submitText = brief ? swarmMessage(brief) : fullText;
    const staleCatalog = this.host.liveServiceGeneration &&
      this.host.liveServiceGeneration(this.project.projectId) !== catalog.serviceGeneration;
    if (staleCatalog && (brief === undefined || this.tree.selection)) throw Error("Draft unavailable");
    const initial = staleCatalog ? undefined : creationParams(draft, catalog, this.tree.selection);
    this.shared.submitting = true;
    this.shared.phase = "creating";
    this.persistShared();
    let trackedWorktreeId: string | undefined;
    const current = () => !this.disposed && !this.shared.stopped && this.shared.revision === revision &&
      scopeKey(this.host, this.project) === this.stateKey;
    try {
      let params: RemoteSessionCreateParams;
      if (initial) params = initial;
      else {
        await this.host.refreshShell?.();
        const generation = this.host.liveServiceGeneration?.(this.project.projectId);
        if (!current() || !generation) throw Error("RESYNC_REQUIRED");
        const latest = await loadCatalog(this.host, { ...this.project, serviceGeneration: generation });
        if (!current() || latest.projectId !== this.project.projectId || latest.serviceGeneration !== generation ||
            this.host.liveServiceGeneration?.(latest.projectId) !== generation) throw Error("RESYNC_REQUIRED");
        params = creationParams(draft, latest);
        this.project.serviceGeneration = generation;
      }
      // 附件依赖已建线程的上传授权，目标也有独立的控制回执。
      const firstMessage = brief === undefined && !params.worktree && !draft.goal && !draft.files?.length && !draft.attachments?.length && submitText.trim()
        ? { text: submitText } : undefined;
      const domainTree = this.tree.usesDomain && params.worktree?.mode === "worktree" &&
        brief === undefined && !draft.goal && !draft.files?.length && !draft.attachments?.length && submitText.trim()
        ? params.worktree : undefined;
      if (this.project.continuedFrom && !domainTree) throw Error("Worktree required");
      const result = await this.submissions.dispatch(
        {
          domainAllocate: !!domainTree,
          method: "session.create", connectionId: this.host.connectionIdentity?.()?.connectionId,
          draftRevision: revision, worktree: !!params.worktree, firstMessage: !!firstMessage,
        },
        (commandId) => {
          this.shared.preview = firstMessagePreview(commandId, revision, submitText, draft,
            [...(draft.files ?? []), ...(draft.attachments ?? [])].flatMap(file => localImage(file) ?? []));
          this.shared.contentEdit = undefined;
          this.shared.pendingFirstMessage = firstMessage ? this.shared.preview : undefined;
          if (firstMessage) this.shared.followUps = new CreationOutbox({ scope: this.stateKey, creationCommandId: commandId });
          if (domainTree && this.host.domainTransport) {
            this.persistShared();
            return allocate(this.host.domainTransport, this.project.projectId, commandId, {
              baseBranch: domainTree.ref === "HEAD" || !domainTree.ref ? this.tree.defaultBranch : domainTree.ref,
              environmentId: domainTree.environmentId ?? null, firstMessage: submitText,
              sendId: crypto.randomUUID(), continuedFrom: this.project.continuedFrom ?? null,
              model: params.model ?? null, reasoningEffort: params.parameters?.reasoningEffort ?? null,
              serviceTier: params.parameters?.serviceTier ?? null, permissionPreset: params.options?.permissionPreset ?? null,
              readOnly: params.options?.readOnly ?? null, appendInstructions: params.options?.appendInstructions ?? null,
            });
          }
          if (params.worktree) {
            trackedWorktreeId = commandId;
            this.tree.track(commandId);
          }
          this.persistShared();
          return this.host.command!<RemoteCommandResult>("session.create", {
            projectId: this.project.projectId,
            serviceGeneration: this.project.serviceGeneration,
            ...params,
            ...(firstMessage && { firstMessage }),
            requestId: commandId,
            commandId,
          });
        },
      );
      const { threadId, projectId } = this.accept(result);
      if (domainTree) {
        this.settleFirstSend(revision);
        return result;
      }
      if (firstMessage) return result;
      if (!current()) return;
      const generation = projectId === this.project.projectId
        ? this.project.serviceGeneration
        : (await this.host.activateProject!(projectId)).serviceGeneration;
      if (!current()) return;
      // Bind tools before capturing the live subscription and capabilities used by session.send.
      if (brief !== undefined) {
        await swarm!.ensureCoordinator({ projectId, threadId }, true);
        if (!current()) return;
        this.shared.revealSwarm = true;
        if (!brief) {
          this.shared.preview = undefined;
          this.settleFirstSend(revision);
          return result;
        }
      }
      const opened = await openCreatedThread({
        generation: this.host.liveServiceGeneration?.(projectId) ?? generation,
        current,
        open: generation => this.host.openThread(projectId, threadId, generation),
        refresh: async () => {
          await this.host.refreshShell?.();
          return this.host.liveServiceGeneration?.(projectId);
        },
      });
      if (!opened || !current()) return;
      const { identity, snapshot } = opened;
      const thread = snapshot.thread as {
        desktop: { configuration: { revision: number } };
        goals?: { revision: number };
      };
      const composer = (this.shared.first = new Composer(
        this.host,
        identity,
        projectId === this.project.projectId ? this.project.alias : undefined,
      ));
      for (const file of draft.files ?? []) {
        if (!current()) return;
        const uploaded = await this.host.actions!(identity).upload(file);
        rememberImage(file, uploaded);
        this.shared.draft = finishUpload(this.shared.draft, file, uploaded);
        this.persistShared();
      }
      if (!current()) return;
      const attachments = this.shared.draft.attachments ?? [];
      if (this.shared.preview?.images.length) {
        this.shared.preview = firstMessagePreview(this.shared.preview.requestId, revision, submitText,
          this.draft, attachments.flatMap(file => localImage(file) ?? []));
      }
      this.shared.phase = "sending";
      this.persistShared();
      const sent = draft.goal
        ? await composer.goal(thread.goals?.revision ?? 0, submitText, revision)
        : await composer.send(thread.desktop.configuration.revision, {
            text: submitText,
            attachments,
            draftRevision: revision,
          });
      if (!draft.goal) this.acceptTurn(sent);
      this.settleFirstSend(revision);
      return sent;
    } catch (error) {
      if (
        trackedWorktreeId &&
        error &&
        typeof error === "object" &&
        Object.hasOwn(error, "notDispatched") &&
        (error as { notDispatched?: unknown }).notDispatched === true
      ) {
        this.tree.clearNotDispatched(trackedWorktreeId);
      }
      if (!this.submissions.pending && !this.hasPendingFirstSend) this.restoreFollowUpAndClearFirst();
      else if (this.shared.pendingFirstMessage) this.shared.followUps?.freeze({
        scope: this.stateKey, creationCommandId: this.shared.pendingFirstMessage.requestId,
      });
      this.shared.phase =
        this.submissions.pending ||
        this.shared.first?.submissions.pending ||
        this.tree.cancelCommandId
          ? "unknown"
          : this.shared.created
            ? "created"
            : this.tree.record?.state === "cancelled"
              ? "cancelled"
              : "failed";
      this.persistShared();
      throw error;
    } finally {
      if (this.phase !== "sent") {
        this.shared.preview = undefined;
        if (this.shared.created && this.phase === "creating") this.shared.phase = "created";
      }
      this.shared.submitting = false;
      this.persistShared();
    }
  }
}
