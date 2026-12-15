import * as readingDom from "../conversationReadingDom.js";
import {
  attachHoldingAnchor,
  changeReadingIntent,
  classifyScrollEvent,
  createReadingState,
  detachToHolding,
  isLayoutGrowthWhileFollowing,
  navigateToTail,
  navigateToTurn,
  recordProgrammaticScrollWrite,
  type PendingProgrammaticScroll,
  type ReadingViewport,
} from "../conversationReading.js";
import {
  readingViews,
  cancelTurnStart,
  scheduleSaveReadingViews,
  type ResponseSpace,
  type ReadingAnchor,
} from "../readingViews.js";
import type { useConversationHistory } from "../ConversationHistory.js";
import { useRef, useState } from "react";
import { createReadingChromeStore, type ReadingChromeStore } from "./readingChromeStore.js";

/** 滚轮惯性窗口空闲回收阈值（毫秒），通过 rAF + performance.now 追踪（无裸 setTimeout）。 */
export const WHEEL_MOMENTUM_IDLE_MS = 140;

type UserGestureState = {
  direction: "up" | "down";
  expiresAt: number;
  /** 每次独立用户输入递增；消费到锚点后 consumedSeq 追平 inputSeq，区分“已消费惯性窗口”与“新位移”。 */
  inputSeq: number;
  consumedSeq: number;
};

export type PaginationIntentHandlers = {
  requestOlderFromInput: () => void;
  requestGapFromDownwardInput: () => void;
  cancelOlderIntent: () => void;
  onScrollFrame?: () => void;
};

type SmoothNavigationState = {
  active: boolean;
  targetTop?: number;
  lastScrollAt: number;
  rafId?: number;
  cleanup?: () => void;
};

