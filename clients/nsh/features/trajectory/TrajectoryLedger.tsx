import {
    computed,
    effect,
    keymap,
    List,
    signal,
    Text,
    untracked,
    View,
    type ListRef,
    type ViewRef,
} from "nsh";
import { Button as RowButton } from "nsh/base";
import { Badge, Button, Tooltip } from "nsh-longbridge";
import { Icon } from "nsh-icon";
import { ChevronDown, ChevronRight } from "nsh-icon-lucide";
import {
    buildVisibleLedgerRows,
    copyTrace,
    formatTraceClockParts,
    type LedgerNodeModel,
    type LedgerRecord,
    type LedgerSubagentAttachment,
    type LedgerTurnMeta,
    type TraceData,
} from "../../../client-ts/src/index.ts";
import { traceText as t } from "../../shared/i18n";
import { duration, status, turnError, type Trajectory } from "./controller";
import { CopyButton, TraceButton } from "./TrajectoryToolbar";

type Line = { key: string; depth: number } & (
    | { type: "record"; record: LedgerRecord }
    | { type: "turn"; turn: LedgerTurnMeta }
    | { type: "agent"; agent: LedgerSubagentAttachment; open: boolean }
    | { type: "note"; text: string; error?: boolean }
    | { type: "summary"; label: string; turn: boolean; target: string }
);

