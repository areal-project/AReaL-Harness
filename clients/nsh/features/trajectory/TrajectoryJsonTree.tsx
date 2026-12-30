import { computed, signal, Text, View, type JSX } from "nsh";
import { Collapsible, Button as Trigger } from "nsh/base";
import { ScrollArea } from "nsh-longbridge";
import { ChevronDown, ChevronRight, WrapText } from "nsh-icon-lucide";
import { Icon } from "nsh-icon";
import { traceText as t } from "../../shared/i18n";
import { CopyButton, TraceButton } from "./TrajectoryToolbar";

function JsonNode(p: {
    value: unknown;
    name?: string;
    depth: number;
    initial: number;
    wrap: boolean;
}): JSX.Element {
    const open = signal(p.depth < p.initial);
    const array = () => Array.isArray(p.value);
    const entries = computed(() =>
        p.value && typeof p.value === "object" ? Object.entries(p.value) : [],
    );
    const label = () => (p.name === undefined ? "" : JSON.stringify(p.name) + ": ");
    return (
        <View class={p.depth ? "pl-3 border-l border-border" : "gap-0.5"}>
            <If
                when={entries().length}
                else={
                    <Text class="text-xs font-mono text-foreground py-0.5">
                        <Text class="text-ring">{label()}</Text>
                        {JSON.stringify(p.value)}
                    </Text>
                }
            >
                <Collapsible
                    open={open()}
                    content={
                        <View>
                            <Each of={entries()} key={(entry) => entry[0]}>
                                {(item) => (
                                    <JsonNode
                                        value={item()[1]}
                                        name={array() ? undefined : item()[0]}
                                        wrap={p.wrap}
                                        depth={p.depth + 1}
                                        initial={p.initial}
                                    />
                                )}
                            </Each>
                            <Text class="text-xs font-mono text-muted-foreground">
                                {array() ? "]" : "}"}
                            </Text>
                        </View>
                    }
                >
                    <Trigger
                        testID={"trace.json.node." + p.depth + "." + (p.name ?? "root")}
                        expanded={open()}
                        class="flex-row items-center gap-1 py-0.5 hover:bg-accent"
                        accessibilityLabel={
                            t(open() ? "collapseNode" : "expandNode") + " " + label()
                        }
                        onPress={() => open.update((v) => !v)}
                    >
                        <Icon
                            icon={open() ? ChevronDown : ChevronRight}
                            size={12}
                            class="text-muted-foreground"
                        />
                        <Text class="font-mono text-xs text-muted-foreground">
                            <Text class="text-ring">{label()}</Text>
                            {array() ? "[" : "{"}
                            {open() ? "" : " … " + entries().length + (array() ? " ]" : " }")}
                        </Text>
                    </Trigger>
                </Collapsible>
            </If>
        </View>
    );
}
export function TrajectoryJsonTree(p: { data: unknown; raw?: string; preview?: boolean }) {
    const wrap = signal(true);
    const text = () =>
        typeof p.data === "string" ? p.data : (JSON.stringify(p.data, null, 2) ?? p.raw ?? "");
    const body = () => (
        <View selectable class="bg-surface rounded-sm p-2">
            {p.data != null && typeof p.data === "object" ? (
                <JsonNode value={p.data} depth={0} initial={p.preview ? 1 : 2} wrap={wrap()} />
            ) : (
                <Text class="font-mono text-xs text-foreground">{text() || t("entryEmpty")}</Text>
            )}
        </View>
    );
    return (
        <View class="gap-1">
            <If when={!p.preview}>
                <View class="flex-row justify-end items-center gap-1">
                    <TraceButton
                        id="wrap"
                        icon={WrapText}
                        selected={wrap()}
                        text={t("wrapLines")}
                        label={t("wrapLines")}
                        press={() => wrap.update((v) => !v)}
                    />
                    <CopyButton id="json.copy" noun={t("copyEntry")} text={text} />
                </View>
            </If>
            <If when={wrap()} else={<ScrollArea orientation="horizontal">{body()}</ScrollArea>}>
                {body()}
            </If>
        </View>
    );
}
