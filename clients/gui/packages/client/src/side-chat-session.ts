export type SideOwner = { projectId: string; parentThreadId: string };
export type SideSlot = SideOwner & {
  slotId: string;
  requestId: string;
  createdAt: number;
  prompt: string;
  ordinal: number;
  connectionId?: string;
  status: "creating" | "watching" | "live" | "failed" | "unknown" | "closing";
  childId?: string;
  error?: string;
  conflictOriginalRequestId?: string;
  unconfirmed?: boolean;
  closeRequestId?: string;
  closeError?: string;
  background?: boolean;
};
export type SideState = readonly SideSlot[];
type Submit = {
  owner: SideOwner;
  prompt: string;
  requestId: string;
  now: number;
  connectionId?: string;
};
type Effect =
  | { type: "create"; slot: SideSlot }
  | (SideOwner & { type: "closeChild"; childId: string });
type Change = { state: SideState; effects: Effect[] };
export const belongsTo = (slot: SideSlot, owner: SideOwner) =>
  slot.projectId === owner.projectId && slot.parentThreadId === owner.parentThreadId;
export const awaitingCreation = (slot: SideSlot) =>
  slot.status === "creating" ||
  slot.status === "unknown" ||
  (slot.status === "closing" && !slot.childId);
export const inspectionId = (slot: SideSlot) => slot.conflictOriginalRequestId ?? slot.requestId;
export const getWatchableChildId = (slot: SideSlot) =>
  (slot.status === "watching" || slot.status === "live") &&
  slot.childId &&
  !slot.childId.startsWith("pending:")
    ? slot.childId
    : null;

export function beginSideSubmit(state: SideState, input: Submit, retrySlotId?: string) {
  const { owner, requestId, prompt, connectionId, now } = input;
  const siblings = state.filter((slot) => belongsTo(slot, owner));
  const pending = siblings.find(awaitingCreation);
  const retry = siblings.find((slot) => slot.slotId === retrySlotId && slot.status === "failed");
  if (pending || (retrySlotId && (!retry || retry.requestId === requestId))) {
    return {
      accepted: false,
      reason: pending ? "pending_request_exists" : "stale_retry",
      state,
      slotId: pending?.slotId,
    } as const;
  }
  let ordinal = 1;
  while (siblings.some((slot) => slot.ordinal === ordinal)) ordinal++;
  const slot: SideSlot = {
    ...owner,
    requestId,
    connectionId,
    createdAt: now,
    status: "creating",
    prompt: retry?.prompt ?? prompt,
    slotId: retry?.slotId ?? "pending:" + requestId,
    ordinal: retry?.ordinal ?? ordinal,
  };
  return {
    accepted: true,
    slotId: slot.slotId,
    state: retry ? state.map((item) => (item === retry ? slot : item)) : [...state, slot],
    effects: [{ type: "create", slot }],
  } as const;
}

type Result =
  | { kind: "success"; childId: string }
  | { kind: "failed"; error: string }
  | { kind: "unknown"; originalRequestId?: string; error?: string };
export function onCreateResolved(
  state: SideState,
  owner: SideOwner,
  requestId: string,
  result: Result,
): Change {
  const slot = state.find(
    (item) => belongsTo(item, owner) && awaitingCreation(item) && inspectionId(item) === requestId,
  );
  const unchanged = { state, effects: [] };
  if (!slot) return unchanged;
  const replace = (...slots: SideSlot[]): Change => ({
    state: state.flatMap((item) => (item === slot ? slots : [item])),
    effects: [],
  });
  const closing = slot.status === "closing";
  if (result.kind === "unknown") {
    const original = result.originalRequestId;
    return replace({
      ...slot,
      status: closing ? "closing" : "unknown",
      ...(closing && { unconfirmed: true }),
      error: result.error,
      conflictOriginalRequestId:
        original && original !== slot.requestId ? original : slot.conflictOriginalRequestId,
    });
  }
  const childId = result.kind === "success" ? result.childId : undefined;
  if (result.kind === "success" && (!childId || childId.startsWith("pending:"))) return unchanged;
  // 冲突回执只属于更早的请求，既不携带新问题，也不继承新标签的关闭意图。
  const conflict = slot.requestId !== requestId;
  if (closing && !conflict) {
    const next = replace();
    if (childId)
      next.effects.push({
        type: "closeChild",
        projectId: slot.projectId,
        parentThreadId: slot.parentThreadId,
        childId,
      });
    return next;
  }
  const failed: SideSlot = {
    ...slot,
    conflictOriginalRequestId: undefined,
    status: "failed",
    error: result.kind === "failed" ? result.error : slot.error,
  };
  if (!childId) return closing ? replace() : replace(failed);
  const child: SideSlot = {
    ...slot,
    childId,
    status: "watching",
    background: false,
    error: undefined,
    conflictOriginalRequestId: undefined,
  };
  if (!conflict) return replace(child);
  const original: SideSlot = {
    ...child,
    slotId: childId,
    requestId,
    prompt: "",
    ordinal: Math.max(...state.filter((s) => belongsTo(s, owner)).map((s) => s.ordinal)) + 1,
  };
  return closing || !slot.prompt ? replace(original) : replace(failed, original);
}

export function closeSlot(state: SideState, slotId: string): Change {
  const slot = state.find((s) => s.slotId === slotId);
  if (!slot || slot.status === "closing") return { state, effects: [] };
  if (awaitingCreation(slot))
    return {
      state: state.map((item) =>
        item === slot
          ? { ...slot, status: "closing", unconfirmed: slot.status === "unknown" }
          : item,
      ),
      effects: [],
    };
  const childId = getWatchableChildId(slot);
  return childId
    ? {
        state,
        effects: [
          {
            type: "closeChild",
            projectId: slot.projectId,
            parentThreadId: slot.parentThreadId,
            childId,
          },
        ],
      }
    : { state: state.filter((s) => s !== slot), effects: [] };
}

type Baseline = { turns?: readonly { items?: readonly { type?: string }[] }[] };
export function selectSidePaneView(slot: SideSlot, watchedThread?: Baseline, readError?: string) {
  const live =
    slot.status === "live" ||
    (slot.status === "watching" &&
      !!watchedThread &&
      (!slot.prompt ||
        watchedThread.turns?.some((turn) =>
          turn.items?.some((item) => item.type === "userMessage"),
        )));
  return { live: !!live, echo: live || slot.status === "closing" ? "" : slot.prompt, readError };
}
export function settleSideSlot(state: SideState, slotId: string, childId: string) {
  return state.map<SideSlot>((s) =>
    s.slotId === slotId && s.childId === childId && s.status === "watching"
      ? { ...s, status: "live", prompt: "" }
      : s,
  );
}

export function canRestoreSidePrompt(draft: {
  text: string;
  hasFiles: boolean;
  hasContextSelections: boolean;
}) {
  return !draft.text && !draft.hasFiles && !draft.hasContextSelections;
}
