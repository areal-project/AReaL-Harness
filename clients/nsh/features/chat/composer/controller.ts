import { allocate } from "../../worktree/model";
import { recordUnknownReviewSubmission, reconcileReviewSubmission, reviewContextParts,
  type ReviewBatch } from "../../diff/reviewComments";
import {
  ReceiptReconciler, SubmissionLocks, messageReceipt, modelChange, composerReceipt, continuedTurnId, creationMissing, isConfirmedDefiniteRejection, submissionFailureCode, recoverableSendId, recoveredOutcome,
} from "../../../../client-ts/src/composer-session/index.ts";
import type { ThreadOutbox } from "./outgoing";
import { Storage } from "nsh";
import type {
  RemoteCommandResult,
  RemoteConfiguration,
  WorkbenchExecutionCoreModelParameters,
  RemoteSessionSendParams,
} from "../../../../client-ts/generated/host-protocol";
import type { ChatTurn } from "../advancedProjection";
import type { ContextUsageResponse } from "../../../../client-ts/src/usage";
import type {
  ComposerControl as Control,
  ShellHostAdapter,
  OpenSessionResult,
  Permission,
  Attachment,
  ThreadPersistenceStore,
} from "../types";
import {
  type Project,
  type Effort,
  type ModelOption,
  isPlan,
  Reader,
  planModeOptions,
  requirePreset,
  permissionMenu,
  workspaceParams,
  projectUsage,
  missingAttachments,
} from "./catalog";

type Owner = OpenSessionResult["identity"];
export type Config = RemoteConfiguration & {
  revision: number;
  parameters?: WorkbenchExecutionCoreModelParameters;
  contextWindow?: { windowTokens: number } | null;
};
type Pending = {
  projectId: string;
  firstMessage?: boolean;
  connectionId?: string;
  outboxId?: string;
  unknownSince?: number;
  worktree?: boolean;
  domainAllocate?: boolean;
  commandId: string;
  method: "session.control" | "session.send" | "session.create" | "desktop.command";
  threadId?: string;
  targetQueueItemId?: string;
  operation?: Control["operation"];
  revision?: number;
  draftRevision?: number;
  review?: ReviewBatch;
  sending: boolean;
};
export type SubmissionEvent =
  | { kind: "changed" }
  | {
      kind: "accepted";
      method: Pending["method"] | "side" | "compact";
      operation?: Control["operation"];
      draftRevision?: number;
    };

// 键不含连接或订阅，切回同一授权主体的同一线程时仍须先核对原命令。
const locks = new SubmissionLocks<Pending>();
const receipts = new ReceiptReconciler({
  now: Date.now,
  after(ms, run) {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
});
const submissionListeners = new Map<string, Set<(event: SubmissionEvent) => void>>();

type SidePending = {
  requestId: string;
  sourceThreadId: string;
  text: string;
  draftRevision?: number;
  sending: boolean;
};
type CompactPending = {
  commandId: string;
  draftRevision?: number;
  sending: boolean;
};
const sideLocks = new Map<string, SidePending>();
const compactLocks = new Map<string, CompactPending>();

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

function notifyKey(key: string, event: SubmissionEvent = { kind: "changed" }) {
  const listeners = submissionListeners.get(key);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    listener(event);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype);
}

function ownProp<T = unknown>(obj: Record<string, unknown>, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? (obj[key] as T) : undefined;
}

export function scopeKey(host: ShellHostAdapter, p: Pick<Project, "projectId">, threadId?: string) {
  const auth = host.authority?.();
  if (!auth?.hostId || !auth.principal || !p.projectId) throw Error("Missing authority");
  return JSON.stringify([auth.hostId, auth.principal, p.projectId, threadId]);
}
export { messageReceipt } from "../../../../client-ts/src/composer-session/index.ts";

