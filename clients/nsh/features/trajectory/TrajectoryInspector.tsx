import { cleanup, colorScheme, computed, linkedSignal, signal, Text, View } from "nsh";
import { Collapsible, TextView } from "nsh/base";
import {
    Badge,
    Button,
    Input,
    ScrollArea,
    Separator,
    Tabs,
    TabsContent,
    TabsList,
    TabsTrigger,
} from "nsh-longbridge";
import { ChevronDown, ChevronRight, X } from "nsh-icon-lucide";
import { MarkdownDocument } from "../../shared/markdownRuntime";
import { markdownViewStyles } from "../../ui-kit/design";
import { traceText as t, type TraceMessage } from "../../shared/i18n";
import {
    copyTrace,
    formatTraceExactTime,
    splitHighlightSegments,
    type LedgerRecord,
    type LedgerRequestBoundary,
    type LedgerTurnMeta,
} from "../../../client-ts/src/index.ts";
import { duration, errorMessage, status, turnError, type Trajectory } from "./controller";
import { TrajectoryJsonTree } from "./TrajectoryJsonTree";
import { CopyButton, TraceButton } from "./TrajectoryToolbar";

const labels = {
    summary: "tabSummary",
    payload: "tabPayload",
    result: "tabResult",
    preview: "tabPreview",
    raw: "tabRaw",
    usage: "tabUsage",
    timing: "tabTiming",
} as const;
type Tab = keyof typeof labels;
function tabsFor(r?: LedgerRecord, request?: LedgerRequestBoundary): Tab[] {
    if (!r) return request ? ["summary", "usage", "timing"] : ["summary"];
    const tabs: Tab[] = ["summary"];
    if (r.kind === "tool" || r.kind === "subtool") {
        if (r.toolArgsRaw) tabs.push("payload");
        if (r.toolResultRaw || r.rawResultUri) tabs.push("result");
        tabs.push("timing");
    } else {
        tabs.push("preview", "raw");
        if (
            r.durationMs != null ||
            r.completedAtMs != null ||
            (r.kind !== "user" && r.kind !== "system" && r.startedAtMs != null)
        )
            tabs.push("timing");
    }
    return tabs;
}
function Field(p: { label: TraceMessage; value?: string | number }) {
    return (
        <View class="flex-row items-start gap-2 py-0.5">
            <Text class="text-xs text-muted-foreground w-[108px]">{t(p.label)}</Text>
            <Text class="flex-1 font-mono text-xs text-foreground text-right">
                {p.value ?? t("unrecorded")}
            </Text>
        </View>
    );
}
function Raw(p: { text: string; query: string }) {
    return (
        <View selectable class="bg-surface rounded-sm p-2">
            <Text class="font-mono text-xs text-foreground">
                {() =>
                    splitHighlightSegments(p.text || t("entryEmpty"), p.query).map((part) => (
                        <Text class={part.match ? "bg-warning/20 text-warning" : "text-foreground"}>
                            {part.text}
                        </Text>
                    ))
                }
            </Text>
        </View>
    );
}
function OriginalResultLoader(p: { state: Trajectory; record: LedgerRecord }) {
    const s = p.state;
    const key = computed(() =>
        JSON.stringify([p.record.node.target, p.record.node.threadId, p.record.rawResultUri]),
    );
    const reset = <T,>(initial: T) =>
        linkedSignal<T>(() => {
            key();
            return initial;
        });
    const text = reset<string | undefined>(undefined),
        busy = reset(false),
        error = reset(""),
        query = reset("");
    let generation = 0;
    cleanup(() => {
        generation++;
    });
    async function load() {
        const { node, rawResultUri: uri } = p.record,
            target = node.target,
            projectId = s.projectId;
        if (!uri || busy()) return;
        const request = ++generation,
            identity = key();
        const valid = () => request === generation && identity === key();
        busy.set(true);
        error.set("");
        try {
            const result = target?.executionId
                ? await s.host.readExecutionTraceResult?.({
                      projectId,
                      operation: "executionTraceResult",
                      threadId: target.threadId,
                      executionId: target.executionId,
                      workerThreadId: node.threadId,
                      uri,
                  })
                : await s.host.readMedia?.({
                      projectId,
                      operation: "read",
                      threadId: node.threadId,
                      uri,
                  });
            if (!result) throw Error(t("rawMissing"));
            if (valid()) text.set(new TextDecoder().decode(new Uint8Array(result.bytes)));
        } catch (e) {
            if (valid()) error.set(errorMessage(e));
        } finally {
            if (valid()) busy.set(false);
        }
    }
    const filtered = computed(() => {
        const q = query().trim().toLocaleLowerCase(),
            value = text() ?? "";
        return q
            ? value
                  .split("\n")
                  .filter((line) => line.toLocaleLowerCase().includes(q))
                  .join("\n")
            : value;
    });
    return (
        <View class="gap-2">
            <Text class="text-xs text-muted-foreground">{t("rawAbbreviated")}</Text>
            <Button
                size="xs"
                variant="outline"
                class="self-start"
                testID="trace.original"
                loading={busy()}
                disabled={busy()}
                onPress={() => void load()}
            >
                {t("raw")}
            </Button>
            <If when={error()}>
                <Text class="text-xs text-destructive">{error()}</Text>
            </If>
            <If when={text() !== undefined}>
                <Input
                    inputTestID="trace.original.search"
                    size="xs"
                    placeholder={t("rawSearch")}
                    accessibilityLabel={t("rawSearch")}
                    value={query()}
                    onChange={(e) => query.set(e.value)}
                    cleanable
                />
                <Raw text={filtered() || (query() ? t("noMatches") : "")} query={query()} />
            </If>
        </View>
    );
}
function Markdown(p: { text: string }) {
    const doc = computed(() => new MarkdownDocument().update(p.text || t("entryEmpty")));
    return (
        <TextView
            class="w-full"
            selectable
            links="report"
            styles={markdownViewStyles(colorScheme())}
            document={doc()}
        />
    );
}
export function TrajectoryInspector(p: { state: Trajectory }) {
    const s = p.state,
        unix = signal(false),
        thinking = linkedSignal(() => {
            s.selection();
            return true;
        }),
        current = linkedSignal<Tab>(() => {
            s.selection();
            return "summary";
        });
    const record = computed(() =>
        s.selected()?.type === "record"
            ? s.projection().recordsById.get(s.selected()!.id)
            : undefined,
    );
    const request = computed(() =>
        s.selected()?.type === "request"
            ? s.projection().requestsById.get(s.selected()!.id)
            : undefined,
    );
    const turn = computed(() =>
        s.selected()?.type === "turn" ? s.projection().turnsByKey.get(s.selected()!.id) : undefined,
    );
    const tabs = computed(() => tabsFor(record(), request()), {
        equals: (a, b) => a.length === b.length && a.every((name, i) => name === b[i]),
    });
    // Live projections allocate new records and parsed JSON every second. Only replace
    // a mounted document when its record or its own source text actually changes.
    const recordId = computed(() => record()?.id);
    const json = (args: boolean) => computed(() => {
        const r = record();
        return args
            ? { raw: r?.toolArgsRaw, data: r?.toolArgsData }
            : { raw: r?.toolResultRaw, data: r?.toolResultData };
    }, { equals: (a, b) => a.raw === b.raw });
    const payload = json(true), result = json(false);
    const rawText = computed(() => record()?.rawText ?? "");
    const thinkingText = computed(() => record()?.thinkingText);
    const tab = computed(() => (tabs().includes(current()) ? current() : "summary"));
    const copy = () => {
        const m = turn();
        return m
            ? copyTrace(m.node, s.tree().title, m.turn.id, s.error() ? [s.error()] : [])
            : (record()?.rawText ?? JSON.stringify(request()?.activity, null, 2) ?? "");
    };
    function timestamp(label: TraceMessage, ms?: number) {
        return (
            <View
                role="button"
                focusable
                testID={"trace.time." + label}
                accessibilityLabel={t(unix() ? "showLocalTime" : "showUnixTime")}
                class="hover:bg-accent"
                onPress={() => unix.update((v) => !v)}
            >
                <Field label={label} value={unix() ? ms : formatTraceExactTime(ms)} />
            </View>
        );
    }
    function timing(m: LedgerTurnMeta | LedgerRecord | LedgerRequestBoundary) {
        const first = "firstContentMs" in m ? m.firstContentMs : undefined;
        return (
            <View class="gap-1">
                {"queuedAtMs" in m && m.queuedAtMs != null
                    ? timestamp("timingQueued", m.queuedAtMs)
                    : null}
                {timestamp("timingStarted", m.startedAtMs)}
                {"firstContentAtMs" in m && m.firstContentAtMs != null
                    ? timestamp("firstContentAt", m.firstContentAtMs)
                    : null}
                {timestamp("timingCompleted", m.completedAtMs)}
                <Field label="detailDuration" value={duration(m.durationMs)} />
                {first != null ? (
                    <View>
                        <Field label="firstContent" value={duration(first)} />
                        <Field
                            label="generated"
                            value={duration(
                                m.durationMs != null
                                    ? Math.max(0, m.durationMs - first)
                                    : undefined,
                            )}
                        />
                    </View>
                ) : null}
            </View>
        );
    }
    function section(name: Tab) {
        return (
            <Button variant="link" size="xs" class="self-start" onPress={() => current.set(name)}>
                {t(labels[name])}
            </Button>
        );
    }
    function preview() {
        const thought = thinkingText(), text = rawText();
        return (
            <View class="gap-2">
                {thought ? (
                    <Collapsible
                        open={thinking()}
                        content={
                            <View class="border-l-2 border-border pl-2">
                                <Markdown text={thought} />
                            </View>
                        }
                    >
                        <TraceButton
                            id="thinking"
                            label={t("thinkingProcess")}
                            icon={thinking() ? ChevronDown : ChevronRight}
                            text={t("thinkingProcess")}
                            press={() => thinking.update((v) => !v)}
                        />
                    </Collapsible>
                ) : null}
                {text !== thought ? <Markdown text={text} /> : null}
            </View>
        );
    }
    function summaryHeader() {
        const r = record();
        if (!r) return null;
        const source = r.requestId ? s.projection().requestsById.get(r.requestId) : undefined;
        return (
            <View class="gap-1">
                <Field
                    label="detailStatus"
                    value={status(r.resolvedStatus ?? r.status ?? r.turn.status)}
                />
                {r.toolName ? <Field label="detailTool" value={r.toolName} /> : null}
                {timing(r)}
                {source ? (
                    <Button
                        testID="trace.source"
                        variant="link"
                        class="self-start"
                        size="xs"
                        onPress={() => s.selection.set({ type: "request", id: source.id })}
                    >
                        {t("detailSource") + " · " + t("requestNumber") + " #" + source.number}
                    </Button>
                ) : null}
                {r.assistantRecordId ? (
                    <Button
                        testID="trace.parent"
                        variant="link"
                        class="self-start"
                        size="xs"
                        onPress={() => s.reveal(r.assistantRecordId!)}
                    >
                        {t("detailParent") + " · ASSISTANT"}
                    </Button>
                ) : null}
            </View>
        );
    }
    function summaryLinks() {
        const r = record();
        if (!r || (!r.childToolRecordIds.length && !r.referencedExecutionIds.length)) return null;
        return (
            <View class="gap-1">
                {r.childToolRecordIds.length ? (
                    <Text class="text-xs text-muted-foreground pt-2">{t("triggeredTools")}</Text>
                ) : null}
                {r.childToolRecordIds.map((id) => {
                    const tool = s.projection().recordsById.get(id);
                    return (
                        <Button
                            variant="link"
                            size="xs"
                            testID={"trace.jump." + id}
                            class="self-start"
                            onPress={() => s.reveal(id)}
                        >
                            {[tool?.toolName, tool?.toolArgsPreview].join(" ")}
                        </Button>
                    );
                })}
                {r.referencedExecutionIds.map((id) => (
                    <Button
                        variant="link"
                        size="xs"
                        testID={"trace.ref." + id}
                        class="self-start"
                        onPress={() => s.reveal(id, false, true)}
                    >
                        {t("reference") + " · " + id}
                    </Button>
                ))}
            </View>
        );
    }
    function content(name: Tab) {
        if (recordId()) {
            if (name === "payload" || name === "result") {
                const value = name === "payload" ? payload() : result();
                return <TrajectoryJsonTree data={value.data} raw={value.raw} />;
            }
            if (name === "preview") return preview();
            if (name === "summary") return (
                <View class="gap-1">
                    {summaryHeader}
                    <If when={payload().raw}>
                        {section("payload")}
                        <TrajectoryJsonTree data={payload().data} raw={payload().raw} preview />
                    </If>
                    <If when={result().raw || record()?.rawResultUri}>{section("result")}</If>
                    <If when={result().raw}>
                        <TrajectoryJsonTree data={result().data} raw={result().raw} preview />
                    </If>
                    <If when={!record()?.toolName}>
                        {section("preview")}
                        {preview}
                    </If>
                    {summaryLinks}
                </View>
            );
        }
        const r = record(),
            q = request(),
            m = turn();
        if (r) {
            if (name === "raw")
                return (
                    <Raw
                        text={
                            r.thinkingText && r.rawText !== r.thinkingText
                                ? r.thinkingText + "\n\n" + r.rawText
                                : r.rawText
                        }
                        query={s.query()}
                    />
                );
            return timing(r);
        }
        if (q) {
            if (name === "usage")
                return q.usage ? (
                    <View>
                        <Field label="usageInput" value={q.usage.inputTokens ?? 0} />
                        <Field label="usageOutput" value={q.usage.outputTokens ?? 0} />
                    </View>
                ) : (
                    <Text class="text-xs text-muted-foreground">{t("usageMissing")}</Text>
                );
            if (name === "timing") return timing(q);
            return (
                <View class="gap-2">
                    <Field label="detailStatus" value={status(q.status)} />
                    <Field label="detailModel" value={q.modelId} />
                    <Field label="detailToolCalls" value={q.toolCallCount} />
                    {q.error ? <Text class="text-xs text-destructive">{q.error}</Text> : null}
                    {q.resultRecordId ? (
                        <Button
                            variant="link"
                            testID="trace.resultRecord"
                            size="xs"
                            onPress={() => s.reveal(q.resultRecordId!)}
                        >
                            {t("tabResult") + " · ASSISTANT"}
                        </Button>
                    ) : null}
                    {section("timing")}
                    {timing(q)}
                    <Field label="retries" value={q.retryCount} />
                    {q.retryDelayMs != null ? (
                        <Field label="retryDelay" value={duration(q.retryDelayMs)} />
                    ) : null}
                </View>
            );
        }
        if (!m) return null;
        return (
            <View class="gap-1">
                <Field label="detailStatus" value={status(m.status)} />
                <Field label="detailModel" value={m.modelId} />
                {timing(m)}
                <Field label="queue" value={duration(m.queueDurationMs)} />
                <Field label="execution" value={duration(m.durationMs)} />
                <Field label="subagents" value={m.subagentCount} />
                <Field label="retries" value={m.retryCount} />
                <Field label="errors" value={m.errorCount} />
                <Field
                    label="tabUsage"
                    value={
                        m.usage
                            ? "IN " + m.usage.inputTokens + " · OUT " + m.usage.outputTokens
                            : t("usageMissing")
                    }
                />
                {m.continuedFromTurnId ? (
                    <Field label="continued" value={m.continuedFromTurnId} />
                ) : null}
                {m.settlementKeys.map((note) => (
                    <Text class="text-xs text-warning">{note}</Text>
                ))}
                {m.hasIncompleteTime ? (
                    <Text class="text-xs text-warning">{t("incompleteTime")}</Text>
                ) : null}
                {m.turn.error ? <Raw text={turnError(m.turn)} query={s.query()} /> : null}
            </View>
        );
    }
    const location = () => {
        const q = request(),
            m = turn(),
            r = record();
        if (q) return t("requestNumber") + " #" + q.number;
        return (
            t("turn") +
            " #" +
            (m?.turnNumber ?? r?.turnNumber) +
            " · " +
            (m ? status(m.status) : (r?.toolName ?? r?.kind.toUpperCase() ?? ""))
        );
    };
    return (
        <View class="flex-1 min-h-0 bg-background" testID="trace.inspector">
            <View class="flex-row items-center px-2 h-10 gap-2">
                <Badge variant="secondary" testID={"trace.inspect." + s.selected()?.type}>
                    {record()?.kind.toUpperCase() ?? (request() ? t("requestNumber") : t("turn"))}
                </Badge>
                <Text class="flex-1 truncate text-xs font-medium text-foreground">
                    {location()}
                </Text>
                <CopyButton id="inspector.copy" noun={t("copyEntry")} text={copy} />
                <TraceButton
                    id="inspector.close"
                    icon={X}
                    label={t("closeInspector")}
                    press={() => s.selection.set(null)}
                />
            </View>
            <Separator />
            <Tabs
                class="flex-1 min-h-0"
                value={tab()}
                onChange={(e) => {
                    const v = tabs().find((k) => k === e.value);
                    if (v) current.set(v);
                }}
            >
                <TabsList size="xs" variant="line" accessibilityLabel={t("inspectorTabsAria")}>
                    <Each of={tabs()}>
                        {(name) => (
                            <TabsTrigger value={name()} testID={"trace.tab." + name()}>
                                {t(labels[name()])}
                            </TabsTrigger>
                        )}
                    </Each>
                </TabsList>
                <Each of={tabs()}>
                    {(name) => (
                        <TabsContent class="flex-1 min-h-0" value={name()}>
                            <ScrollArea class="flex-1 min-h-0">
                                <View class="p-3 gap-3" testID={"trace.content." + name()}>
                                    {() => content(name())}
                                    <If
                                        when={
                                            (name() === "result" || name() === "summary") &&
                                            !!record()?.rawResultUri
                                        }
                                    >
                                        <OriginalResultLoader state={s} record={record()!} />
                                    </If>
                                </View>
                            </ScrollArea>
                        </TabsContent>
                    )}
                </Each>
            </Tabs>
        </View>
    );
}
