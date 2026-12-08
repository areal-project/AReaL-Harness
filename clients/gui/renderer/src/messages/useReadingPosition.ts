import * as readingDom from "../conversationReadingDom.js";
import {
  changeReadingIntent,
  createReadingState,
  isLayoutGrowthWhileFollowing,
  type ReadingViewport,
} from "../conversationReading.js";
import {
  readingViews,
  cancelTurnStart,
  scheduleSaveReadingViews,
  type ResponseSpace,
} from "../readingViews.js";
import type { useConversationHistory } from "../ConversationHistory.js";
import { useRef, useState } from "react";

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
  const reservation = useRef<ResponseSpace | undefined>(readingViews.get(owner)?.responseSpace);
  const [readingHistory, setReadingHistory] = useState(false);
  const [overflowBelow, setOverflowBelow] = useState(false);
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
    const atTail = element.scrollHeight - element.scrollTop - element.clientHeight <= 1;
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
      responseSpace: reservation.current && { ...reservation.current },
      anchor,
    });
    const identity = `${generation}\0${anchor?.turnId ?? ""}\0${anchor?.itemId ?? ""}`;
    if (identity !== retainedReading.current) {
      retainedReading.current = identity;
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
      void historyCurrent.current.retain(reading.current.revision, anchor ?? null).catch(() => {});
    } else if (reading.current.kind === "holding") reading.current = { ...reading.current, anchor };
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
  const resumeFollowing = () => {
    cancelTurnStart(readingViews.get(owner)?.pendingTurnStart);
    releaseResponseSpace();
    if (reading.current.kind === "following" && !reading.current.target) return;
    reading.current = changeReadingIntent(reading.current, { kind: "following" });
    void historyCurrent.current.retain(reading.current.revision, null).catch(() => {});
    rememberReading();
    setReadingHistory(false);
  };
  const readHere = (control?: HTMLElement) => {
    cancelTurnStart(readingViews.get(owner)?.pendingTurnStart);
    const element = container.current;
    const anchor = element ? readingDom.readingAnchor(element) : undefined;
    reading.current = changeReadingIntent(reading.current, {
      kind: "holding",
      anchor,
      disclosure:
        control && element
          ? {
              control,
              offset: control.getBoundingClientRect().top - element.getBoundingClientRect().top,
            }
          : undefined,
    });
    void historyCurrent.current.retain(reading.current.revision, anchor ?? null).catch(() => {});
    rememberReading();
  };
  const updateReading = () => {
    const element = container.current;
    if (!element || reading.current.kind === "restoring") return;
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
    // 保留变动前的锚点，避免同帧 scroll 事件用错位 DOM 覆盖原锚点导致漏补偿跳动。
    if (
      viewport &&
      reading.current.kind === "holding" &&
      !!reading.current.anchor &&
      Math.abs(element.scrollHeight - viewport.scrollHeight) > 0.5
    )
      return;
    const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
    // Scrollbar, keyboard and turn navigation can leave the tail without a
    // wheel event. Release only on departure, not on layout-driven growth.
    const departed =
      !!reservation.current && !!previous && remaining > 1 && element.scrollTop < previous.top - 1;
    if (departed) releaseResponseSpace();
    // Releasing space can clamp this same navigation frame to the new tail.
    // Preserve its departure intent instead of immediately resuming following.
    // 从 holding 向下滚动时仅在真正贴底（remaining <= 2）才恢复 following，避免距底 120px 时触发吸底瞬移；
    // 120px 阈值仅用于保持已在 following 态的迟滞与“回到底部”按钮显隐。
    const remainingAfterRelease = element.scrollHeight - element.scrollTop - element.clientHeight;
    const following =
      !(reading.current.kind === "holding" && reading.current.disclosure) &&
      !departed &&
      ((reading.current.kind === "following" && reading.current.target?.kind === "turnStart") ||
        (reading.current.kind === "following" && remainingAfterRelease < 120) ||
        (remainingAfterRelease <= 2 && !!previous && element.scrollTop > previous.top + 1));
    if (following && reading.current.kind !== "following")
      reading.current = changeReadingIntent(reading.current, { kind: "following" });
    if (!following && reading.current.kind === "following")
      reading.current = changeReadingIntent(reading.current, {
        kind: "holding",
        anchor: readingDom.readingAnchor(element),
      });
    // 程序化恢复 scrollTop 派发的异步 scroll 不会改变与上次记录的差值，保留既有锚点不被占位高度覆盖。
    const unchangedHoldingPosition =
      reading.current.kind === "holding" &&
      !!reading.current.anchor &&
      !!previous &&
      Math.abs(element.scrollTop - previous.top) <= 0.5;
    rememberReading({ preserveAnchor: unchangedHoldingPosition });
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
    reading.current = changeReadingIntent(reading.current, { kind: "following" });
    void historyCurrent.current.retain(reading.current.revision, null).catch(() => {});
    releaseResponseSpace();
    // Instant scrolling avoids interpreting smooth-scroll frames as a reader
    // leaving the tail. Reading navigation never submits or restores execution.
    container.current?.scrollTo({ top: container.current.scrollHeight });
    rememberReading();
    setReadingHistory(false);
    updateReading();
  };
  return {
    returnToBottom,
    container,
    responseSpace,
    activeOwner,
    reading,
    readingViewport,
    reservation,
    refreshReading,
    setReadingHistory,
    setOverflowBelow,
    readingHistory,
    overflowBelow,
    clearDisclosure,
    resumeFollowing,
    readHere,
    releaseResponseSpace,
    rememberReading,
    updateReading,
  };
}
export type ReadingPosition = ReturnType<typeof useReadingPosition>;
