import { computed, signal, Text, View, type Point } from "nsh";
import { Tooltip } from "nsh-longbridge";
import {
    formatTraceClockParts,
    type LedgerRecord,
    type TimelineSpan,
    type TrajectoryTimeRange,
} from "../../../client-ts/src/index.ts";
import { traceText as t } from "../../shared/i18n";
import { duration, type Trajectory } from "./controller";

const laneHeight = 18;
const clamp = (n: number, min = 0, max = 1) => Math.max(min, Math.min(max, n));
function hint(record: LedgerRecord) {
    const time = (ms: number) => {
        const parts = formatTraceClockParts(ms);
        return parts ? parts.hms + parts.millis : "";
    };
    const start = record.startedAtMs;
    const end =
        record.completedAtMs ??
        (start != null && record.durationMs != null ? start + record.durationMs : undefined);
    return [
        record.kind.toUpperCase(),
        record.toolName,
        start != null ? time(start) + (end != null ? " → " + time(end) : "") : "",
        record.durationMs != null ? duration(record.durationMs) : "",
        record.firstContentMs != null && record.durationMs != null
            ? "TTFT " +
              duration(record.firstContentMs) +
              " · " +
              t("generated") +
              " " +
              duration(Math.max(0, record.durationMs - record.firstContentMs))
            : "",
    ]
        .filter(Boolean)
        .join(" · ");
}

