import type {
  WorkbenchFeedbackCommandParams,
  WorkbenchFeedbackDraft,
  WorkbenchFeedbackStatus,
  WorkbenchTrajectoryStatus,
} from "../../../client-ts/generated/host-protocol";
import type { ContextUsageResponse } from "../../../gui/packages/runtime-client/core";
import type {
  ShellHostAdapter,
  OpenSessionResult,
  HistoryEntry,
  HistoryFragmentPage,
  HistoryPage,
} from "./types";

export type ChatOwner = {
  identity: OpenSessionResult["identity"];
  hostId: string;
  principal: string;
  alias: { sourceId?: string; projectId: string };
};
export type Rating = "up" | "down";
export type FeedbackTarget = { turnId: string; itemId: string };
export type ChatWrite =
  | {
      kind: "editMessage";
      expectedTurnId: string;
      itemId: string;
      expectedConfigRevision: number;
      text: string;
      attachments: unknown[];
      mcpContent: unknown[];
    }
  | { kind: "fork"; anchor: { turnId: string; boundary: "after" | "before" } }
  | ({ kind: "prepare"; rating: Rating } & FeedbackTarget)
  | ({ kind: "submit"; id: string; rating: Rating; reason: string } & FeedbackTarget);
export type Result =
  | { status: "unknown" }
  | { status: "rejected"; message?: string; code?: string }
  | { status: "confirmed"; threadId: string; turnId?: string; feedback?: WorkbenchFeedbackDraft };
const unknown: Result = { status: "unknown" };
type Fields = Record<string, unknown>;
type Response = {
  commandId: string;
  method: string;
  submissionUnknown: boolean;
  admissionState: string;
  receipt?: Fields;
};
type Outcome = {
  operation?: { requestId: string; method: string; target?: { threadId: string } };
  threadId: string;
  sourceThreadId?: string;
  turnId?: string;
  method: string;
  status: string;
  accepted: boolean;
  message?: string;
  error?: string;
  code?: string;
};

// 普通工作台入口直接转发这些 Host 方法，现有 Shell 类型尚未列入反馈、轨迹和无 context 回执。
type Workbench = {
  workbenchRead<T>(
    method: "desktop.command" | "trajectory.read" | "feedback.read" | "command.read",
    params: Fields,
  ): Promise<T>;
  workbenchWrite(
    method: "desktop.command" | "feedback.command",
    params: Fields,
    options: { commandId: string; expectedConnectionId: string },
  ): Promise<Response>;
};
export function feedbackMatches(
  value: Partial<WorkbenchFeedbackDraft>,
  owner: ChatOwner,
  target: FeedbackTarget,
  id?: string,
) {
  return (
    !!value.id &&
    (!id || value.id === id) &&
    value.projectId === owner.alias.projectId &&
    value.threadId === owner.identity.threadId &&
    value.turnId === target.turnId &&
    value.itemId === target.itemId
  );
}
function interpret(response: Response, owner: ChatOwner, write: ChatWrite, id: string): Result {
  const desktop = write.kind === "fork" || write.kind === "editMessage";
  if (
    !response ||
    !["commandId", "method", "submissionUnknown", "admissionState"].every((k) =>
      Object.hasOwn(response, k),
    ) ||
    response.commandId !== id ||
    response.method !== (desktop ? "desktop.command" : "feedback.command") ||
    response.submissionUnknown !== false
  )
    return unknown;
  if (response.admissionState === "rejected") {
    const body = response.receipt;
    const message =
      (typeof body?.message === "string" && body.message.trim()) ||
      (typeof body?.reason === "string" && body.reason.trim()) ||
      undefined;
    const code = typeof body?.code === "string" && body.code.trim() ? body.code.trim() : undefined;
    return {
      status: "rejected",
      ...(message ? { message } : {}),
      ...(code ? { code } : {}),
    };
  }
  const body = response.receipt;
  if (
    response.admissionState !== "accepted" ||
    !body ||
    body.submissionUnknown === true ||
    body.accepted === false
  )
    return unknown;
  if (write.kind === "fork" || write.kind === "editMessage") {
    if (body.requestId !== id) return unknown;
    if (
      write.kind === "fork" &&
      typeof body.threadId === "string" &&
      body.threadId &&
      body.threadId !== owner.identity.threadId
    )
      return { status: "confirmed", threadId: body.threadId };
    if (
      write.kind === "editMessage" &&
      body.threadId === owner.identity.threadId &&
      typeof body.turnId === "string" &&
      body.turnId
    )
      return { status: "confirmed", threadId: owner.identity.threadId, turnId: body.turnId };
    return unknown;
  }
  const draft = body as WorkbenchFeedbackDraft;
  if (
    !feedbackMatches(draft, owner, write, write.kind === "submit" ? write.id : undefined) ||
    draft.submissionUnknown !== false ||
    draft.rating !== write.rating ||
    draft.closed
  )
    return unknown;
  if (
    write.kind === "submit"
      ? draft.state !== "submitted" ||
        draft.receipt?.feedback_id !== write.id ||
        draft.receipt.rating !== write.rating
      : draft.state !== "draft"
  )
    return unknown;
  return { status: "confirmed", threadId: owner.identity.threadId, feedback: draft };
}

