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
  const rememberReading = () => {
    const element = container.current;
    if (
      !element ||
      !activeOwner.current ||
      reading.current.kind === "restoring" ||
      reading.current.kind === "blocked"
    )
      return;
    const pendingTurnStart = readingViews.get(activeOwner.current)?.pendingTurnStart;
    readingViews.delete(activeOwner.current);
    readingViews.set(activeOwner.current, {
      pendingTurnStart,
      top: element.scrollTop,
      following: reading.current.kind === "following",
      atTail: element.scrollHeight - element.scrollTop - element.clientHeight <= 1,
      responseSpace: reservation.current && { ...reservation.current },
      anchor: reading.current.kind === "following" ? undefined : readingDom.readingAnchor(element),
    });
    const anchor = readingViews.get(activeOwner.current)?.anchor;
    const identity = JSON.stringify([
      historyCurrent.current.generation,
      anchor?.turnId,
      anchor?.itemId,
    ]);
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
    const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
    // Scrollbar, keyboard and turn navigation can leave the tail without a
    // wheel event. Release only on departure, not on layout-driven growth.
    const departed =
      !!reservation.current && !!previous && remaining > 1 && element.scrollTop < previous.top - 1;
    if (departed) releaseResponseSpace();
    // Releasing space can clamp this same navigation frame to the new tail.
    // Preserve its departure intent instead of immediately resuming following.
    const following =
      !(reading.current.kind === "holding" && reading.current.disclosure) &&
      !departed &&
      ((reading.current.kind === "following" && reading.current.target?.kind === "turnStart") ||
        (element.scrollHeight - element.scrollTop - element.clientHeight < 120 &&
          (reading.current.kind === "following" ||
            (!!previous && element.scrollTop > previous.top + 1))));
    if (following && reading.current.kind !== "following")
      reading.current = changeReadingIntent(reading.current, { kind: "following" });
    if (!following && reading.current.kind === "following")
      reading.current = changeReadingIntent(reading.current, {
        kind: "holding",
        anchor: readingDom.readingAnchor(element),
      });
    rememberReading();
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
    readHere,
    releaseResponseSpace,
    rememberReading,
    updateReading,
  };
}
export type ReadingPosition = ReturnType<typeof useReadingPosition>;
