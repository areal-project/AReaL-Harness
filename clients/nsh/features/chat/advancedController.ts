import { inheritedRead } from "../../../client-ts/src/history-projection/inherited.ts";
import { createScopedOperationLedger } from "../../shared/scopedOperationLedger";
import { createScopedReadGuard } from "../../shared/scopedAsync";
import {
  advancedRpc,
  feedbackMatches,
  type ChatOwner,
  type ChatWrite,
  type FeedbackTarget,
  type Rating,
  type Result,
} from "./advancedRpc";
import {
  appendReference,
  composerQuotes,
  type Reference,
  inheritedTurns,
  turnIndex,
  visibleTurn,
  jumpToTurn,
  selectionQuote,
  turnUsage,
  sessionUsage,
  promptText,
  modelTrajectory,
  type ChatTurn,
  type TranscriptAnchor,
  type Selection,
} from "./advancedProjection";
import type { ShellHostAdapter, TimelineItem, Configuration, Desktop } from "./types";
import type {
  WorkbenchFeedbackDraft,
  WorkbenchFeedbackStatus,
  WorkbenchTrajectoryRecord,
} from "../../../client-ts/generated/host-protocol";

export type AdvancedTranscript = {
  turns: readonly ChatTurn[];
  rows: readonly TranscriptAnchor[];
  configuration: Configuration;
  queue?: Desktop["queue"];
  writable: boolean;
  archived?: boolean;
  parentThreadId?: string;
  goalOwner?: boolean;
  activeGoal?: boolean;
  source?: string;
  conversationKind?: string;
  busy?: boolean;
  pending?: boolean;
  unresolvedTurnIds?: readonly string[];
};

function prompt(t: AdvancedTranscript) {
  if (
    !t.writable ||
    t.archived ||
    t.parentThreadId ||
    t.goalOwner ||
    t.activeGoal ||
    t.source === "nativeTaskAgent" ||
    t.conversationKind === "side" ||
    t.configuration.options?.appendInstructions?.startsWith("AREAL_TASK_DRAFT_V1\n") ||
    t.configuration.readOnly ||
    t.configuration.profile?.readOnly ||
    t.configuration.options?.readOnly ||
    !Number.isSafeInteger(t.configuration.revision) ||
    t.configuration.revision < 0
  )
    return;
  const own = t.turns.filter((turn) => !turn.inheritedFrom);
  const item = own
    .filter(
      (turn) =>
        !turn.continuedFromTurnId && turn.goal?.origin !== "continuation" && !turn.scheduled,
    )
    .flatMap((turn) => turn.items)
    .findLast((i) => i.type === "userMessage");
  const latest = own.at(-1);
  if (!item || !latest || item.detailsOmitted || item.historyOmitted) return;
  const disabled = !!(
    t.busy ||
    t.pending ||
    own.some((turn) => turn.status === "inProgress") ||
    t.queue?.items.some((q) => q.status === "pending" || q.status === "running")
  );
  return {
    item,
    disabled,
    expectedTurnId: latest.id,
    expectedConfigRevision: t.configuration.revision,
  };
}
function retainedParts(item: TimelineItem) {
  const attachments = [],
    mcpContent = [];
  for (const part of item.content ?? []) {
    if (typeof part === "string") continue;
    if (part.type === "text") {
      if ("mcpContent" in part && part.mcpContent) mcpContent.push(part.mcpContent);
    } else {
      if (!part.url) return;
      attachments.push({
        type: part.type,
        url: part.url,
        name: part.name,
        mimeType: "mime_type" in part ? part.mime_type : part.mimeType,
      });
    }
  }
  return { attachments, mcpContent };
}
type Draft = {
  itemId: string;
  text: string;
  expectedTurnId: string;
  expectedConfigRevision: number;
};
type Feedback = FeedbackTarget & { rating: Rating; reason: string; draft?: WorkbenchFeedbackDraft };
type ReadKind = "usage" | "trajectory" | "feedback" | "availability";
type LocalState = {
  edit?: Draft;
  editedTurnId?: string;
  handoff?: { projectId: string; sourceThreadId: string; threadId: string; requestId: string };
  handoffAttempted?: boolean;
  forkError?: string;
  feedback: Map<string, Feedback>;
  availability?: WorkbenchFeedbackStatus;
  session?: ReturnType<typeof sessionUsage>;
  revision?: number;
  records?: { turnId: string; data: WorkbenchTrajectoryRecord[] };
  references: Reference[];
  active?: string;
};
const ledger = createScopedOperationLedger<ChatWrite>();
const sessions = new Map<string, LocalState>();
// 原订阅会在切换后失效。旧视图与新视图短暂重叠时，只有最新挂载可以提交或发布。
const mounts = new Map<string, object>();
const feedbackKey = ({ turnId, itemId }: FeedbackTarget) => JSON.stringify([turnId, itemId]);
const lanes = ["editMessage", "fork", "feedback"] as const;
type Lane = (typeof lanes)[number];
function lane(write: ChatWrite): Lane {
  return write.kind === "prepare" || write.kind === "submit" ? "feedback" : write.kind;
}
function key(owner: ChatOwner) {
  const { hostId, principal, alias, identity: i } = owner;
  return JSON.stringify([
    hostId,
    principal,
    i.gatewayGeneration,
    i.serviceGeneration,
    alias.sourceId,
    alias.projectId,
    i.projectId,
    i.threadId,
  ]);
}

