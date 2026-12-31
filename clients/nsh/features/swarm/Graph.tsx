import { Canvas, Scroll, Text, View, colorScheme, computed, signal, type CanvasRenderingContext2D, type JSX } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { Checkbox } from "nsh-longbridge";
import { buildSwarmGraph, type GraphNode, type GraphOptions } from "../../../client-ts/src/swarm/graph.ts";
import type { SwarmMember } from "../../../client-ts/generated/host-protocol.ts";
import { tr } from "../../shared/i18n";
import { surfacePalette } from "../../ui-kit/desktopTokens";
import { SurfaceButton } from "../../ui-kit/SurfacePrimitives";
import type { DesktopSwarm } from "./desktop";
import { memberStateLabel } from "./Sidecar";

function drawEdges(ctx: CanvasRenderingContext2D, graph: ReturnType<typeof buildSwarmGraph>) {
    const colors = surfacePalette(colorScheme());
    for (const edge of graph.edges) {
        const { start, control, end, arrow, hasOpenAsk } = edge;
        const spawn = edge.kind === "spawn";
        ctx.strokeStyle = ctx.fillStyle = hasOpenAsk ? colors.warningText : colors.text;
        ctx.globalAlpha = spawn ? 0.25 : hasOpenAsk ? 1 : 0.68;
        ctx.lineWidth = spawn ? 1 : Math.min(3.5, 1.25 + Math.log2(edge.weight) * 0.6);
        ctx.setLineDash(spawn ? [4, 4] : []);
        ctx.beginPath();
        ctx.moveTo(start.x, start.y);
        ctx.quadraticCurveTo(control.x, control.y, end.x, end.y);
        ctx.stroke();
        if (spawn) continue;
        ctx.beginPath();
        ctx.moveTo(end.x, end.y);
        ctx.lineTo(arrow[1].x, arrow[1].y);
        ctx.lineTo(arrow[2].x, arrow[2].y);
        ctx.closePath();
        ctx.fill();
    }
}

function Node(props: { node: GraphNode; selected: () => boolean; select: () => void }) {
    const n = props.node, m = n.member;
    const label = n.role === "you" ? tr("You") : n.role === "coordinator" ? tr("Coordinator") : n.id;
    const model = (m?.effectiveModel ?? m?.desiredModel)?.modelId;
    const alert = n.asks.length > 0 || m?.state === "blocked" || m?.blockedReason === "needs_user";
    const description = [label, m?.role !== n.id && m?.role, m && memberStateLabel(m), model, ...n.asks].filter(Boolean).join(" · ");
    return (
        <View style={{ position: "absolute", top: n.y - n.height / 2, left: n.x - n.width / 2, width: n.width, height: n.height }}>
            <Button testID={"swarm.node." + n.id} accessibilityLabel={description} tooltip={<Tooltip>{description}</Tooltip>}
                accessibilityState={{ selected: props.selected() }} disabled={!m} onPress={props.select}
                class="flex-1 items-center justify-center gap-0.5 px-1.5 rounded-lg bg-surface border hover:bg-muted focus-visible:border-foreground"
                classList={{ "border-warning": alert, "border-foreground": !alert && props.selected(), "border-border": !alert && !props.selected() }}>
                <View class="flex-row items-center justify-center gap-1 min-w-0 w-full">
                    {m ? <View class={alert ? "w-1.5 h-1.5 rounded-full bg-warning shrink-0"
                        : m.state === "working" ? "w-1.5 h-1.5 rounded-full bg-foreground shrink-0"
                        : "w-1.5 h-1.5 rounded-full bg-muted-foreground shrink-0"} /> : null}
                    <Text class="shrink min-w-0 text-xs font-semibold text-foreground truncate">{label}</Text>
                </View>
                {m ? <Text class="text-[11px] text-muted-foreground truncate">{model || memberStateLabel(m)}</Text> : null}
            </Button>
        </View>
    );
}

export function Graph(props: { swarm: DesktopSwarm; card: (member: () => SwarmMember) => JSX.Element }) {
    const s = props.swarm;
    const layout = signal<GraphOptions["layout"]>("layered"), width = signal(0);
    const selected = signal(""), retired = signal(false), replay = signal<number | undefined>(undefined);
    const board = () => s.state().board;
    const count = () => board()?.messages.length ?? 0;
    const graph = computed(() => buildSwarmGraph(s.current()!, board()?.messages ?? [], {
        layout: layout(), width: width(), height: 414, showRetired: retired(), replayStep: replay(),
    }));
    return (
        <View testID="swarm.graph" class="gap-2 pt-2" onLayout={e => width.set(Math.floor(e.bounds.size.width))}>
            <View class="flex-row items-center flex-wrap gap-1">
                {(["layered", "radial"] as const).map(mode => (
                    <Button testID={"swarm.layout." + mode} accessibilityState={{ selected: layout() === mode }}
                        class="h-6 px-2 rounded-md justify-center hover:bg-muted focus-visible:border-foreground focus-visible:border"
                        classList={{ "bg-muted": layout() === mode }} onPress={() => layout.set(mode)}>
                        <Text class={layout() === mode ? "text-xs font-medium text-foreground" : "text-xs text-muted-foreground"}>
                            {mode === "layered" ? tr("DAG") : tr("Radial")}
                        </Text>
                    </Button>
                ))}
                {() => s.current()?.members.some(m => m.state === "retired") ? (
                    <Checkbox checked={retired()} onChange={e => retired.set(e.checked)}>{tr("Show retired")}</Checkbox>
                ) : null}
                <View class="flex-1" />
                {() => count() ? (
                    <SurfaceButton compact variant="ghost" testID="swarm.replay"
                        label={replay() === undefined ? tr("Replay") : tr("Live")}
                        onPress={() => replay.set(replay() === undefined ? 0 : undefined)} />
                ) : null}
            </View>
            {() => replay() !== undefined ? (
                <View class="flex-row items-center justify-center gap-2">
                    <SurfaceButton compact label="‹" testID="swarm.prev" accessibilityLabel={tr("Previous message")}
                        disabled={graph().step === 0} onPress={() => replay.set(graph().step - 1)} />
                    <Text class="text-xs text-muted-foreground">{graph().step} / {count()}</Text>
                    <SurfaceButton compact label="›" testID="swarm.next" accessibilityLabel={tr("Next message")}
                        disabled={graph().step === count()} onPress={() => replay.set(graph().step + 1)} />
                </View>
            ) : null}
            {() => width() ? (
                <Scroll horizontal style={{ height: graph().height }}>
                    <View style={{ width: graph().width, height: graph().height }}>
                        <Canvas testID="swarm.edges" class="absolute inset-0" draw={ctx => drawEdges(ctx, graph())} />
                        {() => graph().nodes.map(n => (
                            <Node node={n} selected={() => selected() === n.id}
                                select={() => selected.set(selected() === n.id ? "" : n.id)} />
                        ))}
                    </View>
                </Scroll>
            ) : null}
            {() => {
                const m = graph().nodes.find(n => n.id === selected())?.member;
                return m ? props.card(() => m) : null;
            }}
            {() => board()?.cursor ? (
                <SurfaceButton compact label={tr("Load more")} disabled={s.state().loadingBoard}
                    onPress={() => void s.board(board()?.topic, true)} />
            ) : s.state().loadingBoard ? <Text class="text-xs text-muted-foreground">{tr("Loading…")}</Text> : null}
        </View>
    );
}
