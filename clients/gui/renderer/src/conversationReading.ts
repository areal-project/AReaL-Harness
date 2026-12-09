import type { ReadingAnchor } from "./readingViews.js";

const disclosures = new Map<string, boolean>();
const disclosureKey = "areal-gui:reading-disclosures:v1";
const disclosureLimit = 512;
const disclosureSize = 64 * 1024;
let disclosuresHydrated = false;
function hydrateDisclosures() {
  if (disclosuresHydrated) return;
  disclosuresHydrated = true;
  try {
    const raw = window.sessionStorage.getItem(disclosureKey);
    if (!raw || raw.length > disclosureSize) return;
    const saved: unknown = JSON.parse(raw);
    if (!Array.isArray(saved) || saved.length > disclosureLimit) return;
    for (const entry of saved) {
      if (
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        typeof entry[1] === "boolean"
      )
        disclosures.set(entry[0], entry[1]);
    }
  } catch {}
}
export function readingDisclosure(key: string) {
  hydrateDisclosures();
  return disclosures.get(key);
}
export function rememberDisclosure(key: string, open: boolean) {
  hydrateDisclosures();
  disclosures.delete(key);
  disclosures.set(key, open);
  if (disclosures.size > disclosureLimit) disclosures.delete(disclosures.keys().next().value!);
  try {
    const entries: string[] = [];
    let characters = 2;
    for (const entry of [...disclosures].reverse()) {
      const serialized = JSON.stringify(entry);
      const added = serialized.length + (entries.length ? 1 : 0);
      if (characters + added > disclosureSize) continue;
      entries.unshift(serialized);
      characters += added;
    }
    window.sessionStorage.setItem(disclosureKey, `[${entries.join(",")}]`);
  } catch {}
}

export type ReadingIdentity = {
  owner: string;
  generation: string;
  revision: number;
  /** 仅在显式用户导航（End / returnToBottom / 轮次跳转 / 重新观察换代）时递增；普通跨项浏览不递增。 */
  viewIntentEpoch: number;
};
export type ReadingBlock = "missing" | "limited" | "unsupported" | "layout" | "cancelled";
export type HoldingAnchorOwnership = "anchor" | "pendingCapture" | "disclosureControl";
export type ReadingIntent =
  | { kind: "following"; target?: { kind: "turnStart"; turnId: string } }
  | {
      kind: "holding";
      anchor?: ReadingAnchor;
      /** 显式区分段落锚点、空/缺口待捕获态、或折叠控件锚定态，避免无内容时伪造段落锚点。 */
      anchorState?: HoldingAnchorOwnership;
      disclosure?: { control: HTMLElement; offset: number };
    }
  | { kind: "restoring"; anchor: ReadingAnchor; phase: "loading" | "ready"; attempts: number }
  | { kind: "blocked"; anchor: ReadingAnchor; reason: ReadingBlock };
export type ReadingState = ReadingIdentity & ReadingIntent;

function resolveHoldingOwnership(
  intent: Extract<ReadingIntent, { kind: "holding" }>,
): HoldingAnchorOwnership {
  if (intent.anchorState) return intent.anchorState;
  if (intent.disclosure) return "disclosureControl";
  return intent.anchor ? "anchor" : "pendingCapture";
}

export function createReadingState(
  owner: string,
  generation: string,
  viewIntentEpoch = 0,
): ReadingState {
  return { owner, generation, revision: 0, viewIntentEpoch, kind: "following" };
}
export function changeReadingIntent(
  state: ReadingState,
  intent: ReadingIntent,
  options?: { advanceEpoch?: boolean },
): ReadingState {
  const normalized: ReadingIntent =
    intent.kind === "holding"
      ? { ...intent, anchorState: resolveHoldingOwnership(intent) }
      : intent;
  return {
    owner: state.owner,
    generation: state.generation,
    revision: state.revision + 1,
    viewIntentEpoch: options?.advanceEpoch ? state.viewIntentEpoch + 1 : state.viewIntentEpoch,
    ...normalized,
  };
}
export function detachToHolding(
  state: ReadingState,
  anchor: ReadingAnchor | undefined,
  disclosure?: { control: HTMLElement; offset: number },
): ReadingState & { kind: "holding" } {
  return changeReadingIntent(state, {
    kind: "holding",
    anchor,
    disclosure,
    anchorState: disclosure ? "disclosureControl" : anchor ? "anchor" : "pendingCapture",
  }) as ReadingState & { kind: "holding" };
}
export function attachHoldingAnchor(state: ReadingState, anchor: ReadingAnchor): ReadingState {
  if (state.kind !== "holding" || state.disclosure) return state;
  return { ...state, anchor, anchorState: "anchor" };
}
export function navigateToTail(state: ReadingState): ReadingState & { kind: "following" } {
  return changeReadingIntent(
    state,
    { kind: "following" },
    { advanceEpoch: true },
  ) as ReadingState & { kind: "following" };
}
export function navigateToTurn(
  state: ReadingState,
  anchor?: ReadingAnchor,
): ReadingState & { kind: "holding" } {
  return changeReadingIntent(
    state,
    {
      kind: "holding",
      anchor,
      anchorState: anchor ? "anchor" : "pendingCapture",
    },
    { advanceEpoch: true },
  ) as ReadingState & { kind: "holding" };
}
export function resetReadingGeneration(
  state: ReadingState,
  owner: string,
  generation: string,
): ReadingState {
  return {
    owner,
    generation,
    revision: state.revision + 1,
    viewIntentEpoch: state.viewIntentEpoch + 1,
    kind: "following",
  };
}
export function beginReadingRestore(
  state: ReadingState,
  anchor: ReadingAnchor,
): ReadingState & { kind: "restoring" } {
  return {
    owner: state.owner,
    generation: state.generation,
    revision: state.revision + 1,
    viewIntentEpoch: state.viewIntentEpoch,
    kind: "restoring",
    anchor,
    phase: "loading",
    attempts: 0,
  };
}
export function finishReadingRestore(state: ReadingState): ReadingState {
  if (state.kind !== "restoring" || state.phase !== "ready") return state;
  return {
    owner: state.owner,
    generation: state.generation,
    revision: state.revision,
    viewIntentEpoch: state.viewIntentEpoch,
    kind: "holding",
    anchor: state.anchor,
    anchorState: "anchor",
  };
}
export function canAcceptOlderReadResult(
  state: ReadingState,
  request: {
    owner: string;
    generation: string;
    viewIntentEpoch: number;
    preserveFollowing?: boolean;
  },
): boolean {
  if (
    state.owner !== request.owner ||
    state.generation !== request.generation ||
    state.viewIntentEpoch !== request.viewIntentEpoch
  )
    return false;
  return request.preserveFollowing === true || state.kind === "holding";
}
export type ReadingViewport = { width: number; height: number; scrollHeight: number };