function settle(key: string, p: Pending, r: RemoteCommandResult) {
  if (!locks.current(key, p)) return;
  const result = composerReceipt(p, r);
  if (!result) return;
  if (p.firstMessage && result === "accepted") {
    const first = messageReceipt(r);
    if (!first.turnId && !first.queueItemId) return;
  }
  if (p.review) reconcileReviewSubmission(p.review.key, p.commandId, result === "accepted");
  if (result === "rejected") {
    locks.release(key, p);
    notifyKey(key);
    const errObj = ownProp(r, "error");
    const errCode = isPlainObject(errObj) && typeof ownProp(errObj, "code") === "string"
      ? String(ownProp(errObj, "code"))
      : "Rejected";
    throw Object.assign(Error(errCode), { submissionUnknown: false, commandId: p.commandId, rpcError: true });
  }
  locks.release(key, p);
  notifyKey(key, {
    kind: "accepted",
    method: p.method,
    operation: p.operation,
    draftRevision: p.draftRevision,
  });
  return r;
}
export class Submissions {
  static configuring(key: string) {
    return locks.send(key)?.operation === "configure";
  }
  static busy(key: string) {
    return Boolean(locks.send(key)) || sideLocks.has(key) || compactLocks.has(key);
  }
  constructor(
    private host: ShellHostAdapter,
    private project: Project,
    readonly key: string,
  ) {}
  get queuePending() { return locks.queue(this.key).map(p => ({ ...p })); }
  get pending(): Pending | undefined { return this.sendPending ?? this.queuePending[0]; }
  reconcileQueue(threadId: string, queue: Queue) {
    if (scopeKey(this.host, this.project, threadId) !== this.key) return;
    if (locks.reconcile(this.key, queue)) notifyKey(this.key);
  }
  get sendPending() {
    const p = locks.send(this.key);
    return p && { ...p };
  }
  /** 订阅共享待决锁状态与确认结算广播（旧实例在途请求结束/超时时实时通知重挂载后的新视图）。 */
  subscribe(listener: (event: SubmissionEvent) => void): () => void {
    return Submissions.subscribeScope(this.key, listener);
  }
  static subscribeScope(key: string, listener: (event: SubmissionEvent) => void): () => void {
    let set = submissionListeners.get(key);
    if (!set) {
      set = new Set();
      submissionListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set?.size === 0) submissionListeners.delete(key);
    };
  }
  async dispatch(
    input: Omit<Pending, "commandId" | "sending" | "projectId">,
    send: (id: string) => Promise<RemoteCommandResult>,
  ) {
    if (scopeKey(this.host, this.project, input.threadId) !== this.key)
      throw Error("Authority changed");
    const p: Pending = {
      ...input,
      projectId: this.project.projectId,
      commandId: crypto.randomUUID(),
      sending: true,
    };
    locks.acquire(this.key, p);
    if (p.review) recordUnknownReviewSubmission(p.review.key, p.commandId, p.review.comments);
    notifyKey(this.key);
    let received = false;
    try {
      const r = await send(p.commandId);
      received = true;
      const confirmed = settle(this.key, p, r);
      if (!confirmed) throw Error("UNKNOWN");
      return confirmed;
    } catch (error) {
      if (locks.current(this.key, p) && (isConfirmedDefiniteRejection(error, p.commandId) ||
          (p.method === "desktop.command" && error instanceof Error && "commandId" in error &&
           error.commandId === p.commandId && "submissionUnknown" in error && error.submissionUnknown === false))) {
        if (p.review) reconcileReviewSubmission(p.review.key, p.commandId, false);
        locks.release(this.key, p);
      } else if (locks.current(this.key, p)) {
        console.warn("composer.submission", p.method, submissionFailureCode(error, received));
      }
      throw error;
    } finally {
      p.sending = false;
      if (locks.current(this.key, p)) p.unknownSince = Date.now();
      notifyKey(this.key);
    }
  }
  dismissCreation(commandId: string) {
    const p = locks.send(this.key);
    if (!p || p.method !== "session.create" || p.worktree || p.sending ||
        p.commandId !== commandId || scopeKey(this.host, this.project) !== this.key) return false;
    locks.release(this.key, p);
    notifyKey(this.key);
    return true;
  }
  private async readOriginal(p: Pending, current: () => boolean, onMissing?: (commandId: string) => void) {
    const connection = this.host.connectionIdentity?.()?.connectionId;
    const receipt = await this.host.readFrozenReceipt!(p.projectId, p.commandId) as RemoteCommandResult;
    if (!current() || !locks.current(this.key, p) || scopeKey(this.host, this.project, p.threadId) !== this.key ||
        connection !== this.host.connectionIdentity?.()?.connectionId) return;
    if (p.method === "session.create" && !p.worktree && creationMissing(receipt, p.commandId, p.connectionId, connection)) {
      onMissing?.(p.commandId);
      return;
    }
    return settle(this.key, p, receipt);
  }

  watchSend(commandId: string, outgoing: ThreadOutbox, onSlow: () => void) {
    const p = locks.send(this.key);
    if (!p || p.sending || !p.outboxId || !p.threadId || p.commandId !== commandId) return;
    const { threadId, projectId, outboxId } = p;
    const watch = receipts.watch(this.key, commandId, {
      onSlow,
      read: async (id, current) => {
        if (!locks.current(this.key, p) || p.commandId !== id) return true;
        if (scopeKey(this.host, this.project, threadId) !== this.key) return true;
        let confirmed;
        try {
          confirmed = await this.readOriginal(p, current);
        } catch (error) {
          // Only a validated rejection releases this lock. A failed read never rejects a row.
          if (locks.current(this.key, p) || !isConfirmedDefiniteRejection(error, id)) throw error;
          outgoing.reject(outboxId, error instanceof Error ? error.message : String(error));
          return true;
        }
        if (!confirmed) return false;
        outgoing.accept(outboxId, messageReceipt(confirmed));
        return true;
      },
    }, p.unknownSince);
    const unwatch = this.host.deferred?.()?.watch(commandId, { executionProjectId: projectId, threadId }, watch.wake);
    return { commandId, wake: watch.wake, stop() { watch.stop(); unwatch?.(); } };
  }

  async check(onMissing?: (commandId: string) => void) {
    const p = locks.send(this.key) ?? locks.queue(this.key).find(entry => !entry.sending);
    if (!p) return;
    const commandId = recoverableSendId(p);
    if (!commandId) return;
    if (scopeKey(this.host, this.project, p.threadId) !== this.key)
      throw Error("Authority changed");
    if (p.domainAllocate && this.host.domainTransport) {
      const receipt = await allocate(this.host.domainTransport, p.projectId, commandId);
      if (scopeKey(this.host, this.project, p.threadId) === this.key) return settle(this.key, p, receipt);
      return;
    }
    if (p.method === "desktop.command" && p.threadId) {
      const { projectId, sourceId } = workspaceParams(this.project);
      const result = await this.host.workbenchRead!<Parameters<typeof recoveredOutcome>[0]>("desktop.command", {
        sourceId, command: "reconcile", request: { projectId, requestId: commandId },
      });
      const outcome = recoveredOutcome(result, commandId, p.threadId, {
        method: "areal/turn/submit", requestId: commandId, target: { kind: "thread", threadId: p.threadId },
      });
      if (!outcome || scopeKey(this.host, this.project, p.threadId) !== this.key) return;
      const rejected = outcome.status === "failed" || outcome.accepted === false;
      if (!rejected && !(outcome.accepted === true && outcome.turnId)) return;
      return settle(this.key, p, { method: p.method, commandId, submissionUnknown: false,
        admissionState: rejected ? "rejected" : "accepted", target: { threadId: p.threadId }, turnId: outcome.turnId });
    }
    return this.readOriginal(p, () => true, onMissing);
  }
}

