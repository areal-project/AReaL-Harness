import { cleanup, signal, View, Text } from "nsh";
import { Collapsible, TitleBar } from "nsh/base";
import { Button, Input, Select, Separator, Tooltip } from "nsh-longbridge";
import { Icon } from "nsh-icon";
import {
    Check,
    Clock,
    Copy,
    Funnel,
    PanelLeft,
    RefreshCw,
    SquareMinus,
    SquarePlus,
    X,
} from "nsh-icon-lucide";
import { traceText as t, tr, type TraceMessage } from "../../shared/i18n";
import { CopyFeedbackController, type CopyFeedbackState } from "../chat/copy";
import type { Trajectory, WorkspaceProps } from "./controller";

export function TraceButton(p: {
    id: string;
    label: string;
    icon: string;
    text?: string;
    disabled?: boolean;
    selected?: boolean;
    busy?: boolean;
    press: () => void;
}) {
    return (
        <Button
            size="xs"
            variant={p.selected ? "secondary" : "ghost"}
            iconOnly={!p.text}
            selected={p.selected}
            disabled={p.disabled}
            loading={p.busy}
            testID={"trace." + p.id}
            accessibilityLabel={p.label}
            tooltip={<Tooltip placement="bottom">{p.label}</Tooltip>}
            onPress={() => p.press()}
        >
            <Icon
                icon={p.icon}
                size={14}
                class={p.selected ? "text-ring" : "text-muted-foreground"}
            />
            <If when={p.text}>
                <Text class="text-xs text-foreground">{p.text}</Text>
            </If>
        </Button>
    );
}
export function CopyButton(p: {
    id: string;
    noun: string;
    text: () => string;
    disabled?: boolean;
}) {
    const feedback = signal<CopyFeedbackState | null>(null);
    const controller = new CopyFeedbackController((v) => feedback.set(v));
    cleanup(() => controller.dispose());
    return (
        <TraceButton
            id={p.id}
            icon={feedback()?.ok ? Check : feedback() ? X : Copy}
            disabled={p.disabled}
            label={
                feedback()
                    ? tr(feedback()!.ok ? "Copied" : "Copy failed")
                    : t("copy") + " · " + p.noun
            }
            press={() => void controller.copy(p.id, p.text())}
        />
    );
}
export function TrajectoryToolbar(p: { state: Trajectory; chrome: WorkspaceProps }) {
    const s = p.state,
        open = signal(false),
        width = signal(800);
    const compact = () => width() < (p.chrome.sidebarHidden ? 790 : 650);
    const collapse = (turn: boolean) => {
        const keys = () =>
            turn ? s.projection().collapsibleTurnKeys : s.projection().collapsibleAssistantIds;
        const target = turn ? s.collapsedTurns : s.collapsedCalls;
        const all = () => keys().length > 0 && keys().every((k) => target().has(k));
        return (
            <TraceButton
                id={turn ? "turns" : "calls"}
                label={
                    turn
                        ? t(all() ? "expandTurns" : "collapseTurns")
                        : t(all() ? "expandCalls" : "collapseCalls")
                }
                icon={all() ? SquarePlus : SquareMinus}
                text={compact() ? undefined : t(turn ? "turnsToggle" : "callsToggle")}
                disabled={s.sort() === "duration" || !keys().length}
                press={() => target.set(new Set(all() ? [] : keys()))}
            />
        );
    };
    const options = (keys: TraceMessage[]) => keys.map((value) => ({ value, title: t(value) }));
    return (
        <View class="border-b border-border" onLayout={(e) => width.set(e.bounds.size.width)}>
            <TitleBar
                class={
                    p.chrome.sidebarHidden
                        ? "flex-row items-center gap-1 pl-20 pr-2 h-11"
                        : "flex-row items-center gap-1 px-2 h-11"
                }
            >
                <If when={p.chrome.sidebarHidden}>
                    <TraceButton
                        id="sidebar"
                        label={tr("Show sidebar")}
                        icon={PanelLeft}
                        press={() => p.chrome.onExpandSidebar?.()}
                    />
                </If>
                <TraceButton
                    id="mode"
                    icon={Clock}
                    label={t(s.mode() === "duration" ? "useEqualWidth" : "useActualDuration")}
                    selected={s.mode() === "duration"}
                    text={compact() ? undefined : t("durationMode")}
                    press={() => {
                        s.mode.set(s.mode() === "duration" ? "sequence" : "duration");
                        s.range.set(null);
                    }}
                />
                {collapse(true)}
                {collapse(false)}
                <TraceButton
                    id="filter"
                    label={t("filterControls")}
                    icon={Funnel}
                    text={compact() ? undefined : t("filterLabel")}
                    selected={open() || s.filtering()}
                    press={() => open.update((v) => !v)}
                />
                <View class="flex-1 min-w-0 items-end">
                    <Input
                        size="xs"
                        role="search"
                        class="w-full max-w-[240px] min-w-0"
                        ref={(ref) => {
                            s.search.ref = ref;
                        }}
                        inputTestID="trace.search"
                        accessibilityLabel={t("search")}
                        placeholder={t("searchPlaceholder")}
                        value={s.query()}
                        cleanable
                        onFocus={() => {
                            s.search.focused = true;
                        }}
                        onBlur={() => {
                            s.search.focused = false;
                        }}
                        onChange={(e) => s.query.set(e.value)}
                    />
                </View>
                <CopyButton
                    id="copyAll"
                    noun={t("copyAll")}
                    text={s.copyAll}
                    disabled={!s.root()}
                />
                <TraceButton
                    id="refresh"
                    label={t("refresh")}
                    icon={RefreshCw}
                    busy={s.busy()}
                    disabled={s.busy()}
                    press={() => void s.refresh()}
                />
                <TraceButton
                    id="close"
                    label={t("close")}
                    icon={X}
                    press={() => p.chrome.onClose()}
                />
            </TitleBar>
            <Collapsible
                open={open()}
                content={
                    <View testID="trace.filters" class="gap-1 pb-2 px-2">
                        <Separator />
                        <View class="flex-row items-center flex-wrap gap-2 pt-1">
                            <Select
                                size="xs"
                                class="w-[158px]"
                                triggerTestID="trace.status"
                                accessibilityLabel={t("statusFilter")}
                                items={options([
                                    "all",
                                    "running",
                                    "exceptions",
                                    "failed",
                                    "slow",
                                    "interrupted",
                                    "unknown",
                                ])}
                                value={s.filter()}
                                onChange={(e) => s.filter.set(e.value ?? "all")}
                            />
                            <If when={s.filter() === "slow"}>
                                <Select
                                    size="xs"
                                    class="w-32"
                                    triggerTestID="trace.threshold"
                                    accessibilityLabel={t("threshold")}
                                    items={[
                                        ...["10", "30", "60"].map((value) => ({
                                            value,
                                            title: value + " " + t("seconds"),
                                        })),
                                        ...options(["custom"]),
                                    ]}
                                    value={s.threshold()}
                                    onChange={(e) => s.threshold.set(e.value ?? "10")}
                                />
                                <If when={s.threshold() === "custom"}>
                                    <Input
                                        testID="trace.custom"
                                        inputTestID="trace.custom.input"
                                        accessibilityLabel={t("custom")}
                                        class="w-20"
                                        size="xs"
                                        value={s.custom()}
                                        onChange={(e) => {
                                            if (/^\d*\.?\d*$/.test(e.value)) s.custom.set(e.value);
                                        }}
                                    />
                                </If>
                            </If>
                            <Select
                                size="xs"
                                class="w-[144px]"
                                triggerTestID="trace.sort"
                                accessibilityLabel={t("sort")}
                                items={[
                                    { value: "chronological", title: t("chronological") },
                                    { value: "duration", title: t("descending") },
                                ]}
                                value={s.sort()}
                                onChange={(e) =>
                                    s.sort.set(
                                        e.value === "duration" ? "duration" : "chronological",
                                    )
                                }
                            />
                            <CopyButton
                                id="copyFiltered"
                                noun={t("copyFiltered")}
                                text={s.copyFiltered}
                            />
                            <Button
                                variant="ghost"
                                size="xs"
                                testID="trace.reset"
                                onPress={s.reset}
                            >
                                {t("reset")}
                            </Button>
                        </View>
                    </View>
                }
            />
        </View>
    );
}
