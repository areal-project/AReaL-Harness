import { TitleTooltip } from "@areal/ui-web";
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { useI18n } from "../i18n/IntlProvider.js";
import { formatTraceDuration } from "../ModelTrajectoryHelpers.js";
import {
  deriveTimelineModel,
  type LedgerRecord,
  type LedgerRecordKind,
  type TrajectoryTimelineMode,
  type TrajectoryTimeRange,
} from "./ledger-model.js";

const MINIMUM_DRAG_PX = 3;
const MINIMUM_ZOOM_OPERATIONS = 4;
const EDGE_PAN_ZONE_FRACTION = 0.08;
const EDGE_PAN_STEP_FRACTION = 0.025;
const MAXIMUM_EDGE_PAN_PX = 32;

type FractionRange = { start: number; end: number };
type HoverPoint = { fraction: number; recordId: string | null };
type PanGesture = {
  anchorClientX: number;
  anchorStart: number;
  moved: boolean;
  pannable: boolean;
  pointerId: number;
};

function orderedRange(left: number, right: number): FractionRange {
  return left <= right ? { start: left, end: right } : { start: right, end: left };
}

function clampFraction(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function centeredRange(
  center: number,
  width: number,
  minimum: number,
  maximum: number,
): FractionRange {
  const clampedWidth = Math.min(maximum - minimum, Math.max(0, width));
  const start = Math.min(Math.max(center - clampedWidth / 2, minimum), maximum - clampedWidth);
  return { start, end: start + clampedWidth };
}

function rangeFraction(
  range: TrajectoryTimeRange,
  start: number,
  duration: number,
  minimum: number,
  maximum: number,
): FractionRange {
  const bounded = orderedRange(
    Math.min(maximum, Math.max(minimum, range.start)),
    Math.min(maximum, Math.max(minimum, range.end)),
  );
  return {
    start: (bounded.start - start) / duration,
    end: (bounded.end - start) / duration,
  };
}

function formatClockTime(timestamp: number, locale: string): string {
  return new Date(timestamp).toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
  });
}

export type TrajectoryTimelineProps = {
  records: readonly LedgerRecord[];
  mode: TrajectoryTimelineMode;
  range: TrajectoryTimeRange | null;
  selectedRecordId: string | null;
  searchMatchIds: ReadonlySet<string> | null;
  loading?: boolean;
  onRangeChange: (range: TrajectoryTimeRange | null) => void;
  onRecordSelect: (recordId: string) => void;
  onRecordFocus: (recordId: string) => void;
};