export type Queue = {
  revision: number;
  paused: boolean;
  items: {
    id: string;
    status: string;
    input: { type: string; text?: string; url?: string; name?: string }[];
    truncated?: boolean;
    hasAttachments?: boolean;
  }[];
  complete?: boolean;
};
export type Edit =
  | { kind: "delete"; id: string }
  | { kind: "edit"; id: string; text: string; expectedRevision?: number }
  | { kind: "steer"; id: string; turnId: string }
  | { kind: "sendNow"; id: string }
  | { kind: "reorder"; ids: string[] }
  | { kind: "pause" | "resume" };
export function queueControl(threadId: string, queue: Queue, edit: Edit): Control {
  const base = { threadId, expectedRevision: queue.revision };
  const items = queue.items.filter((i) => i.status === "pending");
  const item = "id" in edit ? items.find((i) => i.id === edit.id) : undefined;
  if ("id" in edit && !item) throw Error("Queue changed");
  switch (edit.kind) {
    case "sendNow":
      return { ...base, operation: "queueSteer", values: { queueItemId: edit.id, expectedTurnId: "idle" } };
    case "pause":
      return { ...base, operation: "queuePause", values: {} };
    case "resume":
      return { ...base, operation: "queueResume", values: {} };
    case "delete":
      return { ...base, operation: "queueRemove", values: { queueItemId: edit.id } };
    case "edit": {
      if (edit.expectedRevision !== undefined && edit.expectedRevision !== queue.revision)
        throw Error("Queue changed");
      // 对齐 core/host/src/gateway/projection.rs:27-30,436：多文本段按空串连接计算 UTF-8 字节长度。
      const previewText = item!.input
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("");
      if (
        !edit.text.trim() ||
        item!.hasAttachments ||
        item!.truncated ||
        utf8Bytes(previewText) > 1024 ||
        item!.input.some((i) => i.type !== "text")
      )
        throw Error("Cannot edit this item");
      return {
        ...base,
        operation: "queueUpdate",
        values: { queueItemId: edit.id, text: edit.text },
      };
    }
    case "steer":
      if (!edit.turnId) throw Error("Missing turn");
      return {
        ...base,
        operation: "queueSteer",
        values: { queueItemId: edit.id, expectedTurnId: edit.turnId },
      };
    case "reorder":
      if (
        queue.complete === false ||
        edit.ids.length > 128 ||
        items.length !== edit.ids.length ||
        new Set(edit.ids).size !== items.length ||
        !items.every((i) => edit.ids.includes(i.id))
      )
        throw Error("Queue changed");
      return { ...base, operation: "queueReorder", values: { queueItemIds: edit.ids } };
    default:
      throw Error("Invalid edit");
  }
}
export type Message = {
  review?: ReviewBatch;
  text: string;
  attachments?: Attachment[];
  conversationQuotes?: RemoteSessionSendParams["conversationQuotes"];
  draftRevision: number;
};
export class Composer {
  readonly submissions: Submissions;
  readonly usage = new Reader<ReturnType<typeof projectUsage>>();
  constructor(
    private host: ShellHostAdapter,
    readonly owner: Owner,
    private alias?: Project["alias"],
    private store?: Pick<ThreadPersistenceStore, "mutateDraft">,
  ) {
    this.submissions = new Submissions(host, { ...owner, alias }, scopeKey(host, owner, owner.threadId));
  }
  private async clear(revision?: number) {
    if (revision !== undefined)
      await this.store?.mutateDraft?.(this.owner.projectId, this.owner.threadId, {
        kind: "clear",
        expectedRevision: revision,
      });
  }
  async check() {
    const pending = this.submissions.sendPending;
    const receipt = await this.submissions.check();
    if (receipt) await this.clear(pending?.draftRevision);
    return receipt;
  }
  private active = () => this.host.composerLive?.(this.owner) === true;
  private requireLive() {
    if (!this.active()) throw Error("Subscription changed");
  }
  private get target() {
    return workspaceParams({ ...this.owner, alias: this.alias });
  }
  private async manage<T>(operation: "context" | "inspect") {
    this.requireLive();
    const { sourceId, projectId } = this.target;
    const value = await this.host.workbenchRead!<T>("desktop.command", {
      sourceId,
      command: "manage",
      request: {
        projectId,
        threadId: this.owner.threadId,
        operation,
        ...(operation === "context" && { offset: 0, limit: 1 }),
      },
    });
    this.requireLive();
    return value;
  }
  readUsage(revision: number, last?: ChatTurn, windowTokens?: number) {
    return this.usage.read(async () => {
      const response = await this.manage<ContextUsageResponse>("context");
      if (
        response.threadId !== this.owner.threadId ||
        response.contextUsage.basis.configurationRevision !== revision
      )
        throw Error("Context changed");
      return projectUsage(response, last, windowTokens);
    }, this.active);
  }
  async inspect() {
    const data = await this.manage<{ configuration: Config; activeTurnId?: string | null }>(
      "inspect",
    );
    if (!Number.isSafeInteger(data.configuration?.revision)) throw Error("Missing revision");
    return data;
  }
  private control(params: Control, draftRevision?: number, review?: ReviewBatch, outboxId?: string) {
    this.requireLive();
    if (!Number.isSafeInteger(params.expectedRevision) || params.expectedRevision < 0)
      throw Error("Missing revision");
    return this.submissions
      .dispatch(
        {
          method: "session.control",
          threadId: this.owner.threadId,
          operation: params.operation,
          targetQueueItemId: "queueItemId" in params.values ? params.values.queueItemId : undefined,
          outboxId,
          review,
          revision: params.expectedRevision,
          draftRevision,
        },
        (id) => this.host.composerControl!(this.owner, id, params),
      )
      .then(async (r) => {
        await this.clear(draftRevision);
        return r;
      });
  }
  configure(
    expectedRevision: number,
    values: Extract<Control, { operation: "configure" }>["values"],
  ) {
    return this.control({
      threadId: this.owner.threadId,
      operation: "configure",
      expectedRevision,
      values,
    });
  }
  async permission(
    config: Config,
    preset: Permission,
    menu: ReturnType<typeof permissionMenu>,
    prefs: Preferences,
  ) {
    if (config.profile?.readOnly) throw Error("Read only");
    const options = requirePreset(menu, preset);
    const result = await this.configure(config.revision, { options });
    await prefs.save("permission", preset);
    return result;
  }
  async model(
    config: Config,
    row: ModelOption,
    effort?: Effort | "default",
    tier?: "default" | "fast",
  ) {
    if (
      !Object.hasOwn(row, "available") ||
      !row.available ||
      (effort && effort !== "default" && !row.efforts.includes(effort)) ||
      (tier === "fast" && !row.fast)
    )
      throw Error("Unsupported model choice");
    if (!this.host.composerControl) throw Error("Configuration unconfirmed");
    return this.configure(config.revision, modelChange(row, effort, tier));
  }
  plan(config: Config, enabled: boolean) {
    if (config.profile?.readOnly || (config.options?.readOnly && !isPlan(config)))
      throw Error("Read only");
    return this.configure(config.revision, {
      options: planModeOptions(enabled, config.options?.appendInstructions),
    });
  }
  async approve(config: Config, message: Message, currentRevision: () => number) {
    if (
      !isPlan(config) ||
      missingAttachments(message.attachments ?? []).length ||
      !message.text.trim() ||
      currentRevision() !== message.draftRevision
    )
      throw Error("Draft changed");
    await this.plan(config, false);
    const { configuration, activeTurnId } = await this.inspect();
    if (
      configuration.revision !== config.revision + 1 ||
      configuration.options?.readOnly !== false ||
      activeTurnId ||
      currentRevision() !== message.draftRevision
    )
      throw Error("Plan changed");
    return this.send(configuration.revision, message);
  }
  goal(expectedRevision: number, objective: string, draftRevision?: number) {
    if (!objective.trim()) throw Error("Empty objective");
    return this.control(
      {
        threadId: this.owner.threadId,
        operation: "goalCreate",
        expectedRevision,
        values: { objective, inferLimits: true },
      },
      draftRevision,
    );
  }
  get pendingSide() {
    const p = sideLocks.get(this.submissions.key);
    return p && { ...p };
  }
  get pendingCompact() {
    const p = compactLocks.get(this.submissions.key);
    return p && { ...p };
  }
  async continueExecution(expectedTurnId: string, expectedConfigRevision: number) {
    this.requireLive();
    const { threadId, connectionId } = this.owner;
    const { sourceId, projectId } = this.target;
    return this.submissions.dispatch({ method: "desktop.command", threadId }, async commandId => {
      const result = await this.host.workbenchWrite!<unknown>(
        "desktop.command", { sourceId, command: "continue", request: {
          projectId, threadId, expectedTurnId, expectedConfigRevision, requestId: commandId,
        } }, { commandId, expectedConnectionId: connectionId },
      );
      const turnId = continuedTurnId(result.receipt, commandId, threadId, expectedTurnId);
      if (result.commandId !== commandId || result.submissionUnknown !== false || result.admissionState !== "accepted" ||
          !turnId) throw Error("UNKNOWN");
      return { ...result, receipt: undefined, target: { threadId }, turnId };
    });
  }
  async compact(draftRevision?: number) {
    this.requireLive();
    if (compactLocks.has(this.submissions.key)) throw Error("Compact pending");
    const commandId = crypto.randomUUID();
    const entry: CompactPending = { commandId, draftRevision, sending: true };
    compactLocks.set(this.submissions.key, entry);
    notifyKey(this.submissions.key);
    try {
      const result = await this.host.workbenchWrite!<Record<string, unknown>>(
        "manage.command",
        {
          ...this.target,
          threadId: this.owner.threadId,
          operation: "contextCompact",
          requestId: commandId,
        },
        { commandId, expectedConnectionId: this.owner.connectionId },
      );
      if (result.submissionUnknown !== false || result.admissionState !== "accepted")
        throw Error("UNKNOWN");
      if (compactLocks.get(this.submissions.key) === entry) {
        compactLocks.delete(this.submissions.key);
        notifyKey(this.submissions.key, {
          kind: "accepted",
          method: "compact",
          draftRevision,
        });
      }
      await this.clear(draftRevision);
      return result;
    } catch (error) {
      if (
        compactLocks.get(this.submissions.key) === entry &&
        isConfirmedDefiniteRejection(error, commandId)
      ) {
        compactLocks.delete(this.submissions.key);
      }
      throw error;
    } finally {
      entry.sending = false;
      notifyKey(this.submissions.key);
    }
  }
  async checkCompact(): Promise<"accepted" | "rejected" | "unknown"> {
    const entry = compactLocks.get(this.submissions.key);
    if (!entry || entry.sending) return "unknown";
    if (this.host.readWorkbenchCommandReceipt) {
      const res = await this.host.readWorkbenchCommandReceipt(
        entry.commandId,
        "manage.command",
        this.owner.connectionId,
      );
      // 结算前复核 Map 中当前条目仍为原 entry，防止迟到恢复误删后续新操作 B 的锁。
      if (compactLocks.get(this.submissions.key) !== entry) return "unknown";
      if (res.status === "accepted" || res.status === "rejected") {
        compactLocks.delete(this.submissions.key);
        notifyKey(
          this.submissions.key,
          res.status === "accepted"
            ? { kind: "accepted", method: "compact", draftRevision: entry.draftRevision }
            : { kind: "changed" },
        );
        if (res.status === "accepted") await this.clear(entry.draftRevision);
        return res.status;
      }
      return "unknown";
    }
    if (this.host.readFrozenReceipt) {
      const r = (await this.host.readFrozenReceipt(
        this.owner.projectId,
        entry.commandId,
      )) as RemoteCommandResult;
      if (compactLocks.get(this.submissions.key) !== entry) return "unknown";
      if (
        isPlainObject(r) &&
        r.commandId === entry.commandId &&
        r.submissionUnknown === false &&
        (r.admissionState === "accepted" || r.admissionState === "rejected")
      ) {
        compactLocks.delete(this.submissions.key);
        notifyKey(
          this.submissions.key,
          r.admissionState === "accepted"
            ? { kind: "accepted", method: "compact", draftRevision: entry.draftRevision }
            : { kind: "changed" },
        );
        if (r.admissionState === "accepted") await this.clear(entry.draftRevision);
        return r.admissionState;
      }
    }
    return "unknown";
  }
  async side(text: string, draftRevision?: number) {
    this.requireLive();
    if (!text.trim()) throw Error("Empty message");
    if (sideLocks.has(this.submissions.key)) throw Error("Side request pending");
    const requestId = crypto.randomUUID();
    const { projectId, serviceGeneration, threadId } = this.owner;
    const entry: SidePending = {
      requestId,
      sourceThreadId: threadId,
      text,
      draftRevision,
      sending: true,
    };
    sideLocks.set(this.submissions.key, entry);
    notifyKey(this.submissions.key);
    try {
      const result = await this.host.sideCommand!<{ requestId: string; threadId: string }>({
        projectId,
        serviceGeneration,
        sourceId: this.alias?.sourceId,
        request: {
          operation: "start",
          sourceThreadId: threadId,
          projectId: this.target.projectId,
          requestId,
          workspaceAccess: "none",
          text,
        },
      });
      if (!result.threadId || result.requestId !== requestId) throw Error("Unknown side result");
      if (sideLocks.get(this.submissions.key) === entry) {
        sideLocks.delete(this.submissions.key);
        notifyKey(this.submissions.key, {
          kind: "accepted",
          method: "side",
          draftRevision,
        });
      }
      await this.clear(draftRevision);
      return result;
    } catch (error) {
      if (
        sideLocks.get(this.submissions.key) === entry &&
        isConfirmedDefiniteRejection(error, requestId)
      ) {
        sideLocks.delete(this.submissions.key);
      }
      throw error;
    } finally {
      entry.sending = false;
      notifyKey(this.submissions.key);
    }
  }
  /** 复用 sideController 的原操作恢复路径（areal/side/start），严格核对原 requestId、当前锁条目与明确终态（threadId 或 failed/accepted=false）。 */
  async recoverSide(): Promise<{ confirmed: boolean; threadId?: string; requestId?: string }> {
    this.requireLive();
    const entry = sideLocks.get(this.submissions.key);
    if (!entry || entry.sending) return { confirmed: false };
    const { projectId, serviceGeneration } = this.owner;
    const res = await this.host.sideCommand!<Record<string, unknown>>({
      projectId,
      serviceGeneration,
      sourceId: this.alias?.sourceId,
      request: {
        operation: "recover",
        projectId: this.target.projectId,
        requestId: entry.requestId,
        sourceThreadId: entry.sourceThreadId,
        method: "areal/side/start",
      },
    });
    // 结算前复核 Map 中当前条目仍为原 entry，防止旧恢复迟到误删新操作 B 的锁。
    if (sideLocks.get(this.submissions.key) !== entry) {
      return { confirmed: false };
    }
    if (
      !isPlainObject(res) ||
      ownProp(res, "confirmed") !== true ||
      ownProp(res, "requestId") !== entry.requestId
    ) {
      return { confirmed: false, requestId: entry.requestId };
    }
    const recoveredThreadId = ownProp(res, "threadId");
    if (typeof recoveredThreadId === "string" && recoveredThreadId.length > 0) {
      sideLocks.delete(this.submissions.key);
      notifyKey(this.submissions.key, {
        kind: "accepted",
        method: "side",
        draftRevision: entry.draftRevision,
      });
      await this.clear(entry.draftRevision);
      return { confirmed: true, threadId: recoveredThreadId, requestId: entry.requestId };
    }
    if (ownProp(res, "status") === "failed" || ownProp(res, "accepted") === false) {
      sideLocks.delete(this.submissions.key);
      notifyKey(this.submissions.key);
      return { confirmed: true, requestId: entry.requestId };
    }
    // 仅有 confirmed=true 但缺少明确 threadId 或失败终态时绝不解锁。
    return { confirmed: false, requestId: entry.requestId };
  }
  async edit(queue: Queue, edit: Edit, idleQueueSteer = false): Promise<RemoteCommandResult> {
    if (edit.kind === "sendNow" && !idleQueueSteer) {
      const ids = queue.items.filter(item => item.status === "pending").map(item => item.id);
      let revision = queue.revision;
      if (ids[0] !== edit.id) {
        const result = await this.edit(queue, {
          kind: "reorder", ids: [edit.id, ...ids.filter(id => id !== edit.id)],
        });
        // 只有原重排命令确认受理才会走到这里。Host 已校验修订号递增 1，可能不附带 receipt。
        const receipt = result.receipt;
        const next = (receipt && "revision" in receipt ? receipt.revision : undefined) ??
          (receipt && "queueRevision" in receipt ? receipt.queueRevision : undefined) ?? (revision + 1);
        if (typeof next !== "number" || !Number.isSafeInteger(next) || next <= revision)
          throw Error("Queue revision unconfirmed");
        revision = next;
      }
      return this.control({ threadId: this.owner.threadId, operation: "queueResume", expectedRevision: revision, values: {} });
    }
    return this.control(queueControl(this.owner.threadId, queue, edit));
  }
  send(revision: number, message: Message | { review: ReviewBatch }, busy?: { turnId: string; mode: "queue" | "steer" }, outboxId?: string) {
    this.requireLive();
    // 单独发送审查评论不拥有输入框草稿，确认后也不能清空它。
    const { review } = message;
    const { text, attachments, conversationQuotes, draftRevision: capturedRevision } =
      "text" in message ? message : { text: "" };
    // 本地队列在入队时已经消费编辑器，迟到的回执没有清稿权限。
    const draftRevision = outboxId ? undefined : capturedRevision;
    const context = review?.comments.length ? { contextParts: reviewContextParts(review.comments) } : {};
    const { threadId } = this.owner;
    if (
      (!text.trim() && !attachments?.length && !review?.comments.length) ||
      missingAttachments(attachments ?? []).length ||
      (busy && (!busy.turnId || !["queue", "steer"].includes(busy.mode))) ||
      revision < 0 ||
      !Number.isSafeInteger(revision) ||
      ("text" in message && !Number.isSafeInteger(capturedRevision))
    )
      throw Error("Invalid message");
    if (busy?.mode === "steer")
      return this.control(
        {
          threadId,
          operation: "steer",
          expectedRevision: revision,
          // steer 的 text 可省略，但协议禁止传空白字符串。
          values: {
            ...(text.trim() ? { text } : {}),
            attachments,
            conversationQuotes,
            ...context,
            expectedTurnId: busy.turnId,
          },
        },
        draftRevision,
        review,
        outboxId,
      );
    const params: RemoteSessionSendParams = {
      threadId,
      text,
      attachments,
      conversationQuotes,
      ...context,
      expectedConfigRevision: revision,
      ...(busy && { enqueue: true, expectedTurnId: busy.turnId }),
    };
    return this.submissions
      .dispatch({ method: "session.send", threadId, draftRevision, revision, review, outboxId }, (id) =>
        this.host.composerSend!(this.owner, id, params),
      )
      .then(async (r) => {
        await this.clear(draftRevision);
        return r;
      });
  }
}
type Pref = { permission: Permission; sendShortcut: "enter" | "modifier" };
const choices = {
  permission: ["ask", "autoReview", "fullAccess"],
  sendShortcut: ["enter", "modifier"],
};
type PreferenceStorage = {
  getItem(key: string): Promise<string | null | undefined>;
  setItem(key: string, value: string): Promise<unknown>;
};
const shortcutListeners = new WeakMap<PreferenceStorage, Set<() => void>>();
export class Preferences {
  constructor(private storage: PreferenceStorage = Storage) {}
  watchSendShortcut(apply: (value: Pref["sendShortcut"]) => void, fail: (error: unknown) => void) {
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void this.load("sendShortcut").then(
        (value) => { if (current === revision) apply(value); },
        (error) => { if (current === revision) fail(error); },
      );
    };
    const listeners = shortcutListeners.get(this.storage) ?? new Set<() => void>();
    shortcutListeners.set(this.storage, listeners);
    listeners.add(refresh);
    // Storage 只通知其他窗口，同一窗口的写入由 save 主动通知。
    const off = this.storage === Storage ? Storage.on("change", ({ key }) => {
      if (key == null || key === "areal:nsh:composer:sendShortcut") refresh();
    }) : undefined;
    refresh();
    return () => {
      revision++;
      off?.();
      listeners.delete(refresh);
    };
  }
  async load<K extends keyof Pref>(key: K): Promise<Pref[K]> {
    if (!Object.hasOwn(choices, key)) throw Error("Invalid preference");
    const value = await this.storage.getItem("areal:nsh:composer:" + key);
    return (value && choices[key].includes(value) ? value : choices[key][0]) as Pref[K];
  }
  save<K extends keyof Pref>(key: K, value: Pref[K]) {
    if (!Object.hasOwn(choices, key) || !choices[key].includes(value))
      throw Error("Invalid preference");
    return this.storage.setItem("areal:nsh:composer:" + key, value).then(() => {
      if (key === "sendShortcut") shortcutListeners.get(this.storage)?.forEach((refresh) => refresh());
    });
  }
}
export class History {
  private index = 0;
  private scratch = "";
  constructor(private entries: readonly string[]) {}
  move(direction: "up" | "down", draft: string) {
    if (!this.index) this.scratch = draft;
    this.index = Math.min(
      this.entries.length,
      Math.max(0, this.index + (direction === "up" ? 1 : -1)),
    );
    return this.index ? this.entries[this.entries.length - this.index] : this.scratch;
  }
}

export function enterAction(
  event: {
    key: string;
    isComposing?: boolean;
    shiftKey?: boolean;
    metaKey?: boolean;
    ctrlKey?: boolean;
  },
  shortcut: Pref["sendShortcut"],
  busy?: "queue" | "steer",
) {
  if (event.key !== "Enter" || event.isComposing) return "ignore";
  const modified = event.metaKey || event.ctrlKey;
  if (event.shiftKey || (!modified && shortcut === "modifier")) return "newline";
  if (!busy) return "send";
  return modified && shortcut === "enter" ? (busy === "queue" ? "steer" : "queue") : busy;
}

export function promptHistory(
  turns: readonly {
    continuedFromTurnId?: string;
    goal?: { origin?: string };
    items?: readonly { type: string; content?: readonly { type: string; text?: string }[] }[];
  }[],
) {
  return turns.flatMap((turn) =>
    turn.continuedFromTurnId
      ? []
      : (turn.items ?? [])
          .filter((i) => i.type === "userMessage")
          .slice(turn.goal?.origin === "continuation" ? 1 : 0)
          .map((i) =>
            (i.content ?? [])
              .filter((p) => p.type === "text")
              .map((p) => p.text)
              .join("\n"),
          ),
  );
}