export function advancedRpc(host: ShellHostAdapter, owner: ChatOwner) {
  const client = host as Workbench;
  const {
    alias: { sourceId, projectId },
    identity: { threadId, connectionId },
  } = owner;
  const live = () =>
    host.composerLive?.(owner.identity) === true &&
    host.authority?.()?.hostId === owner.hostId &&
    host.authority?.()?.principal === owner.principal;
  function requireLive() {
    if (!live()) throw Object.assign(Error("Session changed"), { notDispatched: true });
  }
  function read<T>(method: Parameters<Workbench["workbenchRead"]>[0], params: Fields) {
    requireLive();
    return client.workbenchRead<T>(method, params);
  }
  return {
    live,
    async inherited(snapshotId: string, current: () => boolean) {
      const entries: HistoryEntry[] = [];
      const cursors = new Set<string>();
      const i = owner.identity;
      let cursor: string | undefined;
      let partial: { key: string; bytes: number; total: number; chunks: string[] } | undefined;
      for (;;) {
        requireLive();
        if (!current()) throw Error("History superseded");
        const r = await host.request!<
          typeof i & { view: string; page: HistoryPage | HistoryFragmentPage }
        >("session.history", {
          projectId: i.projectId,
          serviceGeneration: i.serviceGeneration,
          threadId,
          subscriptionId: i.subscriptionId,
          view: "inherited",
          cursor,
          maxBytes: 65536,
        });
        if (
          r.view !== "conversation" ||
          r.threadId !== threadId ||
          r.projectId !== i.projectId ||
          r.connectionId !== connectionId ||
          r.serviceGeneration !== i.serviceGeneration ||
          r.subscriptionId !== i.subscriptionId ||
          r.gatewayGeneration !== i.gatewayGeneration ||
          !Number.isSafeInteger(r.sequence) ||
          r.sequence < i.sequence ||
          r.page.snapshotId !== snapshotId ||
          !Array.isArray(r.page.data)
        )
          throw Error("History changed");
        for (const row of r.page.data) {
          if (!("fragment" in row)) {
            if (partial) throw Error("Missing history fragment");
            entries.push(row);
            continue;
          }
          const key = JSON.stringify([row.sourceThreadId, row.sourceTurnId, row.sourceItemId]);
          const f = row.fragment;
          partial ??= { key, bytes: 0, total: f.totalBytes, chunks: [] };
          if (
            key !== partial.key ||
            partial.bytes !== f.offsetUtf8 ||
            partial.total !== f.totalBytes ||
            !f.text
          )
            throw Error("History discontinuity");
          partial.chunks.push(f.text);
          partial.bytes += new TextEncoder().encode(f.text).length;
          if (partial.bytes > partial.total) throw Error("History overflow");
          if (partial.bytes === partial.total) {
            const entry: HistoryEntry = JSON.parse(partial.chunks.join(""));
            if (
              entry.sourceItemId !== row.sourceItemId ||
              entry.sourceTurnId !== row.sourceTurnId ||
              entry.sourceThreadId !== row.sourceThreadId
            )
              throw Error("History mismatch");
            entries.push(entry);
            partial = undefined;
          }
        }
        if (r.page.complete === true) {
          if (partial) throw Error("Incomplete history");
          return entries;
        }
        cursor = r.page.nextCursor ?? undefined;
        if (!cursor || cursors.has(cursor)) throw Error("Invalid history cursor");
        cursors.add(cursor);
      }
    },
    usage: () =>
      read<ContextUsageResponse>("desktop.command", {
        sourceId,
        command: "manage",
        request: { projectId, threadId, operation: "context", offset: 0, limit: 1 },
      }),
    trajectory: () =>
      read<WorkbenchTrajectoryStatus>("trajectory.read", { sourceId, operation: "status" }),
    feedbackStatus: () =>
      read<WorkbenchFeedbackStatus>("feedback.read", { sourceId, operation: "status" }),
    feedback: (id: string) =>
      read<WorkbenchFeedbackDraft>("feedback.read", {
        sourceId,
        operation: "read",
        projectId,
        threadId,
        id,
      }),
    async send(write: ChatWrite, id: string): Promise<Result> {
      requireLive();
      const options = { commandId: id, expectedConnectionId: connectionId };
      if (write.kind === "editMessage" || write.kind === "fork") {
        const { kind, ...fields } = write;
        const request = {
          ...fields,
          projectId,
          requestId: id,
          ...(kind === "fork"
            ? { sourceThreadId: threadId, workspaceMode: "sharedCurrent" }
            : { threadId }),
        };
        const response = await client.workbenchWrite(
          "desktop.command",
          { sourceId, command: kind, request },
          options,
        );
        return interpret(response, owner, write, id);
      }
      const base = { sourceId, projectId, threadId, rating: write.rating };
      const params: WorkbenchFeedbackCommandParams =
        write.kind === "prepare"
          ? { ...base, operation: "prepare", turnId: write.turnId, itemId: write.itemId }
          : { ...base, operation: "submit", id: write.id, reason: write.reason };
      return interpret(
        await client.workbenchWrite("feedback.command", params, options),
        owner,
        write,
        id,
      );
    },
    async receipt(write: ChatWrite, id: string): Promise<Result> {
      if (write.kind !== "editMessage" && write.kind !== "fork")
        return interpret(await read<Response>("command.read", { commandId: id }), owner, write, id);
      const { outcomes } = await read<{ outcomes: Record<string, Outcome> }>("desktop.command", {
        sourceId,
        command: "reconcile",
        request: { projectId, requestId: id },
      });
      const o = outcomes && Object.hasOwn(outcomes, id) ? outcomes[id] : undefined;
      const method = write.kind === "fork" ? "areal/thread/fork" : "areal/turn/submit";
      if (
        !o ||
        o.method !== method ||
        o.operation?.method !== method ||
        o.operation.requestId !== id ||
        (write.kind === "fork" ? o.sourceThreadId !== threadId : o.threadId !== threadId)
      )
        return unknown;
      if (o.status === "failed" && o.accepted === false) {
        const message =
          (typeof o.message === "string" && o.message.trim()) ||
          (typeof o.error === "string" && o.error.trim()) ||
          undefined;
        const code = typeof o.code === "string" && o.code.trim() ? o.code.trim() : undefined;
        return {
          status: "rejected",
          ...(message ? { message } : {}),
          ...(code ? { code } : {}),
        };
      }
      if (
        o.status !== "completed" ||
        o.accepted !== true ||
        !o.threadId ||
        o.operation.target?.threadId !== o.threadId ||
        (write.kind === "fork" ? o.threadId === threadId : !o.turnId)
      )
        return unknown;
      return { status: "confirmed", threadId: o.threadId, turnId: o.turnId };
    },
  };
}
export type AdvancedRpc = ReturnType<typeof advancedRpc>;