export const TrajectoryTimeline = memo(function TrajectoryTimeline({
  records,
  mode,
  range,
  selectedRecordId,
  searchMatchIds,
  loading = false,
  onRangeChange,
  onRecordSelect,
  onRecordFocus,
}: TrajectoryTimelineProps) {
  const { t, locale } = useI18n();
  const model = useMemo(() => deriveTimelineModel(records, mode), [mode, records]);
  const recordById = useMemo(
    () => new Map(records.map((record) => [record.id, record])),
    [records],
  );
  const rootRef = useRef<HTMLElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    anchorTime: number;
    anchorClientX: number;
    recordId: string | null;
  } | null>(null);
  const panRef = useRef<PanGesture | null>(null);

  const [draft, setDraft] = useState<TrajectoryTimeRange | null>(null);
  const [hover, setHover] = useState<HoverPoint | null>(null);
  const [panning, setPanning] = useState(false);
  const [viewport, setViewport] = useState<TrajectoryTimeRange | null>(null);
  const [animateViewport, setAnimateViewport] = useState(false);

  const kindLabel = (kind: LedgerRecordKind): string => {
    switch (kind) {
      case "system":
        return t("trace.kindSystem");
      case "user":
        return t("trace.kindUser");
      case "context":
        return t("trace.kindContext");
      case "assistant":
        return t("trace.kindAssistant");
      case "tool":
        return t("trace.kindTool");
      case "subtool":
        return t("trace.kindSubtool");
    }
  };

  const tooltipForRecord = (record: LedgerRecord | undefined): string => {
    if (!record) return "";
    const parts: string[] = [kindLabel(record.kind)];
    if (record.toolName) parts[0] = `${parts[0]} · ${record.toolName}`;
    if (record.startedAtMs != null) {
      const startText = formatClockTime(record.startedAtMs, locale);
      const endMs =
        record.completedAtMs ??
        (record.durationMs != null ? record.startedAtMs + record.durationMs : undefined);
      if (endMs != null) {
        parts.push(`${startText} → ${formatClockTime(endMs, locale)}`);
      } else {
        parts.push(startText);
      }
    }
    const timingParts: string[] = [];
    if (record.durationMs != null) {
      timingParts.push(
        `${t("trace.timelineTotal")} ${formatTraceDuration(record.durationMs, locale, t("trace.unrecorded"))}`,
      );
    }
    if (record.kind === "assistant" && record.firstContentMs != null && record.durationMs != null) {
      const genMs = Math.max(0, record.durationMs - record.firstContentMs);
      timingParts.push(
        `TTFT ${formatTraceDuration(record.firstContentMs, locale, t("trace.unrecorded"))} · ${t("trace.generated")} ${formatTraceDuration(genMs, locale, t("trace.unrecorded"))}`,
      );
    }
    if (timingParts.length) parts.push(timingParts.join(" · "));
    return parts.join(" — ");
  };

  useEffect(() => {
    if (model && range && (range.end < model.start || range.start > model.end)) {
      onRangeChange(null);
    }
  }, [model, onRangeChange, range]);

  useEffect(() => {
    if (!model) return;
    setAnimateViewport(false);
    setViewport((current) =>
      current && (current.end < model.start || current.start > model.end) ? null : current,
    );
  }, [model]);

  useEffect(() => {
    if (!model || !selectedRecordId) return;
    const selectedSpan = model.spans.find((span) => span.recordId === selectedRecordId);
    if (!selectedSpan) return;
    setAnimateViewport(true);
    setViewport((current) => {
      if (!current) return current;
      if (selectedSpan.end > current.start && selectedSpan.start < current.end) return current;
      const duration = Math.max(1, current.end - current.start);
      const desiredStart =
        selectedSpan.end <= current.start ? selectedSpan.start : selectedSpan.end - duration;
      const nextStart = Math.min(
        Math.max(desiredStart, model.start),
        Math.max(model.start, model.end - duration),
      );
      if (nextStart === current.start) return current;
      return { start: nextStart, end: nextStart + duration };
    });
  }, [model, selectedRecordId]);

  const fullDuration = Math.max(1, (model?.end ?? 0) - (model?.start ?? 0));
  const viewportDuration = Math.min(
    fullDuration,
    Math.max(1, (viewport?.end ?? 0) - (viewport?.start ?? 0)),
  );
  const viewportStart =
    !model || !viewport
      ? (model?.start ?? 0)
      : Math.min(Math.max(viewport.start, model.start), model.end - viewportDuration);
  const domainDuration = viewport ? viewportDuration : fullDuration;
  const domainStart = viewport ? viewportStart : (model?.start ?? 0);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onWheel = (event: globalThis.WheelEvent): void => {
      if (!model) return;
      const track = trackRef.current;
      if (!track) return;
      event.preventDefault();
      setAnimateViewport(false);
      const rect = track.getBoundingClientRect();
      const anchorFraction = clampFraction((event.clientX - rect.left) / Math.max(1, rect.width));
      const nextDuration = Math.min(
        fullDuration,
        Math.max(
          Math.min(mode === "sequence" ? MINIMUM_ZOOM_OPERATIONS : 20, fullDuration),
          domainDuration * Math.exp(event.deltaY * 0.0015),
        ),
      );
      if (nextDuration >= fullDuration * 0.999) {
        setViewport(null);
        return;
      }
      const anchorTime = domainStart + anchorFraction * domainDuration;
      const nextStart = Math.min(
        Math.max(anchorTime - anchorFraction * nextDuration, model.start),
        model.end - nextDuration,
      );
      setViewport({ start: nextStart, end: nextStart + nextDuration });
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => root.removeEventListener("wheel", onWheel);
  }, [domainDuration, domainStart, fullDuration, mode, model]);

  if (!model) {
    return (
      <section ref={rootRef} className="trajectory-timeline" aria-label={t("trace.timelineAria")}>
        <div className="trajectory-timeline-plot">
          <div className="trajectory-timeline-labels" aria-hidden="true">
            <span>{t("trace.laneInput")}</span>
            <span>{t("trace.laneModel")}</span>
            <span>{t("trace.laneTools")}</span>
          </div>
          <div className="trajectory-timeline-track">
            {!loading && (
              <span className="trajectory-timeline-empty">{t("trace.timelineEmpty")}</span>
            )}
          </div>
        </div>
      </section>
    );
  }

  const projectedDomainStyle = {
    "--trajectory-domain-left": `${(-(domainStart - model.start) / domainDuration) * 100}%`,
    "--trajectory-domain-width": `${(fullDuration / domainDuration) * 100}%`,
  } as CSSProperties;

  const committed = range
    ? rangeFraction(range, domainStart, domainDuration, model.start, model.end)
    : null;
  const draftFraction = draft
    ? rangeFraction(draft, domainStart, domainDuration, model.start, model.end)
    : null;
  const visibleRange = draftFraction ?? committed;
  const activeRange = draft ?? range;
  const minimumSelectionDuration = Math.min(domainDuration, fullDuration / model.spans.length);

  const fractionAt = (event: PointerEvent<HTMLDivElement>): number => {
    const rect = event.currentTarget.getBoundingClientRect();
    return clampFraction((event.clientX - rect.left) / Math.max(1, rect.width));
  };

  const recordIdAt = (event: PointerEvent<HTMLDivElement>): string | null => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    return (
      target?.closest<HTMLElement>("[data-timeline-record-id]")?.dataset.timelineRecordId ?? null
    );
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button === 2) {
      panRef.current = {
        anchorClientX: event.clientX,
        anchorStart: domainStart,
        moved: false,
        pannable: viewport !== null,
        pointerId: event.pointerId,
      };
      if (viewport !== null) setAnimateViewport(false);
      setPanning(true);
      event.currentTarget.setPointerCapture?.(event.pointerId);
      return;
    }
    if (event.button !== 0) return;
    const anchor = fractionAt(event);
    const anchorTime = domainStart + anchor * domainDuration;
    const recordId = recordIdAt(event);
    setHover({ fraction: anchor, recordId });
    dragRef.current = {
      pointerId: event.pointerId,
      anchorTime,
      anchorClientX: event.clientX,
      recordId,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDraft({ start: anchorTime, end: anchorTime });
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const fraction = fractionAt(event);
    setHover({ fraction, recordId: recordIdAt(event) });

    const pan = panRef.current;
    if (pan && pan.pointerId === event.pointerId) {
      if (Math.abs(event.clientX - pan.anchorClientX) >= MINIMUM_DRAG_PX) pan.moved = true;
      if (!pan.pannable) return;
      const delta = (event.clientX - pan.anchorClientX) / Math.max(1, rect.width);
      const nextStart = Math.min(
        Math.max(pan.anchorStart - delta * domainDuration, model.start),
        model.end - domainDuration,
      );
      setViewport({ start: nextStart, end: nextStart + domainDuration });
      return;
    }

    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    let nextDomainStart = domainStart;
    if (viewport !== null) {
      const localX = event.clientX - rect.left;
      const edgeWidth = Math.min(
        MAXIMUM_EDGE_PAN_PX,
        Math.max(1, rect.width * EDGE_PAN_ZONE_FRACTION),
      );
      const direction = localX < edgeWidth ? -1 : localX > rect.width - edgeWidth ? 1 : 0;
      if (direction !== 0) {
        const edgeDistance = direction < 0 ? edgeWidth - localX : localX - (rect.width - edgeWidth);
        const strength = clampFraction(edgeDistance / edgeWidth);
        const desiredStart =
          domainStart +
          direction * domainDuration * EDGE_PAN_STEP_FRACTION * Math.max(0.2, strength);
        nextDomainStart = Math.min(Math.max(desiredStart, model.start), model.end - domainDuration);
        if (nextDomainStart !== domainStart) {
          setAnimateViewport(false);
          setViewport({ start: nextDomainStart, end: nextDomainStart + domainDuration });
        }
      }
    }
    const pointTime = nextDomainStart + fraction * domainDuration;
    setDraft(orderedRange(drag.anchorTime, pointTime));
  };

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    if (pan && pan.pointerId === event.pointerId) {
      const moved = pan.moved || Math.abs(event.clientX - pan.anchorClientX) >= MINIMUM_DRAG_PX;
      panRef.current = null;
      setPanning(false);
      if (!moved) onRangeChange(null);
      return;
    }

    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const pointFraction = fractionAt(event);
    const pointTime = domainStart + pointFraction * domainDuration;
    const selected = orderedRange(drag.anchorTime, pointTime);
    setHover({ fraction: pointFraction, recordId: recordIdAt(event) });
    dragRef.current = null;
    setDraft(null);

    const isClick = Math.abs(event.clientX - drag.anchorClientX) < MINIMUM_DRAG_PX;
    const clickedSpan =
      isClick && drag.recordId
        ? model.spans.find((span) => span.recordId === drag.recordId)
        : undefined;
    if (clickedSpan) {
      onRangeChange(null);
      onRecordSelect(clickedSpan.recordId);
      return;
    }

    const committedRange =
      selected.end - selected.start < minimumSelectionDuration
        ? centeredRange(
            isClick ? selected.start : (selected.start + selected.end) / 2,
            minimumSelectionDuration,
            model.start,
            model.end,
          )
        : selected;
    onRangeChange(committedRange);

    if (isClick && model.spans.length > 0) {
      const point = selected.start;
      const nearest = model.spans.reduce((candidate, span) => {
        const candidateDist =
          point < candidate.start
            ? candidate.start - point
            : point > candidate.end
              ? point - candidate.end
              : 0;
        const spanDist =
          point < span.start ? span.start - point : point > span.end ? point - span.end : 0;
        return spanDist < candidateDist ? span : candidate;
      });
      onRecordFocus(nearest.recordId);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && range !== null) {
      event.preventDefault();
      onRangeChange(null);
    }
  };

  const onPointerCancel = () => {
    dragRef.current = null;
    panRef.current = null;
    setDraft(null);
    setHover(null);
    setPanning(false);
  };

  return (
    <section ref={rootRef} className="trajectory-timeline" aria-label={t("trace.timelineAria")}>
      <div className="trajectory-timeline-plot">
        <div className="trajectory-timeline-labels" aria-hidden="true">
          <span>{t("trace.laneInput")}</span>
          <span>{t("trace.laneModel")}</span>
          <span>{t("trace.laneTools")}</span>
        </div>
        <div
          ref={trackRef}
          className="trajectory-timeline-track"
          role="application"
          data-panning={panning || undefined}
          aria-label={t("trace.timelineOverviewAria")}
          tabIndex={0}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerCancel}
          onPointerLeave={() => {
            if (!dragRef.current && !panRef.current) setHover(null);
          }}
          onDoubleClick={(event) => {
            event.preventDefault();
            onRangeChange(null);
          }}
          onContextMenu={(event) => event.preventDefault()}
        >
          {hover && hover.recordId === null && draft === null && (
            <div
              className="trajectory-timeline-hover-line"
              aria-hidden="true"
              style={{ "--trajectory-hover-left": `${hover.fraction * 100}%` } as CSSProperties}
            />
          )}
          {visibleRange && (
            <>
              <div
                className="trajectory-timeline-selection"
                data-dragging={draft ? "true" : undefined}
                aria-hidden="true"
                style={
                  {
                    "--trajectory-selection-left": `${visibleRange.start * 100}%`,
                    "--trajectory-selection-width": `${(visibleRange.end - visibleRange.start) * 100}%`,
                  } as CSSProperties
                }
              />
              <div
                className="trajectory-timeline-selection-edges"
                data-dragging={draft ? "true" : undefined}
                aria-hidden="true"
                style={
                  {
                    "--trajectory-selection-left": `${visibleRange.start * 100}%`,
                    "--trajectory-selection-width": `${(visibleRange.end - visibleRange.start) * 100}%`,
                  } as CSSProperties
                }
              />
            </>
          )}
          <div
            className="trajectory-timeline-boundaries"
            data-animate-viewport={animateViewport || undefined}
            aria-hidden="true"
            style={projectedDomainStyle}
          >
            {model.turnBoundaries
              .filter(
                (boundary) =>
                  boundary.time > model.start &&
                  boundary.time >= domainStart &&
                  boundary.time <= domainStart + domainDuration,
              )
              .map((boundary, boundaryIndex) => (
                <span
                  key={`${boundary.turnKey}:${boundary.time}:${boundaryIndex}`}
                  className="trajectory-timeline-boundary"
                  style={
                    {
                      "--trajectory-turn-left": `${((boundary.time - model.start) / fullDuration) * 100}%`,
                    } as CSSProperties
                  }
                />
              ))}
          </div>
          <div
            className="trajectory-timeline-lanes"
            data-animate-viewport={animateViewport || undefined}
            style={projectedDomainStyle}
          >
            {model.spans
              .filter(
                (span) =>
                  span.recordId === selectedRecordId ||
                  (span.end >= domainStart && span.start <= domainStart + domainDuration),
              )
              .map((span) => {
                const leftPercent = ((span.start - model.start) / fullDuration) * 100;
                const widthPercent = ((span.end - span.start) / fullDuration) * 100;
                const record = recordById.get(span.recordId);
                return (
                  <TitleTooltip key={span.recordId} title={tooltipForRecord(record)}>
                    <span
                      className="trajectory-timeline-span"
                      data-timeline-span={span.kind}
                      data-timeline-record-id={span.recordId}
                      data-assistant-timing={span.ttftFraction != null ? "true" : undefined}
                      data-error={span.isError || undefined}
                      data-running={span.isRunning || undefined}
                      data-current={span.recordId === selectedRecordId || undefined}
                      data-hovered={hover?.recordId === span.recordId || undefined}
                      data-search-match={
                        searchMatchIds === null
                          ? undefined
                          : searchMatchIds.has(span.recordId)
                            ? "true"
                            : "false"
                      }
                      data-selected={
                        activeRange === null
                          ? undefined
                          : span.start <= activeRange.end && span.end >= activeRange.start
                            ? "true"
                            : "false"
                      }
                      style={
                        {
                          "--trajectory-span-left": `${leftPercent}%`,
                          "--trajectory-span-width": `${widthPercent}%`,
                          "--trajectory-span-gap": `clamp(1px, ${widthPercent * 0.08}%, 2px)`,
                          "--trajectory-span-lane": span.lane,
                          ...(span.ttftFraction != null
                            ? { "--trajectory-assistant-ttft": `${span.ttftFraction * 100}%` }
                            : {}),
                        } as CSSProperties
                      }
                    />
                  </TitleTooltip>
                );
              })}
          </div>
        </div>
      </div>
    </section>
  );
});