type Mark = { id: string; left: number; width: number; top: number; height: number; color: string };
export function TrajectoryTimeline(p: { state: Trajectory }) {
    const s = p.state,
        width = signal(1),
        zoom = signal({ left: 0, size: 1 });
    const hover = signal<string | undefined>(undefined),
        draft = signal<TrajectoryTimeRange | null>(null);
    let anchor: { x: number; time: number; span?: TimelineSpan; double: boolean } | undefined;
    let pan: number | undefined;
    const domain = computed(() => {
        const model = s.timeline(),
            total = model ? model.end - model.start : 1;
        return {
            start: (model?.start ?? 0) + zoom().left * total,
            size: zoom().size * total,
            total,
        };
    });
    const time = (x: number) => domain().start + clamp(x / width()) * domain().size;
    function spanAt(pos: Point) {
        const at = time(pos.x),
            lane = Math.floor(pos.y / laneHeight);
        return s
            .timeline()
            ?.spans.findLast(
                (span) =>
                    span.lane === lane &&
                    span.start <= at &&
                    Math.max(span.end, span.start + (2 * domain().size) / width()) >= at,
            );
    }
    const shift = (by: number) =>
        zoom.update((z) => ({ ...z, left: clamp(z.left + by * z.size, 0, 1 - z.size) }));
    function move(pos: Point, right: boolean) {
        if (right) {
            if (pan != null) shift((pan - pos.x) / width());
            pan = pos.x;
            return;
        }
        pan = undefined;
        if (!anchor) {
            hover.set(spanAt(pos)?.recordId);
            return;
        }
        const edge = Math.min(32, width() * 0.08);
        if (pos.x < edge || pos.x > width() - edge) shift(pos.x < edge ? -0.025 : 0.025);
        const a = anchor.time,
            b = time(pos.x);
        draft.set({ start: Math.min(a, b), end: Math.max(a, b) });
    }
    function finish(x: number) {
        const model = s.timeline(),
            start = anchor;
        anchor = undefined;
        draft.set(null);
        pan = undefined;
        if (!model || !start) return;
        const click = Math.abs(x - start.x) < 3;
        if (start.double) {
            s.range.set(null);
            zoom.set({ left: 0, size: 1 });
            return;
        }
        if (click && start.span) {
            s.range.set(null);
            s.reveal(start.span.recordId);
            return;
        }
        const a = start.time,
            b = time(x);
        const length = Math.max(
            Math.abs(a - b),
            Math.min(domain().size, domain().total / model.spans.length),
        );
        const left = clamp((a + b - length) / 2, model.start, model.end - length);
        s.range.set({ start: left, end: left + length });
        if (click) {
            const distance = (r: TimelineSpan) => Math.max(r.start - a, a - r.end, 0);
            s.reveal(
                model.spans.reduce((c, r) => (distance(r) < distance(c) ? r : c)).recordId,
                false,
            );
        }
    }
    const marks = computed(() => {
        const result: Mark[] = [],
            model = s.timeline();
        if (!model) return result;
        const px = (v: number) => ((v - domain().start) / domain().size) * width();
        const add = (id: string, a: number, b: number, color: string, lane?: number) => {
            if (px(b) < 0 || px(a) > width()) return;
            result.push({
                id,
                left: px(a),
                width: Math.max(lane == null ? 1 : 2, px(b) - px(a) - (lane == null ? 0 : 1)),
                height: lane == null ? laneHeight * 3 : 12,
                top: lane == null ? 0 : lane * laneHeight + 3,
                color,
            });
        };
        for (const b of model.turnBoundaries)
            add("boundary." + b.turnKey, b.time, b.time, "bg-muted-foreground/30");
        for (const span of model.spans) {
            const split = span.start + (span.end - span.start) * (span.ttftFraction ?? 0);
            const dim = s.matches() && !s.matches()?.has(span.recordId) ? " opacity-30" : "";
            const selected = s.selected()?.id === span.recordId ? " border border-foreground" : "";
            const color = span.isError
                ? "bg-destructive"
                : ["bg-success", "bg-ring", "bg-warning"][span.lane];
            if (span.ttftFraction != null)
                add("ttft." + span.recordId, span.start, split, "bg-ring/40" + dim, span.lane);
            add("span." + span.recordId, split, span.end, color + dim + selected, span.lane);
        }
        const range = draft() ?? s.range();
        if (range) add("brush", range.start, range.end, "bg-ring/20 border-x border-ring");
        return result;
    });
    const hovered = computed(() => s.projection().recordsById.get(hover() ?? ""));
    return (
        <View
            class="flex-row border-b border-border bg-surface py-1"
            accessibilityLabel={t("timelineAria")}
        >
            <View class="w-14 border-r border-border pr-2 items-end">
                <Each of={["laneInput", "laneModel", "laneTools"] as const}>
                    {(key, i) => (
                        <Text
                            testID={"trace.lane." + i()}
                            class="h-[18px] text-[11px] text-muted-foreground"
                        >
                            {t(key())}
                        </Text>
                    )}
                </Each>
            </View>
            <View
                testID="trace.track"
                class="relative flex-1 min-w-0 h-[54px] overflow-hidden"
                accessibilityLabel={t("timelineOverviewAria")}
                onLayout={(e) => width.set(Math.max(1, e.bounds.size.width))}
                tooltip={
                    <Tooltip disabled={!hovered()}>{hovered() ? hint(hovered()!) : ""}</Tooltip>
                }
                onPressDown={(e) => {
                    anchor = {
                        x: e.position.x,
                        time: time(e.position.x),
                        span: spanAt(e.position),
                        double: e.clickCount > 1,
                    };
                }}
                onPress={(e) => finish(e.position.x)}
                onPressUp={(e) => finish(e.position.x)}
                onMouseUp={(e) => finish(e.position.x)}
                onMouseMove={(e) => move(e.position, e.pressedButton === "right")}
                onMouseLeave={() => {
                    hover.set(undefined);
                    pan = undefined;
                }}
                onWheel={(e) => {
                    if (Math.abs(e.delta.x) > Math.abs(e.delta.y)) {
                        shift(e.delta.x / width());
                        return;
                    }
                    const z = zoom(),
                        min = Math.min(1, 4 / (s.timeline()?.spans.length || 1));
                    const size = clamp(
                        z.size * Math.exp(e.delta.y * (e.deltaMode === "lines" ? 0.1 : 0.003)),
                        min,
                        1,
                    );
                    zoom.set({
                        size,
                        left: clamp(
                            z.left + (z.size - size) * clamp(e.position.x / width()),
                            0,
                            1 - size,
                        ),
                    });
                }}
            >
                <Each of={marks()} key={(m) => m.id}>
                    {(m) => (
                        <View
                            testID={"trace." + m().id}
                            style={{
                                position: "absolute",
                                pointerEvents: "none",
                                left: m().left,
                                width: m().width,
                                height: m().height,
                                top: m().top,
                            }}
                        >
                            <View class={"flex-1 rounded-sm " + m().color} />
                        </View>
                    )}
                </Each>
                <If when={!s.timeline() && !s.loading()}>
                    <Text class="text-xs text-muted-foreground p-3">{t("timelineEmpty")}</Text>
                </If>
            </View>
        </View>
    );
}