export function useReadingPosition(
  owner: string,
  history: ReturnType<typeof useConversationHistory>,
  latestTurnId: string | undefined,
) {
  const responseSpace = useRef<HTMLDivElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const readingViewport = useRef<ReadingViewport | undefined>(undefined);
  const reading = useRef(createReadingState(owner, history.generation));
  const [, refreshReading] = useState(0);
  const historyCurrent = useRef(history);
  historyCurrent.current = history;
  const retainedReading = useRef("");
  const activeOwner = useRef<string | undefined>(undefined);
  const reservation = useRef<
    | (ResponseSpace & {
        pause?: {
          generation: string;
          anchor?: ReadingAnchor;
          top: number;
          width: number;
          firstTurn: boolean;
        };
      })
    | undefined
  >(readingViews.get(owner)?.responseSpace);
  const pendingProgrammatic = useRef<PendingProgrammaticScroll | undefined>(undefined);
  const lastClampedTail = useRef<
    { scrollHeight: number; clientHeight: number; scrollTop: number } | undefined
  >(undefined);
  const recentUserGesture = useRef<UserGestureState | undefined>(undefined);
  const gestureSeqRef = useRef(0);
  const wheelMomentumRef = useRef<{
    active: boolean;
    lastWheelAt: number;
    rafId?: number;
    onIdle?: () => void;
  }>({ active: false, lastWheelAt: 0 });
  const beforeProgrammaticScrollRef = useRef<(() => void) | undefined>(undefined);
  const afterProgrammaticScrollRef = useRef<((scrollTop: number) => void) | undefined>(undefined);
  const onGenuineScrollRef = useRef<(() => void) | undefined>(undefined);
  const smoothNav = useRef<SmoothNavigationState | undefined>(undefined);
  const scrollbarReading = useRef<number | undefined>(undefined);
  const paginationHandlers = useRef<PaginationIntentHandlers>({
    requestOlderFromInput: () => {},
    requestGapFromDownwardInput: () => {},
    cancelOlderIntent: () => {},
  });
  const chromeStoreRef = useRef<ReadingChromeStore | undefined>(undefined);
  if (!chromeStoreRef.current) {
    chromeStoreRef.current = createReadingChromeStore();
  }
  const chromeStore = chromeStoreRef.current;
  const setReadingHistory = (next: boolean) => {
    chromeStore.setReadingHistory(next);
  };
  const setOverflowBelow = (next: boolean) => {
    chromeStore.setOverflowBelow(next);
  };

  const writeScrollTop = (element: HTMLElement, nextTop: number) => {
    const beforeTop = element.scrollTop;
    element.scrollTop = nextTop;
    const afterTop = element.scrollTop;
    const maxScrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
    pendingProgrammatic.current = recordProgrammaticScrollWrite(pendingProgrammatic.current, {
      beforeTop,
      afterTop,
      maxScrollTop,
      owner: reading.current.owner,
      generation: reading.current.generation,
    });
    afterProgrammaticScrollRef.current?.(afterTop);
    return afterTop;
  };

  const scrollToTail = (element: HTMLElement, { force = false } = {}) => {
    const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (remaining <= 0.5) return;
    const clamped = lastClampedTail.current;
    if (
      !force &&
      clamped &&
      clamped.scrollHeight === element.scrollHeight &&
      clamped.clientHeight === element.clientHeight &&
      Math.abs(clamped.scrollTop - element.scrollTop) <= 0.5
    ) {
      return;
    }
    const after = writeScrollTop(element, element.scrollHeight);
    if (element.scrollHeight - after - element.clientHeight > 0.5) {
      lastClampedTail.current = {
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
        scrollTop: after,
      };
    } else {
      lastClampedTail.current = undefined;
    }
  };

  const invalidateProgrammaticScroll = (direction?: "up" | "down") => {
    pendingProgrammatic.current = undefined;
    if (direction) {
      gestureSeqRef.current += 1;
      recentUserGesture.current = {
        direction,
        expiresAt: Date.now() + 250,
        inputSeq: gestureSeqRef.current,
        consumedSeq: gestureSeqRef.current - 1,
      };
    }
  };

  const activeUserGesture = () => {
    const gesture = recentUserGesture.current;
    if (!gesture) return undefined;
    if (Date.now() > gesture.expiresAt) {
      recentUserGesture.current = undefined;
      return undefined;
    }
    return gesture.direction;
  };

  const unconsumedUserInput = () => {
    const direction = activeUserGesture();
    const gesture = recentUserGesture.current;
    return gesture && gesture.inputSeq > gesture.consumedSeq ? direction : undefined;
  };

  const hasUnconsumedUserUpwardInput = () => unconsumedUserInput() === "up";

  const consumeUserGesture = () => {
    const gesture = recentUserGesture.current;
    if (gesture) {
      gesture.consumedSeq = gesture.inputSeq;
    }
  };

  const clearWheelMomentum = () => {
    const state = wheelMomentumRef.current;
    state.active = false;
    state.onIdle = undefined;
    if (state.rafId !== undefined) {
      cancelAnimationFrame(state.rafId);
      state.rafId = undefined;
    }
  };

  const markWheelMomentumActive = (onIdle?: () => void) => {
    const state = wheelMomentumRef.current;
    state.active = true;
    state.lastWheelAt = performance.now();
    if (onIdle) state.onIdle = onIdle;
    if (state.rafId === undefined && typeof requestAnimationFrame === "function") {
      const watch = (now: number) => {
        state.rafId = undefined;
        if (!state.active) return;
        if (now - state.lastWheelAt >= WHEEL_MOMENTUM_IDLE_MS) {
          state.active = false;
          const callback = state.onIdle;
          state.onIdle = undefined;
          callback?.();
          return;
        }
        state.rafId = requestAnimationFrame(watch);
      };
      state.rafId = requestAnimationFrame(watch);
    }
  };

  const isWheelMomentumActive = () => wheelMomentumRef.current.active;

  const rememberReading = ({ preserveAnchor = false } = {}) => {
    const element = container.current;
    const currentOwner = activeOwner.current;
    if (
      !element ||
      !currentOwner ||
      reading.current.kind === "restoring" ||
      reading.current.kind === "blocked"
    )
      return;
    const isFollowing = reading.current.kind === "following";
    const atTail = element.scrollHeight - element.scrollTop - element.clientHeight <= 2;
    const existing = readingViews.get(currentOwner);
    const generation = historyCurrent.current.generation;
    // 流式跟随尾部期间每帧都会触发 layout() -> rememberReading()：若状态仍为跟随且无预留区变化，
    // 直接原地更新 scrollTop，跳过 Map 重插、JSON 序列化和重复排队写 sessionStorage。
    if (
      isFollowing &&
      existing &&
      existing.following &&
      existing.anchor === undefined &&
      existing.atTail === atTail &&
      !reservation.current &&
      !existing.responseSpace &&
      `${generation}\0\0` === retainedReading.current
    ) {
      existing.top = element.scrollTop;
      return;
    }
    const pendingTurnStart = existing?.pendingTurnStart;
    const anchor = isFollowing
      ? undefined
      : preserveAnchor && reading.current.kind === "holding" && reading.current.anchor
        ? reading.current.anchor
        : readingDom.readingAnchor(element);
    readingViews.delete(currentOwner);
    readingViews.set(currentOwner, {
      pendingTurnStart,
      top: element.scrollTop,
      following: isFollowing,
      atTail,
      // 暂停补位只属于这一次布局，不把旧窗口的像素位置带到重新打开的会话。
      responseSpace: reservation.current?.pause
        ? undefined
        : reservation.current && { ...reservation.current },
      anchor,
    });
    const identity = `${generation}\0${anchor?.turnId ?? ""}\0${anchor?.itemId ?? ""}`;
    if (identity !== retainedReading.current) {
      retainedReading.current = identity;
      // 普通跨项滚动仅递增 revision，不推进 viewIntentEpoch，避免正在进行的分页被误判取消。
      reading.current = changeReadingIntent(
        reading.current,
        reading.current.kind === "following"
          ? { kind: "following", target: reading.current.target }
          : {
              kind: "holding",
              anchor,
              disclosure:
                reading.current.kind === "holding" ? reading.current.disclosure : undefined,
            },
      );
      void historyCurrent.current
        .retain(reading.current.revision, anchor ?? null, reading.current.viewIntentEpoch)
        .catch(() => {});
    } else if (reading.current.kind === "holding") {
      reading.current = anchor
        ? attachHoldingAnchor(reading.current, anchor)
        : { ...reading.current, anchor };
    }
    scheduleSaveReadingViews();
  };
  const releaseResponseSpace = () => {
    reservation.current = undefined;
    if (responseSpace.current) responseSpace.current.style.height = "0px";
    if (readingViewport.current && container.current) {
      readingViewport.current = {
        ...readingViewport.current,
        scrollHeight: container.current.scrollHeight,
      };
    }
  };
  const clearDisclosure = () => {
    if (reading.current.kind !== "holding" || !reading.current.disclosure) return;
    reading.current = changeReadingIntent(reading.current, {
      kind: "holding",
      anchor: reading.current.anchor,
    });
  };
  const endSmoothNavigation = ({ recapture = true } = {}) => {
    const nav = smoothNav.current;
    if (!nav) return;
    smoothNav.current = undefined;
    if (nav.rafId !== undefined) cancelAnimationFrame(nav.rafId);
    nav.cleanup?.();
    if (!recapture) return;
    const element = container.current;
    if (!element || reading.current.kind !== "holding") return;
    const anchor = readingDom.readingAnchor(element);
    if (anchor) {
      reading.current = attachHoldingAnchor(reading.current, anchor);
    }
    void historyCurrent.current
      .retain(reading.current.revision, anchor ?? null, reading.current.viewIntentEpoch)
      .catch(() => {});
    rememberReading();
  };
  const isSmoothNavigating = () => smoothNav.current?.active === true;
  const beginSmoothNavigation = (detail: readingDom.SmoothNavigateDetail) => {
    const element = container.current;
    if (!element) return;
    beforeProgrammaticScrollRef.current?.();
    endSmoothNavigation({ recapture: false });
    cancelTurnStart(readingViews.get(owner)?.pendingTurnStart);
    paginationHandlers.current.cancelOlderIntent();
    releaseResponseSpace();
    pendingProgrammatic.current = undefined;
    // 显式轮次/查找跳转推进 viewIntentEpoch，先置为 pendingCapture，待平滑到达或被打断后再重新捕获锚点。
    reading.current = navigateToTurn(reading.current, undefined);
    if (detail.behavior === "instant") {
      if (detail.target) {
        detail.target.scrollIntoView({ block: detail.block ?? "center", behavior: "instant" });
      } else if (typeof detail.top === "number") {
        writeScrollTop(element, detail.top);
      }
      const anchor = readingDom.readingAnchor(element);
      if (anchor) reading.current = attachHoldingAnchor(reading.current, anchor);
      void historyCurrent.current
        .retain(reading.current.revision, anchor ?? null, reading.current.viewIntentEpoch)
        .catch(() => {});
      rememberReading();
      readingViewport.current = {
        width: element.clientWidth,
        height: element.clientHeight,
        scrollHeight: element.scrollHeight,
      };
      const remainingBelow = element.scrollHeight - element.scrollTop - element.clientHeight;
      setOverflowBelow(remainingBelow > 2);
      setReadingHistory(remainingBelow >= 120);
      return;
    }
    const startedAt = performance.now();
    const nav: SmoothNavigationState = {
      active: true,
      targetTop: detail.top,
      lastScrollAt: startedAt,
    };
    const settle = () => endSmoothNavigation({ recapture: true });
    const onScrollEnd = () => settle();
    element.addEventListener("scrollend", onScrollEnd, { once: true });
    nav.cleanup = () => element.removeEventListener("scrollend", onScrollEnd);
    const checkSettled = (now: number) => {
      if (smoothNav.current !== nav) return;
      if (now - nav.lastScrollAt >= 150 || now - startedAt >= 1200) {
        settle();
        return;
      }
      nav.rafId = requestAnimationFrame(checkSettled);
    };
    nav.rafId = requestAnimationFrame(checkSettled);
    smoothNav.current = nav;
    if (detail.target) {
      detail.target.scrollIntoView({ block: detail.block ?? "center", behavior: "smooth" });
    } else if (typeof detail.top === "number") {
      element.scrollTo({ top: detail.top, behavior: "smooth" });
    }
  };
  const resumeFollowing = () => {
    endSmoothNavigation({ recapture: false });
    cancelTurnStart(readingViews.get(owner)?.pendingTurnStart);
    releaseResponseSpace();
    if (reading.current.kind === "following" && !reading.current.target) return;
    reading.current = changeReadingIntent(reading.current, { kind: "following" });
    void historyCurrent.current
      .retain(reading.current.revision, null, reading.current.viewIntentEpoch)
      .catch(() => {});
    rememberReading();
    setReadingHistory(false);
  };
  const readHere = (control?: HTMLElement) => {
    endSmoothNavigation({ recapture: false });
    cancelTurnStart(readingViews.get(owner)?.pendingTurnStart);
    const element = container.current;
    const anchor = element ? readingDom.readingAnchor(element) : undefined;
    reading.current = detachToHolding(
      reading.current,
      anchor,
      control && element
        ? {
            control,
            offset: control.getBoundingClientRect().top - element.getBoundingClientRect().top,
          }
        : undefined,
    );
    void historyCurrent.current
      .retain(reading.current.revision, anchor ?? null, reading.current.viewIntentEpoch)
      .catch(() => {});
    rememberReading();
  };
  const updateReading = (options?: { fromUserGesture?: "up" | "down" }) => {
    const element = container.current;
    if (!element || reading.current.kind === "restoring") return;
    if (smoothNav.current?.active) {
      smoothNav.current.lastScrollAt = performance.now();
      readingViewport.current = {
        width: element.clientWidth,
        height: element.clientHeight,
        scrollHeight: element.scrollHeight,
      };
      const remainingBelow = element.scrollHeight - element.scrollTop - element.clientHeight;
      setOverflowBelow(remainingBelow > 2);
      setReadingHistory(remainingBelow >= 120);
      return;
    }
    const space = reservation.current;
    const section = space && readingDom.responseSection(element, space.turnId, latestTurnId);
    const viewport = readingViewport.current;
    // Viewport/font reflow can queue scroll before resize reconciliation,
    // including natural first-turn history with no reserved response space.
    // Its clamped position must not overwrite the existing reading intent.
    if (
      viewport &&
      (element.clientWidth !== viewport.width || element.clientHeight !== viewport.height)
    )
      return;
    // A folded/completed turn can shrink and clamp scrollTop before the queued
    // resize reconciliation. That scroll is layout, not a reader departure.
    // Explicit wheel and bottom actions release the space before reaching here.
    if (
      space &&
      section &&
      Math.abs(section.getBoundingClientRect().height - space.contentHeight) > 0.5
    )
      return;
    const previous = readingViews.get(activeOwner.current ?? owner);
    const curMaxScrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
    const prevMaxScrollTop = viewport
      ? Math.max(0, viewport.scrollHeight - viewport.height)
      : undefined;
    const gestureDirection = options?.fromUserGesture ?? activeUserGesture();
    // Round 3 决策：仅将尚未被锚点消费的独立向上用户输入视作向上意图，
    // 防止已消费的 250ms 向上手势标记把后续内容收缩触发的原生 shrinkClamp 误判为用户滚动。
    const hasFreshUpwardInput = options?.fromUserGesture === "up" || hasUnconsumedUserUpwardInput();
    const { provenance, nextPending } = classifyScrollEvent({
      pending: pendingProgrammatic.current,
      owner: reading.current.owner,
      generation: reading.current.generation,
      curTop: element.scrollTop,
      curMaxScrollTop,
      prevTop: previous?.top,
      prevMaxScrollTop,
      hasUserUpwardIntent: hasFreshUpwardInput,
    });
    pendingProgrammatic.current = nextPending;

    // 程序化滚动写入与内容收缩触发的原生夹紧绝不改变 following/holding 归属，也不覆盖既有锚点。
    if (provenance === "programmatic" || provenance === "shrinkClamp") {
      rememberReading({ preserveAnchor: true });
      readingViewport.current = {
        width: element.clientWidth,
        height: element.clientHeight,
        scrollHeight: element.scrollHeight,
      };
      const remainingBelow = element.scrollHeight - element.scrollTop - element.clientHeight;
      setOverflowBelow(remainingBelow > 2);
      setReadingHistory(
        (reading.current.kind !== "following" || reading.current.target?.kind === "turnStart") &&
          remainingBelow >= 120,
      );
      return;
    }

    if (
      isLayoutGrowthWhileFollowing(
        viewport,
        element,
        previous?.top,
        reading.current.kind === "following",
      )
    )
      return;
    // holding 态下若分页插入、驱逐或懒加载正文改变了 scrollHeight 且 layout() 尚未对账，
    // 必须保留变动前的锚点供 layout() 补偿 docShift，避免同帧 scroll 事件用错位 DOM 覆盖原锚点；
    // 若同时伴随真实非程序化滚动位移（如 scrollIntoView），仅取消旧的宽度重排/折叠锚点，仍由 layout() 统一接管位移与新锚点。
    if (
      viewport &&
      reading.current.kind === "holding" &&
      !!reading.current.anchor &&
      Math.abs(element.scrollHeight - viewport.scrollHeight) > 0.5
    ) {
      if (previous && Math.abs(element.scrollTop - previous.top) > 0.5) {
        if (reading.current.disclosure) clearDisclosure();
        onGenuineScrollRef.current?.();
      }
      return;
    }

    const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
    const movedUp = !!previous && element.scrollTop < previous.top - 0.5;
    const movedDown = !!previous && element.scrollTop > previous.top + 0.05;
    // Scrollbar, keyboard and turn navigation can leave the tail without a
    // wheel event. Release only on departure, not on layout-driven growth.
    const departed = !!reservation.current && remaining > 1 && movedUp;
    if (departed) releaseResponseSpace();
    // Releasing space can clamp this same navigation frame to the new tail.
    // Preserve its departure intent instead of immediately resuming following.
    const remainingAfterRelease = element.scrollHeight - element.scrollTop - element.clientHeight;
    const scrollHeightUnchanged =
      !viewport || Math.abs(element.scrollHeight - viewport.scrollHeight) <= 0.5;
    const wasFollowing = reading.current.kind === "following";
    const isTurnStart =
      reading.current.kind === "following" && reading.current.target?.kind === "turnStart";

    let following: boolean;
    if (reading.current.kind === "holding" && reading.current.disclosure) {
      following = false;
    } else if (departed) {
      following = false;
    } else if (wasFollowing) {
      // 任何真实的非程序化、非夹紧向上离开（超过 2px 贴底容差，即便在 120px 内）立即进入 holding；
      // 120px 阈值仅用于 TimelineBottomButton 显隐，不再允许将向上滚动的用户拉回尾部。
      const genuineUpwardDeparture = movedUp && remainingAfterRelease > 2;
      const unexpectedNonTail = !isTurnStart && !previous && remainingAfterRelease > 2;
      following = !genuineUpwardDeparture && !unexpectedNonTail;
    } else {
      // holding -> following 仅由真实用户向下抵达底部（remaining <= 2，兼容 0.5px/1px 慢滑与分数 DPR）
      // 或已在底部且收到明确向下手势触发，绝不因布局增长/收缩、预留释放、前置插页或原生夹紧触发。
      following =
        scrollHeightUnchanged &&
        remainingAfterRelease <= 2 &&
        (movedDown || gestureDirection === "down");
    }

    if (following && reading.current.kind !== "following")
      reading.current = changeReadingIntent(reading.current, { kind: "following" });
    if (!following && reading.current.kind === "following")
      reading.current = detachToHolding(reading.current, readingDom.readingAnchor(element));
    // 程序化恢复 scrollTop 派发的异步 scroll 不会改变与上次记录的差值，保留既有锚点不被占位高度覆盖。
    const unchangedHoldingPosition =
      reading.current.kind === "holding" &&
      !!reading.current.anchor &&
      !!previous &&
      Math.abs(element.scrollTop - previous.top) <= 0.5;
    if (!unchangedHoldingPosition) {
      if (reading.current.kind === "holding" && reading.current.disclosure) {
        clearDisclosure();
      }
      onGenuineScrollRef.current?.();
    }
    rememberReading({ preserveAnchor: unchangedHoldingPosition });
    // 本次真实滚动位移已落账到阅读锚点与 previous.top；仅在 scrollTop 实际变化后消费输入序号，避免 wheel 捕获期提前清除手势标记。
    if (!unchangedHoldingPosition) {
      consumeUserGesture();
    }
    readingViewport.current = {
      width: element.clientWidth,
      height: element.clientHeight,
      scrollHeight: element.scrollHeight,
    };
    const remainingBelow = element.scrollHeight - element.scrollTop - element.clientHeight;
    setOverflowBelow(remainingBelow > 2);
    setReadingHistory(
      (reading.current.kind !== "following" || reading.current.target?.kind === "turnStart") &&
        remainingBelow >= 120,
    );
  };
  const returnToBottom = () => {
    beforeProgrammaticScrollRef.current?.();
    clearWheelMomentum();
    endSmoothNavigation({ recapture: false });
    cancelTurnStart(readingViews.get(owner)?.pendingTurnStart);
    paginationHandlers.current.cancelOlderIntent();
    releaseResponseSpace();
    // 显式 End / 回到底部：推进 viewIntentEpoch，使在途旧分页失效并跳过过期缓存提交。
    reading.current = navigateToTail(reading.current);
    void historyCurrent.current
      .retain(reading.current.revision, null, reading.current.viewIntentEpoch)
      .catch(() => {});
    const element = container.current;
    if (element) {
      scrollToTail(element, { force: true });
      readingViewport.current = {
        width: element.clientWidth,
        height: element.clientHeight,
        scrollHeight: element.scrollHeight,
      };
    }
    rememberReading();
    setReadingHistory(false);
    setOverflowBelow(false);
  };
  /**
   * 聊天时间线内手动收起长正文时，经由单一阅读滚动所有者同步揭示预览区：
   * 通过 writeScrollTop 记录 post-clamp 程序化印记并同步更新持锚与视口快照，
   * 避免随后的 layout() 对账或异步 scroll 事件把视口拉回折叠前偏移。
   */
  const revealElement = (target: HTMLElement) => {
    const element = container.current;
    if (!element || !element.contains(target) || element.scrollHeight <= element.clientHeight + 1) {
      target.scrollIntoView({ block: "nearest" });
      return;
    }
    beforeProgrammaticScrollRef.current?.();
    clearWheelMomentum();
    endSmoothNavigation({ recapture: false });
    clearDisclosure();
    const targetRect = target.getBoundingClientRect();
    const scrollerRect = element.getBoundingClientRect();
    let delta = 0;
    if (targetRect.top < scrollerRect.top) {
      delta = targetRect.top - scrollerRect.top;
    } else if (targetRect.bottom > scrollerRect.bottom) {
      delta = targetRect.bottom - scrollerRect.bottom;
    }
    if (Math.abs(delta) > 0.5) {
      writeScrollTop(element, element.scrollTop + delta);
    }
    const nextAnchor = readingDom.readingAnchor(element);
    if (reading.current.kind === "holding") {
      reading.current = nextAnchor
        ? attachHoldingAnchor(reading.current, nextAnchor)
        : reading.current;
    } else {
      reading.current = detachToHolding(reading.current, nextAnchor);
    }
    readingViewport.current = {
      width: element.clientWidth,
      height: element.clientHeight,
      scrollHeight: element.scrollHeight,
    };
    const remainingBelow = element.scrollHeight - element.scrollTop - element.clientHeight;
    setOverflowBelow(remainingBelow > 2);
    setReadingHistory(remainingBelow >= 120);
    rememberReading({ preserveAnchor: true });
  };
  return {
    returnToBottom,
    revealElement,
    container,
    responseSpace,
    activeOwner,
    reading,
    readingViewport,
    reservation,
    refreshReading,
    chromeStore,
    setReadingHistory,
    setOverflowBelow,
    get readingHistory() {
      return chromeStore.getSnapshot().readingHistory;
    },
    get overflowBelow() {
      return chromeStore.getSnapshot().overflowBelow;
    },
    clearDisclosure,
    resumeFollowing,
    readHere,
    releaseResponseSpace,
    rememberReading,
    updateReading,
    writeScrollTop,
    scrollToTail,
    invalidateProgrammaticScroll,
    hasPendingProgrammaticScroll: (curTop?: number) => {
      const pending = pendingProgrammatic.current;
      if (!pending) return false;
      if (
        pending.owner !== reading.current.owner ||
        pending.generation !== reading.current.generation
      ) {
        return false;
      }
      if (curTop !== undefined && Math.abs(curTop - pending.targetTop) > 1.5) {
        return false;
      }
      return true;
    },
    hasActiveUserUpwardGesture: () => activeUserGesture() === "up",
    hasUnconsumedUserUpwardInput,
    hasUnconsumedWheelMovement: (top: number) => {
      if (!isWheelMomentumActive()) return false;
      const direction = unconsumedUserInput();
      const previous = readingViews.get(activeOwner.current ?? owner);
      if (!direction || !previous) return false;
      return direction === "up" ? top < previous.top - 0.5 : top > previous.top + 0.5;
    },
    consumeUserGesture,
    markWheelMomentumActive,
    clearWheelMomentum,
    isWheelMomentumActive,
    beforeProgrammaticScrollRef,
    afterProgrammaticScrollRef,
    onGenuineScrollRef,
    beginSmoothNavigation,
    endSmoothNavigation,
    isSmoothNavigating,
    paginationHandlers,
    scrollbarReading,
  };
}
export type ReadingPosition = ReturnType<typeof useReadingPosition>;
