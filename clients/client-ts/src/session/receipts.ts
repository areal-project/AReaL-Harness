type Command = {
  commandId?: string;
  admissionState?: string;
  method?: string;
  projectId?: string;
  threadId?: string;
  submissionUnknown?: boolean;
  turnId?: string;
  queueItemId?: string;
  receipt?: { queueItemId?: string };
  target?: { projectId?: string; threadId?: string; operation?: string };
  error?: {
    commandId?: string;
    submissionUnknown?: boolean;
    code?: string;
    message?: string;
    reason?: string;
    coreError?: { data?: { outcome?: { kind?: string } } };
  };
};
export type Receipt =
  | { outcome: "accepted"; turnId?: string; queueItemId?: string }
  | { outcome: "rejected"; code: string; message: string; noMutation: boolean }
  | { outcome: "stillUnknown" };
const nonempty = (s: unknown): s is string => typeof s === "string" && !!s;

// observedState describes the current thread. Only admission of this command settles it.
export function sendReceipt(project: string, thread: string, id: string, value: unknown): Receipt {
  const r = value as Command,
    unknown = { outcome: "stillUnknown" } as const;
  if (
    !r ||
    r.commandId !== id ||
    r.method !== "session.send" ||
    r.submissionUnknown !== false ||
    (r.error?.commandId != null && r.error.commandId !== id) ||
    [r.projectId, r.target?.projectId].some((p) => p !== undefined && p !== project) ||
    (r.target?.threadId ?? r.threadId) !== thread ||
    (r.threadId != null && r.threadId !== thread)
  )
    return unknown;
  if (r.admissionState === "accepted") {
    const queueItemId = r.receipt?.queueItemId ?? r.queueItemId;
    if (r.turnId != null && typeof r.turnId !== "string") return unknown;
    if (nonempty(queueItemId))
      return r.turnId != null ? unknown : { outcome: "accepted", queueItemId };
    return r.turnId != null ? { outcome: "accepted", turnId: r.turnId } : { outcome: "accepted" };
  }
  const e = r.error;
  if (
    r.admissionState === "rejected" &&
    nonempty(e?.code) &&
    nonempty(e?.message) &&
    e.submissionUnknown !== true
  )
    return {
      outcome: "rejected",
      code: e.code,
      message: e.message,
      noMutation: e.coreError?.data?.outcome?.kind === "noMutation",
    };
  return unknown;
}

export function decideCommand(r: Command, phase: "settle" | "admit") {
  const { admissionState: state, commandId: requestId, error: e } = r;
  if (state === "accepted" || (phase === "settle" && state === "pending"))
    return { kind: "continue" };
  const base = { requestId, ...(typeof e?.reason === "string" && { reason: e.reason }) };
  return state === "rejected"
    ? {
        ...base,
        kind: "rejected",
        submissionUnknown: false,
        ...(nonempty(e?.code) && { code: e.code }),
        ...(nonempty(e?.message) && { message: e.message }),
      }
    : { ...base, kind: "unconfirmed", submissionUnknown: true };
}
export function commandOutcome(r: Command, requestId: string) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return { errorCode: "invalidResult" };
  if (r.commandId !== requestId) return { errorCode: "identityChanged" };
  const { admissionState, turnId } = r;
  if (!["accepted", "rejected", "notFound", "pending", "unknown"].includes(admissionState ?? ""))
    return { errorCode: "invalidState" };
  const threadId = r.threadId ?? r.target?.threadId;
  const method =
    r.method === "session.send"
      ? "turn/start"
      : r.method === "session.control" && r.target?.operation === "steer"
        ? "turn/steer"
        : undefined;
  return {
    outcome: {
      admissionState,
      ...(admissionState === "accepted" && { accepted: true, status: "completed" }),
      ...(admissionState === "rejected" && {
        accepted: false,
        status: "failed",
        ...(nonempty(r.error?.message) && { message: r.error.message }),
      }),
      ...(typeof turnId === "string" && { turnId }),
      ...(nonempty(threadId) && {
        threadId,
        ...(method && { operation: { method, requestId, target: { kind: "thread", threadId } } }),
      }),
    },
  };
}
export function selectReceipt(r: {
  hostId: string;
  requestId: string;
  gatewayOwner?: string;
  fallbackOwner: string;
  state: string;
  threads: string[];
  tasks?: boolean;
  desktop?: boolean;
  draft?: {
    requestId: string;
    submissionUnknown: boolean;
    receipt?: { threadId: string; turnId: string };
  };
  native?: { outcomes?: Record<string, { operation?: { requestId: string } }> };
}) {
  const { requestId: id, gatewayOwner, draft, threads } = r;
  if (!id || !Array.isArray(threads)) throw Error("Invalid receipt selection");
  let source = "none";
  if (r.state === "notFound") {
    if (
      r.tasks &&
      draft?.requestId === id &&
      draft.submissionUnknown === false &&
      typeof draft.receipt?.turnId === "string" &&
      threads.includes(draft.receipt.threadId)
    )
      source = "draft";
    else if (
      gatewayOwner == null &&
      r.desktop &&
      r.native?.outcomes?.[id]?.operation?.requestId === id
    )
      source = "native";
  }
  return { source, owner: gatewayOwner ?? r.fallbackOwner, key: JSON.stringify([r.hostId, id]) };
}