export type PendingProgrammaticScroll = {
  originTop: number;
  targetTop: number;
  maxScrollTop: number;
  owner: string;
  generation: string;
};
export type ScrollProvenance = "programmatic" | "shrinkClamp" | "user";

/**
 * 记录程序化写入后的实际夹紧 scrollTop：
 * - 无位移写入不产生挂起标记；
 * - 同帧连续程序化写入（如 [800, 900]）合并为最新夹紧目标，匹配浏览器合并派发的 scroll 事件。
 */
export function recordProgrammaticScrollWrite(
  pending: PendingProgrammaticScroll | undefined,
  write: {
    beforeTop: number;
    afterTop: number;
    maxScrollTop: number;
    owner: string;
    generation: string;
  },
): PendingProgrammaticScroll | undefined {
  if (Math.abs(write.afterTop - write.beforeTop) <= 0.05) {
    if (
      pending &&
      pending.owner === write.owner &&
      pending.generation === write.generation &&
      Math.abs(pending.targetTop - pending.originTop) > 0.05
    ) {
      return { ...pending, maxScrollTop: write.maxScrollTop };
    }
    return undefined;
  }
  const sameScope =
    pending && pending.owner === write.owner && pending.generation === write.generation;
  return {
    originTop: sameScope ? pending.originTop : write.beforeTop,
    targetTop: write.afterTop,
    maxScrollTop: write.maxScrollTop,
    owner: write.owner,
    generation: write.generation,
  };
}

/**
 * 区分单次 scroll 事件的真实来源：程序化写入、浏览器因内容收缩触发的原生夹紧、或用户滚动。
 */
export function classifyScrollEvent(params: {
  pending: PendingProgrammaticScroll | undefined;
  owner: string;
  generation: string;
  curTop: number;
  curMaxScrollTop: number;
  prevTop: number | undefined;
  prevMaxScrollTop: number | undefined;
  hasUserUpwardIntent: boolean;
}): { provenance: ScrollProvenance; nextPending: PendingProgrammaticScroll | undefined } {
  const { pending, owner, generation, curTop, curMaxScrollTop, prevTop, prevMaxScrollTop } = params;
  if (
    pending &&
    pending.owner === owner &&
    pending.generation === generation &&
    Math.abs(curTop - pending.targetTop) <= 1.5
  ) {
    return { provenance: "programmatic", nextPending: undefined };
  }
  const shrank = prevMaxScrollTop !== undefined && curMaxScrollTop < prevMaxScrollTop - 0.5;
  const clampedToNewMax = Math.abs(curTop - curMaxScrollTop) <= 1.5;
  const droppedOrSame = prevTop !== undefined && curTop <= prevTop + 0.5;
  if (!params.hasUserUpwardIntent && shrank && clampedToNewMax && droppedOrSame) {
    return { provenance: "shrinkClamp", nextPending: undefined };
  }
  return { provenance: "user", nextPending: undefined };
}

/**
 * 异步内容（懒加载 Markdown、代码块或图片）在 ResizeObserver 对账前改变 scrollHeight 时，
 * 浏览器可能先派发 scroll 事件；只要读者处于贴底跟随且未向上离开原位置，不能误判为主动回看历史。
 */
export function isLayoutGrowthWhileFollowing(
  viewport: ReadingViewport | undefined,
  current: { scrollTop: number; scrollHeight: number },
  previousTop: number | undefined,
  following: boolean,
): boolean {
  if (!viewport || !following || current.scrollHeight === viewport.scrollHeight) return false;
  return previousTop === undefined || current.scrollTop >= previousTop - 1;
}

export function settleReadingRestore(
  state: ReadingState,
  request: Pick<ReadingIdentity, "owner" | "generation" | "revision"> & {
    viewIntentEpoch?: number;
  },
  result: "ready" | ReadingBlock,
): ReadingState {
  if (
    state.kind !== "restoring" ||
    state.owner !== request.owner ||
    state.generation !== request.generation ||
    state.revision !== request.revision ||
    (request.viewIntentEpoch !== undefined && state.viewIntentEpoch !== request.viewIntentEpoch)
  )
    return state;
  return result === "ready"
    ? { ...state, phase: "ready" }
    : {
        owner: state.owner,
        generation: state.generation,
        revision: state.revision,
        viewIntentEpoch: state.viewIntentEpoch,
        kind: "blocked",
        anchor: state.anchor,
        reason: result,
      };
}