// Flatten only the expanded branches so keyboard movement and the recycled native list
// use the same ordering, including rows inserted after their owning tool call.
function lines(s: Trajectory): Line[] {
    const rows: Line[] = [],
        projection = s.projection();
    if (s.sort() === "duration")
        return s
            .filtered()
            .map((record) => ({ type: "record", record, key: "record:" + record.id, depth: 0 }));
    const matches = s.matches(),
        turns = s.collapsedTurns(),
        calls = s.collapsedCalls();
    const visibleAgents = new Set<LedgerSubagentAttachment>();
    function collect(node: LedgerNodeModel): boolean {
        let visible = node.records.some((r) => matches?.has(r.id));
        for (const agent of node.childrenById.values()) {
            if (agent.nodes.map(collect).some(Boolean)) {
                visibleAgents.add(agent);
                visible = true;
            }
        }
        return visible;
    }
    if (matches) collect(projection.root);
    function append(node: LedgerNodeModel) {
        const depth = node.depth;
        const agents = [...node.childrenById.values()].filter(
            (a) => !matches || visibleAgents.has(a),
        );
        const pending = new Set(agents);
        function appendAgent(agent: LedgerSubagentAttachment) {
            if (!pending.delete(agent)) return;
            const id = agent.execution.executionId;
            const open = s.openAgents().get(id) ?? !!matches;
            rows.push({ type: "agent", key: "agent:" + id, agent, depth, open });
            if (agent.error)
                rows.push({
                    type: "note",
                    key: "error:" + id,
                    text: agent.error,
                    depth: depth + 1,
                    error: true,
                });
            if (open) agent.nodes.forEach(append);
        }
        for (const item of node.node.queue?.items ?? []) {
            if (item.status !== "pending") continue;
            const wait =
                item.queuedAtMs == null ? undefined : Math.max(0, s.now() - item.queuedAtMs);
            const input = (Array.isArray(item.input) ? item.input : [])
                .map((part: TraceData) => part.text ?? "")
                .join(" ");
            rows.push({
                type: "note",
                key: "queue:" + node.node.threadId + ":" + item.id,
                depth,
                text: t("queue") + " · " + duration(wait) + " · " + input,
            });
        }
        const grouped = new Map<string, LedgerRecord[]>();
        for (const r of node.records) {
            if (
                matches &&
                !matches.has(r.id) &&
                !r.createdChildren.some((c) =>
                    visibleAgents.has(node.childrenById.get(c.execution.executionId)!),
                )
            )
                continue;
            if (!grouped.has(r.turnKey)) grouped.set(r.turnKey, []);
            grouped.get(r.turnKey)!.push(r);
        }
        for (const turn of node.turns) {
            const records = grouped.get(turn.key) ?? [];
            const owned = agents.filter((a) => a.parentTurnId === turn.turn.id);
            if (matches && !records.length && !owned.length) continue;
            rows.push({ type: "turn", key: "turn:" + turn.key, depth, turn });
            turn.settlementKeys.forEach((text, i) =>
                rows.push({ type: "note", key: "note:" + turn.key + ":" + i, text, depth }),
            );
            for (const row of buildVisibleLedgerRows(records, projection.turnsByKey, turns, calls, {
                summarizeTurn: (steps, count) =>
                    steps + " " + t("summarySteps") + " · " + count + " " + t("summaryToolCalls"),
                summarizeAssistantTools: (count, names) =>
                    [count + " " + t("summaryToolCalls"), ...names].join(" · "),
            })) {
                if (row.type === "collapsed-summary") {
                    rows.push({
                        type: "summary",
                        key: row.key,
                        depth,
                        target: row.targetKey,
                        turn: row.kind === "turn",
                        label: row.summary,
                    });
                    continue;
                }
                rows.push({
                    type: "record",
                    key: "record:" + row.record.id,
                    depth,
                    record: row.record,
                });
                for (const child of row.record.createdChildren) {
                    const agent = node.childrenById.get(child.execution.executionId);
                    if (agent) appendAgent(agent);
                }
            }
            if (!turns.has(turn.key))
                for (const agent of owned) {
                    if (
                        !records.some((r) =>
                            r.createdChildren.some((c) => c.execution === agent.execution),
                        )
                    )
                        appendAgent(agent);
                }
            if (turn.turn.error && turn.status !== "interrupted")
                rows.push({
                    type: "note",
                    key: "failure:" + turn.key,
                    depth,
                    error: true,
                    text: turnError(turn.turn),
                });
        }
        node.unattachedChildren.forEach(appendAgent);
    }
    append(projection.root);
    return rows;
}
function Clock(p: { ms?: number; compact?: boolean }) {
    const parts = () => formatTraceClockParts(p.ms);
    return (
        <Text class="text-[11px] font-mono text-muted-foreground">
            {parts()?.hms}
            <Text class="opacity-60">{p.compact ? "" : parts()?.millis}</Text>
        </Text>
    );
}
export function TrajectoryLedger(p: { state: Trajectory }) {
    const s = p.state,
        width = signal(700),
        rows = computed(() => lines(s));
    const compact = () => width() < 560,
        narrow = () => width() < 400;
    const active = computed(() => {
        const target = s.selected();
        if (!target) return;
        return target.type === "turn"
            ? target.id
            : target.type === "request"
              ? s.projection().requestsById.get(target.id)?.turnKey
              : s.projection().recordsById.get(target.id)?.turnKey;
    });
    const toggle = (turn: boolean, id: string) =>
        (turn ? s.collapsedTurns : s.collapsedCalls).update((old) => {
            const next = new Set(old);
            if (!next.delete(id)) next.add(id);
            return next;
        });
    let list: ListRef | undefined;
    effect(() => {
        const focus = s.focus();
        if (!focus) return;
        const index = untracked(() => rows().findIndex((r) => r.key === focus.key));
        if (index >= 0) list?.scrollToIndex({ index, viewPosition: 0.5, animated: false });
    });
    function move(id: string, delta: number) {
        const items = rows();
        const index = items.findIndex((r) => r.key === "record:" + id);
        if (index < 0) return;
        for (let i = index + delta; i >= 0 && i < items.length; i += delta) {
            const row = items[i];
            if (row.type === "record") {
                // These two rows are already visible. Rebuilding the expansion maps would
                // recycle the newly focused row before the next keyboard event.
                s.selection.set({ type: "record", id: row.record.id });
                s.focus.set({ key: row.key });
                return;
            }
        }
    }
    // macOS pointer clicks do not give the row keyboard focus. Keep traversal
    // scoped to an inspected record and leave text editing and popovers alone.
    effect(() => {
        const target = s.selected();
        if (target?.type !== "record") return;
        return keymap.bind(
            { up: () => move(target.id, -1), down: () => move(target.id, 1) },
            { when: "notEditing" },
        );
    });
    function render(line: Line) {
        if (line.type === "note")
            return (
                <Text
                    class={
                        line.error
                            ? "px-3 py-1 text-xs font-mono text-destructive"
                            : "px-3 py-1 text-xs text-warning"
                    }
                >
                    {line.text}
                </Text>
            );
        if (line.type === "summary")
            return (
                <Button
                    size="xs"
                    variant="ghost"
                    class="self-start ml-5"
                    testID={"trace." + line.key}
                    onPress={() => toggle(line.turn, line.target)}
                >
                    {line.label}
                </Button>
            );
        if (line.type === "agent") {
            const a = line.agent,
                id = a.execution.executionId;
            return (
                <RowButton
                    testID={"trace.agent." + id}
                    class="flex-row items-center gap-2 py-1.5 px-2 bg-surface hover:bg-accent"
                    expanded={line.open}
                    onPress={() => s.openAgents.update((prev) => new Map(prev).set(id, !line.open))}
                >
                    <Icon
                        icon={line.open ? ChevronDown : ChevronRight}
                        size={13}
                        class="text-muted-foreground"
                    />
                    <Badge variant="outline">{t("kindSubagent")}</Badge>
                    <Text class="text-xs font-medium text-foreground flex-1 truncate">
                        {a.execution.title || id}
                    </Text>
                    <If when={!compact()}>
                        <Clock ms={a.startedAtMs} />
                    </If>
                    <Badge
                        variant={
                            a.error || a.execution.status === "failed" ? "destructive" : "secondary"
                        }
                    >
                        {status(a.execution.status)}
                    </Badge>
                    <If when={!narrow()}>
                        <Text class="text-xs text-muted-foreground">{duration(a.spanMs)}</Text>
                    </If>
                </RowButton>
            );
        }
        if (line.type === "turn") {
            const m = line.turn,
                collapsed = () => s.collapsedTurns().has(m.key);
            return (
                <View
                    class="flex-row items-center gap-1 bg-surface border-y border-border px-1 py-1"
                    classList={{ "bg-ring/10": active() === m.key }}
                >
                    <Button
                        variant="ghost"
                        size="xs"
                        testID={"trace.turn." + m.key}
                        onPress={() => s.selection.set({ type: "turn", id: m.key })}
                    >
                        {(narrow() ? "" : t("turn") + " ") + "#" + m.turnNumber}
                    </Button>
                    <Text
                        class={
                            m.status === "failed"
                                ? "text-xs text-destructive"
                                : "text-xs text-muted-foreground"
                        }
                    >
                        {status(m.status)}
                    </Text>
                    <If when={!narrow()}>
                        <Clock ms={m.startedAtMs} compact={compact()} />
                    </If>
                    <Text class="text-xs text-muted-foreground">
                        {m.durationMs != null ? duration(m.durationMs) : ""}
                    </Text>
                    <Text class="flex-1 min-w-0 truncate text-[11px] text-muted-foreground">
                        {m.modelId ?? ""}
                    </Text>
                    <If when={!compact() || m.errorCount > 0}>
                        <Text
                            class={
                                m.errorCount
                                    ? "text-xs text-destructive"
                                    : "text-xs text-muted-foreground"
                            }
                        >
                            {(compact() ? "!" : t("errors") + " ") + m.errorCount}
                        </Text>
                    </If>
                    <If when={m.retryCount > 0}>
                        <Text class="text-xs text-warning">
                            {(narrow() ? "" : t("retries") + " ") + m.retryCount}
                        </Text>
                    </If>
                    <TraceButton
                        id={"collapse." + m.key}
                        label={t(collapsed() ? "expandTurn" : "collapseTurn")}
                        icon={collapsed() ? ChevronRight : ChevronDown}
                        press={() => toggle(true, m.key)}
                    />
                    <CopyButton
                        id={"copy." + m.key}
                        noun={t("copyTurn")}
                        text={() =>
                            copyTrace(
                                m.node,
                                s.tree().title,
                                m.turn.id,
                                s.error() ? [s.error()] : [],
                            )
                        }
                    />
                </View>
            );
        }
        const r = line.record,
            req = r.requestBoundary,
            selected = () => s.selected()?.type === "record" && s.selected()?.id === r.id;
        const text = r.toolName
            ? [r.toolName, r.toolArgsPreview, r.toolResultPreview ? "→ " + r.toolResultPreview : ""]
                  .filter(Boolean)
                  .join(" ")
            : r.displayText || "—";
        const badge =
            r.kind === "assistant"
                ? "bg-ring/10 text-ring"
                : r.toolName
                  ? "bg-warning/10 text-warning"
                  : "bg-success/10 text-success";
        let ref: ViewRef | undefined;
        effect(() => {
            if (s.focus()?.key === line.key) ref?.focus();
        });
        return (
            <View
                class="flex-row items-center min-w-0 border-l-2 border-transparent hover:bg-nav-hover"
                classList={{
                    "bg-ring/10 border-ring": selected(),
                    "border-ring/30": !selected() && active() === r.turnKey,
                    "opacity-40": !!s.focusIds() && !s.focusIds()?.has(r.id),
                }}
            >
                <View class={compact() ? "w-6 items-center" : "w-16 items-center"}>
                    {req ? (
                        <RowButton
                            testID={"trace.request." + req.number}
                            class="flex-row items-center gap-1 h-7 px-1 hover:bg-accent rounded-sm"
                            accessibilityLabel={t("requestNumber") + " #" + req.number}
                            tooltip={<Tooltip>{t("requestNumber") + " #" + req.number}</Tooltip>}
                            onPress={() => s.selection.set({ type: "request", id: req.id })}
                        >
                            <View
                                class={
                                    s.selected()?.id === req.id
                                        ? "w-2 h-2 rounded-full bg-ring"
                                        : "w-2 h-2 rounded-full border border-ring"
                                }
                            />
                            <If when={!compact()}>
                                <Text class="text-[10px] text-muted-foreground">
                                    {t("requestNumber") + " #" + req.number}
                                </Text>
                            </If>
                        </RowButton>
                    ) : null}
                </View>
                <View
                    role="button"
                    focusable
                    ref={(v) => {
                        ref = v;
                    }}
                    testID={"trace.row." + r.id}
                    class="flex-1 min-w-0 flex-row items-center gap-2 h-[31px] pr-2 focus:bg-nav-selected"
                    accessibilityLabel={r.kind.toUpperCase() + " " + text}
                    onPress={(e) => {
                        if (e.clickCount > 1 && s.sort() !== "duration") {
                            if (s.collapsedTurns().has(r.turnKey)) toggle(true, r.turnKey);
                            else if (r.childToolRecordIds.length) toggle(false, r.id);
                            else if (r.turnStart) toggle(true, r.turnKey);
                            return;
                        }
                        ref?.focus();
                        if (s.focusIds() && !s.focusIds()?.has(r.id)) s.range.set(null);
                        s.selection.set({ type: "record", id: r.id });
                    }}
                >
                    <Text
                        class={
                            "text-[10px] font-semibold text-center rounded-sm py-0.5 " +
                            badge +
                            (narrow() ? " w-5" : " w-[72px]")
                        }
                    >
                        {(narrow() ? r.kind.slice(0, 1) : r.kind).toUpperCase()}
                    </Text>
                    <Text
                        class="text-xs flex-1 min-w-0 truncate text-foreground"
                        classList={{
                            "text-destructive": r.isError,
                            "text-muted-foreground": r.isQuiet,
                        }}
                    >
                        {text}
                    </Text>
                    <If when={r.childToolRecordIds.length > 0 && s.sort() !== "duration"}>
                        <Icon
                            icon={s.collapsedCalls().has(r.id) ? ChevronRight : ChevronDown}
                            size={12}
                            class="text-muted-foreground"
                        />
                    </If>
                    <If when={!narrow() && r.startedAtMs != null}>
                        <Clock ms={r.startedAtMs} compact={compact()} />
                    </If>
                    <Text class="text-[11px] text-muted-foreground text-right w-14">
                        {r.isRunning
                            ? t("running")
                            : r.durationMs == null
                              ? ""
                              : duration(r.durationMs)}
                    </Text>
                </View>
            </View>
        );
    }
    return (
        <List
            class="flex-1 min-h-0"
            testID="trace.ledger"
            ref={(v) => {
                list = v;
            }}
            each={rows()}
            keyExtractor={(r) => r.key}
            estimatedItemSize={33}
            onLayout={(e) => width.set(e.bounds.size.width)}
        >
            {(row) => (
                <View
                    class={
                        row().depth === 0
                            ? "w-full"
                            : row().depth === 1
                              ? "pl-4 border-l border-border"
                              : "pl-8 border-l border-border"
                    }
                >
                    {() => render(row())}
                </View>
            )}
        </List>
    );
}