type Submission = {
  requestId: string;
  projectId: string;
  threadId: string;
  draftRevision: number;
  state: { kind: "inFlight" | "unknown" | "accepted" | "rejected"; reason?: string };
};
export class Submissions {
  private records = new Map<string, Submission>();
  beginSubmission(requestId: string, projectId: string, threadId: string, draftRevision: number) {
    if (this.records.has(requestId)) return false;
    this.records.set(requestId, {
      requestId,
      projectId,
      threadId,
      draftRevision,
      state: { kind: "inFlight" },
    });
    return true;
  }
  get pendingUnknownCount() {
    return this.unknown().length;
  }
  private unknown() {
    return [...this.records.values()].filter((r) => r.state.kind === "unknown");
  }
  markLost(reason: string) {
    for (const r of this.records.values())
      if (r.state.kind === "inFlight") r.state = { kind: "unknown", reason };
  }
  onConnected() {
    return JSON.stringify(
      this.unknown().map(({ requestId, projectId, threadId }) => ({
        kind: "recovery",
        effect: { kind: "checkCommandReceipt", requestId, projectId, threadId },
      })),
    );
  }
  settleSubmissionReceipt(id: string, raw: string, current: number) {
    const r = this.records.get(id);
    if (!r || r.state.kind === "accepted" || r.state.kind === "rejected") return "[]";
    const { outcome, ...detail } = JSON.parse(raw) as Receipt;
    if (outcome === "stillUnknown") {
      if (r.state.kind === "inFlight") r.state = { kind: "unknown", reason: "receipt_unknown" };
      return "[]";
    }
    r.state = { kind: outcome, ...detail };
    return outcome === "accepted" && current === r.draftRevision
      ? JSON.stringify([
          {
            kind: "recovery",
            effect: {
              kind: "clearDraftIfRevisionMatches",
              projectId: r.projectId,
              threadId: r.threadId,
              expectedDraftRevision: current,
            },
          },
        ])
      : "[]";
  }
  exportLedgerJson() {
    return JSON.stringify({ records: Object.fromEntries(this.records) });
  }
  restoreLedgerJson(raw: string) {
    const { records } = JSON.parse(raw);
    this.records = new Map(Object.entries(records));
    this.markLost("client_restarted");
  }
}

export function taskDraftTimeZone(configuration: { options?: { appendInstructions?: string } }) {
  const [header, zone] = configuration?.options?.appendInstructions?.split("\n") ?? [];
  return header === "AREAL_TASK_DRAFT_V1" && zone?.startsWith("Time zone: ")
    ? zone.slice(11)
    : null;
}
export function closedSideOutcome(threadId: string) {
  return { method: "areal/side/close", threadId, accepted: true, cleanupConfirmed: true };
}
