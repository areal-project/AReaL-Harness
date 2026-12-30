import { cleanup, computed, keymap, signal, Text, View } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { Button } from "nsh-longbridge";
import { traceText as t } from "../../shared/i18n";
import { trajectoryController, type WorkspaceProps } from "./controller";
import { TrajectoryToolbar } from "./TrajectoryToolbar";
import { TrajectoryTimeline } from "./TrajectoryTimeline";
import { TrajectoryInspector } from "./TrajectoryInspector";
import { TrajectoryLedger } from "./TrajectoryLedger";

export function NativeTrajectoryWorkspace(props: WorkspaceProps) {
    const s = trajectoryController(props);
    const find = () => s.search.ref?.focus();
    cleanup(keymap.bind("mod+f", find, { when: "always" }));
    cleanup(keymap.bind("ctrl+f", find, { when: "always" }));
    cleanup(keymap.bind("escape", s.escape, { when: "always" }));
    const width = signal(960),
        inspector = signal(390);
    const narrow = () => width() < 552;
    const limit = () => Math.min(680, Math.max(300, width() - 240));
    const resize = (value: number) => inspector.set(Math.max(300, Math.min(limit(), value)));
    const empty = computed(
        () =>
            !s.tree().turns.length &&
            !s.tree().children.length &&
            !s.tree().queue?.items?.some((i: { status: string }) => i.status === "pending"),
    );
    const noMatches = computed(() => s.filtering() && !s.filtered().length);
    return (
        <View
            class="flex-1 min-w-0 min-h-0 bg-background"
            testID="trace.workspace"
            accessibilityLabel={t("panel")}
            onLayout={(e) => width.set(e.bounds.size.width)}
        >
            <TrajectoryToolbar state={s} chrome={props} />
            <TrajectoryTimeline state={s} />
            <If when={!s.loading() && (s.coverage().length || s.filtering() || s.range())}>
                <View
                    testID="trace.statusBar"
                    class="flex-row items-center gap-2 px-3 py-1 border-b border-border"
                >
                    <Text
                        testID={s.coverage().length ? "trace.warning" : "trace.count"}
                        class="flex-1 text-xs text-muted-foreground"
                        classList={{ "text-warning": s.coverage().length > 0 }}
                    >
                        {[
                            s.filtering() ? t("matches") + " " + s.filtered().length : "",
                            s.range() ? t("rangeSelected") + " · " + s.focusIds()?.size : "",
                            ...s.coverage(),
                        ]
                            .filter(Boolean)
                            .join(" · ")}
                    </Text>
                    <If when={s.range()}>
                        <Button
                            testID="trace.clearRange"
                            variant="ghost"
                            size="xs"
                            onPress={() => s.range.set(null)}
                        >
                            {t("clearRange")}
                        </Button>
                    </If>
                    <If when={s.filtering()}>
                        <Button
                            testID="trace.clearFilters"
                            variant="ghost"
                            size="xs"
                            onPress={s.reset}
                        >
                            {t("clearFilters")}
                        </Button>
                    </If>
                </View>
            </If>
            <ResizablePanelGroup
                axis="horizontal"
                class="flex-1 min-w-0 min-h-0"
                handleClass="w-px bg-border group-hover:bg-ring group-active:bg-ring"
                handleAccessibilityLabel={t("resizeInspector")}
                renderHandle={() => (
                    <View
                        role="button"
                        focusable
                        class="h-full w-1"
                        accessibilityLabel={t("resizeInspector") + " (←/→)"}
                        onPress={(e) => {
                            if (e.clickCount > 1) resize(390);
                        }}
                        onKeyDown={(e) => {
                            if (e.key === "ArrowLeft" || e.key === "ArrowRight")
                                resize(inspector() + (e.key === "ArrowLeft" ? 16 : -16));
                        }}
                    />
                )}
            >
                <ResizablePanel
                    class="min-h-0 min-w-0"
                    minSize={narrow() ? 0 : 240}
                    visible={!narrow() || !s.selected()}
                >
                    <If
                        when={!s.loading() && !empty() && !noMatches()}
                        else={
                            <View class="flex-1 justify-center items-center gap-2 px-6">
                                <Text
                                    testID={
                                        s.loading()
                                            ? "trace.loading"
                                            : noMatches()
                                              ? "trace.noMatches"
                                              : s.error()
                                                ? "trace.failed"
                                                : "trace.empty"
                                    }
                                    class="text-sm font-semibold text-foreground"
                                >
                                    {t(
                                        s.loading()
                                            ? "loading"
                                            : noMatches()
                                              ? "noMatches"
                                              : s.error()
                                                ? "unavailable"
                                                : "empty",
                                    )}
                                </Text>
                                <If when={!s.loading() && !s.error() && !noMatches()}>
                                    <Text class="text-xs text-center text-muted-foreground">
                                        {t("emptyDescription")}
                                    </Text>
                                </If>
                                <If when={noMatches()}>
                                    <Button size="sm" variant="outline" onPress={s.reset}>
                                        {t("clearFilters")}
                                    </Button>
                                </If>
                            </View>
                        }
                    >
                        <TrajectoryLedger state={s} />
                    </If>
                </ResizablePanel>
                <ResizablePanel
                    testID="trace.details"
                    visible={!!s.selected()}
                    minSize={narrow() ? 0 : 300}
                    maxSize={narrow() ? null : limit()}
                    size={narrow() ? null : Math.min(limit(), inspector())}
                    onResize={(e) => {
                        if (!narrow() && e.size >= 300) resize(e.size);
                    }}
                    class="min-h-0 min-w-0"
                >
                    <If when={s.selected()}>
                        <TrajectoryInspector state={s} />
                    </If>
                </ResizablePanel>
            </ResizablePanelGroup>
        </View>
    );
}