// 一个会话共用同一快照，重挂载沿用业务代际。连接与订阅只用于判定当前实例能否发起操作。
export function createAdvancedChat(
  host: ShellHostAdapter,
  owner: ChatOwner,
  initial: AdvancedTranscript,
) {
  const rpc = advancedRpc(host, owner);
  const session = key(owner);
  const scope = (kind: Lane) => ({
    hostId: owner.hostId,
    generation: owner.identity.gatewayGeneration,
    scopeKey: session + kind,
  });
  const operation = (kind: Lane) => ledger.get(scope(kind));
  const busy = (kind: Lane) => {
    const op = operation(kind);
    return !!op && op.state !== "settled";
  };
  const state: LocalState = sessions.get(session) ?? { feedback: new Map(), references: [] };
  sessions.set(session, state);
  // Selection belongs to the mounted TextView. Only attached references survive a remount.
  let quote: ReturnType<typeof selectionQuote>;
  let trajectoryTurns = new Set<string>();
  const mount = {};
  mounts.set(session, mount);
  const listeners = new Set<() => void>();
  const guards = {
    usage: createScopedReadGuard(),
    trajectory: createScopedReadGuard(),
    feedback: createScopedReadGuard(),
    availability: createScopedReadGuard(),
  };
  const reads: Partial<Record<ReadKind, "loading" | "failed">> = {};
  let transcript = initial,
    disposed = false;
  const active = () => !disposed && mounts.get(session) === mount;
  const live = () => active() && rpc.live();
  const notify = () => {
    for (const f of [...listeners]) f();
  };
  let last = lanes.map(operation);
  const unsubscribe = ledger.subscribe(() => {
    if (!active()) return;
    const current = lanes.map(operation);
    if (current.some((entry, index) => entry !== last[index])) {
      last = current;
      notify();
    }
  });
  function invalidate(kind: ReadKind) {
    guards[kind].invalidate();
    delete reads[kind];
  }
  async function read<T>(
    kind: ReadKind,
    load: (current: () => boolean) => Promise<T>,
    apply: (v: T) => void,
  ) {
    if (!live()) return false;
    const guard = guards[kind],
      token = guard.begin();
    reads[kind] = "loading";
    notify();
    try {
      const value = await load(() => guard.isCurrent(token) && live());
      if (!guard.isCurrent(token) || !live()) return false;
      apply(value);
      delete reads[kind];
      return true;
    } catch {
      if (guard.isCurrent(token) && live()) reads[kind] = "failed";
      return false;
    } finally {
      if (guard.isCurrent(token) && live()) notify();
    }
  }
  const history = inheritedRead<ChatTurn[]>();
  let requestedSeed = "";
  let openingFork = false;
  async function readInherited(snapshotId: string, retry = false) {
    if (!active() || transcript.conversationKind !== "fork") return false;
    requestedSeed = snapshotId;
    const token = history.begin(snapshotId, live(), retry);
    if (!token) return false;
    notify();
    let turns: ChatTurn[] | undefined;
    try {
      const entries = await rpc.inherited(snapshotId, () => history.current(token) && live());
      turns = inheritedTurns(entries);
    } catch {
      // 当前订阅读失败才显示重试；失去订阅时等待下一次可读更新。
    }
    const readable = live();
    if (!history.settle(token, readable, turns)) return false;
    if (active()) notify();
    return readable && !!turns;
  }
  function accept(write: ChatWrite, result: Extract<Result, { status: "confirmed" }>, id: string) {
    if (write.kind === "editMessage") {
      delete state.edit;
      state.editedTurnId = result.turnId;
      delete state.session;
      invalidate("usage");
    } else if (write.kind === "fork") {
      delete state.forkError;
      state.handoffAttempted = false;
      state.handoff = {
        projectId: owner.identity.projectId,
        sourceThreadId: owner.identity.threadId,
        threadId: result.threadId,
        requestId: id,
      };
    } else if (result.feedback) {
      invalidate("feedback");
      state.feedback.set(feedbackKey(write), {
        turnId: write.turnId,
        itemId: write.itemId,
        rating: result.feedback.rating,
        reason: result.feedback.reason,
        draft: result.feedback,
      });
    }
  }
  async function check(kind: Lane) {
    if (!live()) return false;
    return ledger.checkReceipt(scope(kind), async (id, record) => {
      try {
        const result = await rpc.receipt(record.meta, id);
        if (!live() || operation(kind) !== record) return "unknown";
        if (result.status === "confirmed") accept(record.meta, result, id);
        if (result.status === "rejected" && kind === "fork") {
          state.forkError = result.message || result.code || "Fork request was rejected.";
        }
        return result.status;
      } catch {
        return "unknown";
      }
    });
  }
  async function send(write: ChatWrite) {
    const kind = lane(write);
    if (!live() || busy(kind)) return false;
    if (write.kind === "fork") delete state.forkError;
    const id = crypto.randomUUID();
    const op = ledger.begin(scope(kind), {
      operationId: id,
      requestId: id,
      kind: write.kind,
      meta: write,
    });
    if (!op) return false;
    let result: Result;
    try {
      result = await rpc.send(write, id);
    } catch (error) {
      const e = error as {
        notDispatched?: boolean;
        method?: string;
        submissionUnknown?: boolean;
        commandId?: string;
        code?: string;
        reason?: string;
        message?: string;
      };
      const rejected =
        e &&
        ((Object.hasOwn(e, "notDispatched") && e.notDispatched === true) ||
          (["method", "submissionUnknown", "commandId"].every((k) => Object.hasOwn(e, k)) &&
            e.method === (kind === "feedback" ? "feedback.command" : "desktop.command") &&
            e.submissionUnknown === false &&
            e.commandId === id));
      const message =
        (typeof e?.message === "string" && e.message.trim()) ||
        (typeof e?.reason === "string" && e.reason.trim()) ||
        undefined;
      const code = typeof e?.code === "string" && e.code.trim() ? e.code.trim() : undefined;
      result = rejected
        ? {
            status: "rejected",
            ...(message ? { message } : {}),
            ...(code ? { code } : {}),
          }
        : { status: "unknown" };
    }
    if (!live() || result.status === "unknown") {
      ledger.markUnknown(op);
      // editMessage 直接返回 turn，不回显 requestId。只用原日志核对一次，证据不足留锁。
      if (write.kind === "editMessage" && live()) return (await check(kind)) && !operation(kind);
      return false;
    }
    if (result.status === "rejected") {
      if (write.kind === "fork" && operation(kind) === op) {
        state.forkError = result.message || result.code || "Fork request was rejected.";
      }
      ledger.reject(op);
      return false;
    }
    accept(write, result, id);
    return ledger.release(op);
  }
  function canFork(turn: ChatTurn) {
    return (
      transcript.writable &&
      !transcript.archived &&
      !transcript.parentThreadId &&
      !turn.inheritedFrom &&
      (!transcript.conversationKind || transcript.conversationKind === "fork") &&
      turn.status === "completed" &&
      !transcript.unresolvedTurnIds?.includes(turn.id) &&
      !busy("fork") &&
      !state.handoff
    );
  }
  function canRate(target: FeedbackTarget) {
    return (
      transcript.writable &&
      !transcript.archived &&
      transcript.conversationKind !== "side" &&
      transcript.turns.some(
        (t) =>
          !t.inheritedFrom &&
          t.id === target.turnId &&
          t.status === "completed" &&
          t.items.some((i) => i.id === target.itemId && i.type === "agentMessage"),
      )
    );
  }
  const rail = () => turnIndex(transcript.turns, transcript.rows);
  function snapshot() {
    const candidate = prompt(transcript);
    const inherited = history.result();
    const historyStatus = history.status();
    const edit = state.edit;
    return {
      editableItemId: candidate?.item.id,
      editDisabled:
        !live() ||
        !candidate ||
        candidate.disabled ||
        busy("editMessage") ||
        (!!edit &&
          (edit.expectedTurnId !== candidate.expectedTurnId ||
            edit.itemId !== candidate.item.id ||
            edit.expectedConfigRevision !== candidate.expectedConfigRevision)),
      edit: edit && { ...edit },
      optimisticText: busy("editMessage") ? edit?.text : undefined,
      editedTurnId: state.editedTurnId,
      operations: lanes.flatMap((k) => {
        const op = operation(k);
        return op ? [{ lane: k, state: op.state, requestId: op.requestId, kind: op.kind }] : [];
      }),
      forkable: live() ? transcript.turns.filter(canFork).map((t) => t.id) : [],
      forkError: state.forkError,
      handoff: state.handoff,
      ...(state.handoffAttempted && !openingFork && state.handoff && { reopen: state.handoff }),
      feedback: [...state.feedback.values()],
      availability: state.availability,
      reads: { ...reads, ...(historyStatus && { history: historyStatus }) },
      session: state.revision === transcript.configuration.revision ? state.session : undefined,
      usage: transcript.turns.map((t) => ({ turnId: t.id, usage: turnUsage(t) })),
      references: state.references,
      history: inherited && { snapshotId: inherited.snapshotId, turns: inherited.value },
      trajectory: state.records,
      trajectoryTurns,
      rail: rail(),
      active: state.active,
      quote,
    };
  }
  return {
    snapshot,
    check,
    subscribe(f: () => void) {
      listeners.add(f);
      return () => {
        listeners.delete(f);
      };
    },
    update(next: AdvancedTranscript, seed = requestedSeed) {
      if (!active()) return;
      if (
        next.configuration.revision !== transcript.configuration.revision ||
        next.turns.at(-1)?.id !== transcript.turns.at(-1)?.id
      ) {
        invalidate("usage");
        delete state.session;
      }
      transcript = next;
      requestedSeed = next.conversationKind === "fork" ? seed : "";
      if (requestedSeed) void readInherited(requestedSeed);
      else history.reset();
      notify();
    },
    beginEdit() {
      const candidate = prompt(transcript);
      if (!live() || !candidate || candidate.disabled || busy("editMessage") || state.edit)
        return false;
      const { item, expectedTurnId, expectedConfigRevision } = candidate;
      state.edit = {
        itemId: item.id,
        text: promptText(item),
        expectedTurnId,
        expectedConfigRevision,
      };
      notify();
      return true;
    },
    changeEdit(text: string) {
      if (live() && state.edit && !busy("editMessage")) {
        state.edit = { ...state.edit, text };
        notify();
      }
    },
    cancelEdit() {
      if (active() && !busy("editMessage")) {
        delete state.edit;
        notify();
      }
    },
    async submitEdit() {
      const edit = state.edit,
        candidate = prompt(transcript);
      if (
        !edit ||
        !candidate ||
        candidate.disabled ||
        edit.itemId !== candidate.item.id ||
        edit.expectedTurnId !== candidate.expectedTurnId ||
        edit.expectedConfigRevision !== candidate.expectedConfigRevision
      )
        return false;
      const parts = retainedParts(candidate.item);
      if (!parts) return false;
      const hasRetained = parts.attachments.length > 0 || parts.mcpContent.length > 0;
      if (!edit.text.trim() && !hasRetained) return false;
      return send({ kind: "editMessage", ...edit, ...parts });
    },
    async fork(turnId: string, boundary: "after" | "before" = "after") {
      const turn = transcript.turns.find((t) => t.id === turnId);
      return !!turn && canFork(turn) && send({ kind: "fork", anchor: { turnId, boundary } });
    },
    dismissForkError() {
      if (!active() || !state.forkError) return;
      delete state.forkError;
      notify();
    },
    async openFork(open: (target: NonNullable<LocalState["handoff"]>) => Promise<boolean>, retry = false) {
      const target = state.handoff;
      if (!target || !live() || openingFork || (state.handoffAttempted && !retry)) return;
      state.handoffAttempted = true;
      openingFork = true;
      notify();
      try {
        if (await open(target) && state.handoff === target) delete state.handoff;
      } catch {
        // 分叉已确认。打开失败保留原目标，只允许重试导航。
      } finally {
        openingFork = false;
        if (active()) notify();
      }
    },
    takeHandoff() {
      if (!live()) return;
      const value = state.handoff;
      delete state.handoff;
      notify();
      return value;
    },
    readInherited: (snapshotId: string) => readInherited(snapshotId, true),
    readUsage() {
      const revision = transcript.configuration.revision;
      return read("usage", rpc.usage, (r) => {
        if (
          r.threadId !== owner.identity.threadId ||
          r.contextUsage.basis.configurationRevision !== revision ||
          r.sessionUsage.scope !== "ownTurns"
        )
          throw Error("Usage changed");
        state.session = sessionUsage(r.sessionUsage);
        state.revision = revision;
      });
    },
    inspect(turnId: string) {
      const turn = transcript.turns.find((t) => t.id === turnId);
      return turn && modelTrajectory(turn);
    },
    readTrajectory(turnId?: string) {
      if (turnId && !transcript.turns.some((t) => t.id === turnId)) return Promise.resolve(false);
      return read("trajectory", rpc.trajectory, (r) => {
        trajectoryTurns = new Set(r.records.flatMap(record => record.turn_id ? [record.turn_id] : []));
        if (turnId) state.records = { turnId, data: r.records.filter((record) => record.turn_id === turnId) };
      });
    },
    readAvailability() {
      return read("availability", rpc.feedbackStatus, (v) => {
        state.availability = v;
      });
    },
    readFeedback(target: FeedbackTarget, id: string) {
      if (!canRate(target) || busy("feedback")) return Promise.resolve(false);
      return read(
        "feedback",
        () => rpc.feedback(id),
        (draft) => {
          if (!feedbackMatches(draft, owner, target, id)) throw Error("Feedback changed");
          state.feedback.set(feedbackKey(target), {
            ...target,
            draft,
            rating: draft.rating,
            reason: draft.reason,
          });
        },
      );
    },
    async rate(target: FeedbackTarget, rating: Rating) {
      const availability = state.availability;
      if (
        !live() ||
        busy("feedback") ||
        !canRate(target) ||
        !availability?.enabled ||
        !availability.connected ||
        !availability.opted_in
      )
        return false;
      const k = feedbackKey(target),
        current = state.feedback.get(k);
      if (current?.draft?.state === "submitted" || current?.draft?.submissionUnknown) return false;
      invalidate("feedback");
      if (current?.draft && !current.draft.closed) {
        state.feedback.set(k, { ...current, rating });
        notify();
        return true;
      }
      return send({ kind: "prepare", itemId: target.itemId, turnId: target.turnId, rating });
    },
    reason(target: FeedbackTarget, reason: string) {
      const k = feedbackKey(target),
        current = state.feedback.get(k);
      if (
        !live() ||
        busy("feedback") ||
        !current?.draft ||
        current.draft.state !== "draft" ||
        current.draft.submissionUnknown ||
        current.draft.closed
      )
        return;
      invalidate("feedback");
      state.feedback.set(k, { ...current, reason });
      notify();
    },
    async submitFeedback(target: FeedbackTarget) {
      const current = state.feedback.get(feedbackKey(target));
      if (
        !canRate(target) ||
        !current?.draft ||
        current.draft.closed ||
        current.draft.state !== "draft" ||
        current.draft.submissionUnknown ||
        new TextEncoder().encode(current.reason).length > 32768
      )
        return false;
      invalidate("feedback");
      return send({
        kind: "submit",
        turnId: target.turnId,
        itemId: target.itemId,
        id: current.draft.id,
        rating: current.rating,
        reason: current.reason,
      });
    },
    visible(row: number, atEnd = false) {
      if (active()) {
        const next = visibleTurn(rail(), row, atEnd);
        if (next === state.active) return;
        state.active = next;
        notify();
      }
    },
    jump(id: string) {
      return jumpToTurn(rail(), id);
    },
    select(selection: Selection, destination: "composer" | "side") {
      // 引用只修改本地草稿。冷历史也允许选取，实际发送时再激活并校验订阅。
      if (!active() || (destination === "side" && !live())) return;
      quote =
        selection.sourceSessionId === owner.identity.threadId
          ? selectionQuote(selection, destination)
          : undefined;
      notify();
    },
    clearQuote() {
      if (!active() || !quote) return;
      quote = undefined;
      notify();
    },
    addReference() {
      if (!active() || quote?.destination !== "composer") return;
      const result = appendReference(state.references, {
        ...quote.part,
        id: crypto.randomUUID(),
      });
      if (typeof result === "string") return result;
      state.references = result;
      quote = undefined;
      notify();
      return "added";
    },
    captureReferences() {
      return composerQuotes(state.references);
    },
    consumeReferences(ids: readonly string[]) {
      if (!active()) return;
      state.references = state.references.filter((r) => !ids.includes(r.id));
      notify();
    },
    takeQuote() {
      if (!live()) return;
      const value = quote;
      quote = undefined;
      notify();
      return value;
    },
    dispose() {
      if (active()) mounts.delete(session);
      disposed = true;
      history.reset();
      unsubscribe();
      listeners.clear();
      Object.values(guards).forEach((g) => g.invalidate());
    },
  };
}
export type AdvancedSnapshot = ReturnType<ReturnType<typeof createAdvancedChat>["snapshot"]>;
