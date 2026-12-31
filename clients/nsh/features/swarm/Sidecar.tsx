import { Scroll, Text, View, colorScheme, computed, signal } from "nsh";
import { Tab, Tabs, DiffView, Button } from "nsh/base";
import { Icon } from "nsh-icon";
import {
    Ellipsis,
    FileDiff,
    MessageSquare,
    Play,
    Plus,
    SlidersHorizontal,
    Square,
    UserMinus,
} from "nsh-icon-lucide";
import {
    Button as LongbridgeButton,
    Checkbox,
    DropdownMenu,
    DropdownMenuItem,
    DropdownMenuSeparator,
    Input,
} from "nsh-longbridge";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { iconClassFor } from "../../ui-kit/design";
import { SurfaceButton } from "../../ui-kit/SurfacePrimitives";
import { tr, uiLocale } from "../../shared/i18n";
import { destination } from "../../../client-ts/src/swarm/index.ts";
import type { SwarmMember, SwarmModel, SwarmSnapshot } from "../../../client-ts/generated/host-protocol.ts";
import { Graph } from "./Graph";
import type { DesktopSwarm } from "./desktop";
import { parseSwarmPlanDisplay, type SwarmPlanTask } from "./planDisplay";

const palette = () => surfacePalette(colorScheme());
const meta = () => ({ fontSize: tokens.typography.meta, color: palette().muted });
const INTERNAL_PROVIDER_ID_RE =
    /^(?:app_[0-9a-f]{16,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,})$/i;

function isInternalProviderId(id?: string): boolean {
    return Boolean(id && INTERNAL_PROVIDER_ID_RE.test(id.trim()));
}

export function formatSwarmModel(m?: SwarmModel): string {
    if (!m) return "";
    const provider = m.providerId?.trim() ?? "";
    const model = m.modelId?.trim() ?? "";
    if (!provider || isInternalProviderId(provider)) return model;
    return model ? `${provider} / ${model}` : provider;
}

function sameSwarmModel(a?: SwarmModel, b?: SwarmModel): boolean {
    if (!a || !b) return !a && !b;
    return a.providerId === b.providerId && a.modelId === b.modelId;
}

export function formatMemberModelSummary(effective?: SwarmModel, desired?: SwarmModel): string {
    const eff = formatSwarmModel(effective);
    const des = desired && !sameSwarmModel(effective, desired) ? formatSwarmModel(desired) : "";
    if (eff && des) return `${eff} → ${des}`;
    if (eff) return eff;
    if (des) return `→ ${des}`;
    return "";
}

const tabs = ["Overview", "Board", "Members", "Graph"] as const;

function Action(props: Parameters<typeof SurfaceButton>[0]) {
    return <SurfaceButton variant="ghost" compact {...props} />;
}

function Attention(props: { count: number }) {
    return (
        <Text
            testID={props.count ? "swarm.needsUser" : "swarm.quiet"}
            style={{ ...meta(), color: props.count ? palette().warningText : palette().muted }}
        >
            {props.count ? tr("Needs you · {0}", props.count) : tr("All caught up")}
        </Text>
    );
}

function memberNeedsAttention(m: SwarmMember): boolean {
    return (
        m.state === "blocked" ||
        m.blockedReason === "needs_user" ||
        m.blockedReason === "permission_pending"
    );
}

export function memberStateLabel(m: SwarmMember): string {
    if (m.state === "working") return tr("Working");
    if (m.state === "starting") return tr("Starting");
    if (m.state === "retired") return tr("Done");
    if (memberNeedsAttention(m)) {
        if (
            !m.blockedReason ||
            m.blockedReason === "needs_user" ||
            m.blockedReason === "permission_pending"
        ) {
            return tr("Needs input");
        }
        return tr("Paused");
    }
    return tr("Ready");
}

function swarmAttentionCount(snap: SwarmSnapshot): number {
    return (
        snap.openAsks.length ||
        snap.members.filter((m) => memberNeedsAttention(m)).length
    );
}

function swarmActiveCount(snap: SwarmSnapshot): number {
    return snap.members.filter((m) => m.state === "working" || m.state === "starting").length;
}

function swarmStatusDotClass(snap: SwarmSnapshot): string {
    if (snap.status === "open" && swarmAttentionCount(snap) > 0) {
        return "w-1.5 h-1.5 rounded-full bg-warning shrink-0";
    }
    if (snap.status === "open" && swarmActiveCount(snap) > 0) {
        return "w-1.5 h-1.5 rounded-full bg-foreground shrink-0";
    }
    return "w-1.5 h-1.5 rounded-full bg-muted-foreground shrink-0";
}

function swarmStatusSummary(snap: SwarmSnapshot): string {
    if (snap.status === "closing") return tr("Closing");
    if (snap.status === "closed") return tr("Done");
    if (swarmAttentionCount(snap) > 0) return tr("Needs input");
    const active = swarmActiveCount(snap);
    if (active > 0) return tr("{0} running", active);
    return tr("Ready");
}

export function EntryPill(props: { swarm: DesktopSwarm; expand: () => void }) {
    return () => {
        const snap = props.swarm.current();
        if (!snap) return null;
        const attention = snap.status === "open" ? swarmAttentionCount(snap) : 0;
        const status = `Swarm · ${swarmStatusSummary(snap)}`;
        return (
            <Button
                testID="swarm.entry"
                onPress={props.expand}
                accessibilityLabel={attention > 0 ? `${status} · ${attention}` : status}
                class="absolute right-5 top-3 flex-row items-center gap-1.5 px-3 h-7 rounded-full bg-surface border border-border hover:bg-muted focus-visible:border-foreground"
            >
                <View class={swarmStatusDotClass(snap)} />
                <Text class="text-xs font-medium text-foreground">{status}</Text>
                {attention > 0 ? (
                    <Text testID="swarm.entry.attention" class="text-[11px] font-medium text-warning">
                        {String(attention)}
                    </Text>
                ) : null}
                <Text class="text-xs text-muted-foreground">›</Text>
            </Button>
        );
    };
}

export function Breadcrumb(props: { swarm: DesktopSwarm }) {
    const s = props.swarm;
    return () => {
        const m = s.member(),
            parent = s.current()?.members.find((m) => m.memberId === "coordinator");
        if (!parent || !m || (m === parent && !s.reply())) return null;
        return (
            <View testID="swarm.breadcrumb" class="flex-row items-center gap-1 px-3">
                <Action
                    label={tr("Parent")}
                    testID="swarm.parent"
                    onPress={() => void s.drill(parent)}
                />
                <Text class="text-xs text-muted-foreground">›</Text>
                <Text class="text-[13px] font-semibold text-foreground">{m.memberId}</Text>
                {s.reply() ? (
                    <Action
                        testID="swarm.cancelReply"
                        label={tr("Replying to {0} ×", s.reply()!.summary)}
                        onPress={() => s.reply.set(undefined)}
                    />
                ) : null}
            </View>
        );
    };
}

function Asks(props: { swarm: DesktopSwarm }) {
    const s = props.swarm;
    return () =>
        s.current()?.openAsks.map((ask) => {
            const board = ask.source === "board_ask";
            const id = board ? ask.targetMemberId : ask.memberId;
            const target = s.current()?.members.find((m) => m.memberId === id);
            return (
                <View testID={"swarm.ask." + ask.source} class="gap-1.5 py-2.5 border-b border-border">
                    <Text class="text-xs text-muted-foreground">
                        {id} · {board ? tr("Question") : tr("Pending interaction")}
                    </Text>
                    <Text class="text-[13px] font-semibold text-foreground">{ask.summary}</Text>
                    <View class="flex-row items-center gap-1">
                        <Action
                            testID={board ? "swarm.reply" : "swarm.reviewInteraction"}
                            label={board ? tr("Reply") : tr("Review in chat")}
                            disabled={
                                !target ||
                                !destination(target) ||
                                (board && (!s.canWrite() || !s.api()?.allows("swarm.member.send")))
                            }
                            onPress={() => void s.drill(target!, board ? ask : undefined)}
                        />
                        {board ? (
                            <Action
                                testID="swarm.resolve"
                                label={tr("Resolve")}
                                disabled={!s.canWrite() || !s.api()?.allows("swarm.board.post")}
                                onPress={() => void s.run(() => s.session().resolve(ask))}
                            />
                        ) : null}
                    </View>
                </View>
            );
        });
}

function PlanTaskRow(props: { task: SwarmPlanTask }) {
    const label = props.task.title ?? props.task.id;
    const showBody = Boolean(props.task.text && props.task.text !== label);
    return (
        <View class="flex-row items-start gap-2">
            <View class="w-1 h-1 rounded-full bg-muted-foreground mt-1.5 shrink-0" />
            <View class="flex-1 min-w-0 gap-0.5">
                {label ? (
                    <Text class="text-xs font-medium text-foreground">{label}</Text>
                ) : null}
                {showBody ? (
                    <Text class="text-xs text-muted-foreground">{props.task.text}</Text>
                ) : !label ? (
                    <Text class="text-xs text-foreground">{props.task.text}</Text>
                ) : null}
            </View>
        </View>
    );
}

function PlanContent(props: { raw?: string; active: boolean }) {
    return () => {
        const parsed = parseSwarmPlanDisplay(props.raw);
        if (parsed.kind === "empty") {
            return (
                <Text testID="swarm.plan.empty" class="text-xs text-muted-foreground">
                    {props.active ? (uiLocale() === "zh-CN" ? "正在规划…" : "Planning…") : tr("No plan yet")}
                </Text>
            );
        }
        if (parsed.kind === "text") {
            return (
                <Text testID="swarm.plan.text" class="text-xs text-muted-foreground">
                    {parsed.text}
                </Text>
            );
        }
        const hasGoal = Boolean(parsed.goal?.title || parsed.goal?.summary);
        return (
            <View testID="swarm.plan.structured" class="gap-2.5">
                {hasGoal ? (
                    <View testID="swarm.plan.goal" class="gap-0.5">
                        {parsed.goal?.title ? (
                            <Text class="text-[13px] font-medium text-foreground">
                                {parsed.goal.title}
                            </Text>
                        ) : null}
                        {parsed.goal?.summary ? (
                            <Text class="text-xs text-muted-foreground">
                                {parsed.goal.summary}
                            </Text>
                        ) : null}
                    </View>
                ) : null}
                {parsed.groups.map((group, index) => (
                    <View
                        testID={`swarm.plan.group.${group.id ?? index}`}
                        class={
                            hasGoal || index > 0
                                ? "gap-1 pt-2 border-t border-border"
                                : "gap-1"
                        }
                    >
                        <Text class="text-[11px] font-semibold text-muted-foreground">
                            {group.title}
                        </Text>
                        <View class="gap-1.5">
                            {group.tasks.map((task) => (
                                <PlanTaskRow task={task} />
                            ))}
                        </View>
                    </View>
                ))}
                {parsed.tasks.length > 0 ? (
                    <View
                        testID="swarm.plan.tasks"
                        class={
                            hasGoal || parsed.groups.length > 0
                                ? "gap-1.5 pt-2 border-t border-border"
                                : "gap-1.5"
                        }
                    >
                        {parsed.tasks.map((task) => (
                            <PlanTaskRow task={task} />
                        ))}
                    </View>
                ) : null}
                {parsed.details.length > 0 ? (
                    <View
                        testID="swarm.plan.details"
                        class={
                            hasGoal || parsed.groups.length > 0 || parsed.tasks.length > 0
                                ? "gap-1 pt-2 border-t border-border"
                                : "gap-1"
                        }
                    >
                        {parsed.details.map((detail) => (
                            <View class="gap-0.5">
                                <Text class="text-[11px] font-medium text-muted-foreground">
                                    {detail.label}
                                </Text>
                                <Text class="text-xs text-foreground">{detail.value}</Text>
                            </View>
                        ))}
                    </View>
                ) : null}
            </View>
        );
    };
}

function Overview(props: { swarm: DesktopSwarm }) {
    const s = props.swarm;
    const snap = () => s.current()!;
    const editing = signal(false),
        plan = signal("");
    let revision = 0;
    return (
        <View testID="swarm.overview" class="gap-2 pt-2">
            {() =>
                snap().brief ? (
                    <View class="gap-1 pb-2.5 border-b border-border">
                        <Text class="text-[13px] text-foreground">{snap().brief}</Text>
                        <Text class="text-[11px] text-muted-foreground">
                            {tr("Revision {0}", snap().metaRevision)}
                        </Text>
                    </View>
                ) : null
            }
            <Attention count={snap().openAsks.length} />
            <Asks swarm={s} />
            <View class="gap-1.5 py-2.5 border-b border-border">
                <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-[13px] font-semibold text-foreground">{tr("Plan")}</Text>
                    {() =>
                        !editing() && s.api()?.allows("swarm.update") && snap().status === "open" ? (
                            <Action
                                label={tr("Edit plan")}
                                onPress={() => {
                                    revision = snap().metaRevision;
                                    plan.set(snap().plan ?? "");
                                    editing.set(true);
                                }}
                            />
                        ) : null
                    }
                </View>
                {() =>
                    editing() ? (
                        <View class="gap-1.5">
                            <Input
                                value={plan()}
                                accessibilityLabel={tr("Plan")}
                                onChange={(e) => plan.set(e.value)}
                            />
                            <View class="flex-row items-center gap-1">
                                <Action
                                    label={tr("Save")}
                                    disabled={!s.canWrite()}
                                    onPress={() =>
                                        void s.run(async () => {
                                            await s.api()!.call("swarm.update", {
                                                swarmId: snap().swarmId,
                                                expectedMetaRevision: revision,
                                                plan: plan(),
                                            });
                                            editing.set(false);
                                        })
                                    }
                                />
                                <Action label={tr("Cancel")} onPress={() => editing.set(false)} />
                            </View>
                        </View>
                    ) : (
                        <PlanContent raw={snap().plan} active={snap().status === "open" && swarmActiveCount(snap()) > 0} />
                    )
                }
            </View>
            {() => (snap().truncated ? <Text class="text-xs text-muted-foreground">{tr("Partial snapshot")}</Text> : null)}
            <View class="flex-row items-center gap-1 pt-1">
                <Action label={tr("Refresh")} onPress={() => void s.run(() => s.session().refresh())} />
                {() =>
                    snap().status === "closed" &&
                    s.member()?.memberId === "coordinator" &&
                    s.api()?.allows("swarm.open") ? (
                        <Action
                            label={tr("Start new Swarm")}
                            onPress={() => void s.run(() => s.attach(undefined, true))}
                        />
                    ) : null
                }
            </View>
        </View>
    );
}

function BoardPost(props: { swarm: DesktopSwarm }) {
    const s = props.swarm;
    const text = signal(""), topic = signal(s.state().board?.topic ?? "");
    const post = () => {
        const body = text().trim(), channel = topic().trim();
        if (!body || !s.canWrite() || !s.api()?.allows("swarm.board.post")) return;
        const names = new Set(s.current()?.members.filter(m => m.state !== "retired").map(m => m.memberId));
        const mentions = [...new Set(Array.from(body.matchAll(/(?:^|[\s(,，])@([\p{L}\p{N}_-]+)/gu), match => match[1])
            .filter(name => names.has(name)))];
        const owner = s.session();
        void s.run(async () => {
            await s.api()!.call("swarm.board.post", {
                swarmId: owner.swarmId, text: body,
                ...(channel && { topic: channel }), ...(mentions.length && { mentions }),
            });
            if (owner !== s.session()) return;
            if (text().trim() === body) text.set("");
            if (s.state().board?.topic && s.state().board?.topic !== (channel || "main"))
                await owner.board(channel || "main");
        });
    };
    return (
        <View class="gap-1.5 py-2 border-b border-border">
            <Input testID="swarm.post.text" value={text()} placeholder={tr("Post to board…")}
                accessibilityLabel={tr("Post to board…")} onChange={e => text.set(e.value)} />
            <View class="flex-row items-center gap-1.5">
                <Input class="flex-1" value={topic()} placeholder={tr("Post topic")}
                    accessibilityLabel={tr("Post topic")} onChange={e => topic.set(e.value)} />
                <Text class="text-[11px] text-muted-foreground">@member</Text>
                <Action testID="swarm.post" label={tr("Post")} onPress={post} disabled={!s.canWrite() || !text().trim()} />
            </View>
        </View>
    );
}

function Board(props: { swarm: DesktopSwarm }) {
    const s = props.swarm;
    const board = () => s.state().board;
    const topic = signal(board()?.topic ?? "");
    const canPost = computed(() => s.current()?.status === "open" && s.api()?.allows("swarm.board.post"));
    const load = (more = false) =>
        void s.board(more ? board()?.topic : topic().trim() || undefined, more);
    return (
        <View testID="swarm.board" class="gap-2 pt-2">
            {() => canPost() ? <BoardPost swarm={s} /> : null}
            <Asks swarm={s} />
            <View class="flex-row items-center gap-1.5">
                <Input
                    class="flex-1"
                    placeholder={tr("All topics")}
                    accessibilityLabel={tr("Topic")}
                    value={topic()}
                    onChange={(e) => topic.set(e.value)}
                />
                <Action label={tr("Filter")} onPress={() => load()} />
            </View>
            {() =>
                board()?.messages.map((m) => (
                    <View class="gap-1 py-2.5 border-b border-border">
                        <View class="flex-row items-center justify-between gap-2">
                            <Text class="text-xs font-semibold text-foreground">@{m.senderId}</Text>
                            <Text class="text-[11px] text-muted-foreground">
                                {m.topic} · #{m.boardSeq}
                            </Text>
                        </View>
                        <Text class="text-[13px] text-foreground">{m.text}</Text>
                    </View>
                ))
            }
            {() =>
                board()?.cursor ? (
                    <Action
                        label={tr("Load more")}
                        disabled={s.state().loadingBoard}
                        onPress={() => load(true)}
                    />
                ) : !board()?.messages.length ? (
                    <Text class="text-xs text-muted-foreground">
                        {s.state().loadingBoard ? tr("Loading…") : tr("No messages")}
                    </Text>
                ) : null
            }
        </View>
    );
}

function memberDotClass(m: SwarmMember): string {
    if (memberNeedsAttention(m)) return "w-1.5 h-1.5 rounded-full bg-warning shrink-0";
    if (m.state === "working" || m.state === "starting") {
        return "w-1.5 h-1.5 rounded-full bg-foreground shrink-0";
    }
    return "w-1.5 h-1.5 rounded-full bg-muted-foreground shrink-0";
}

function memberStateTextClass(m: SwarmMember): string {
    if (memberNeedsAttention(m)) return "text-[11px] font-medium text-warning shrink-0";
    return "text-[11px] text-muted-foreground shrink-0";
}

function Member(props: { swarm: DesktopSwarm; member: () => SwarmMember; quick?: boolean }) {
    const s = props.swarm,
        m = props.member,
        id = m().memberId;
    const editing = signal(false),
        provider = signal(""),
        model = signal("");
    const toggleModel = () => {
        if (!editing()) {
            const initial = m().desiredModel ?? m().effectiveModel;
            provider.set(initial?.providerId ?? "");
            model.set(initial?.modelId ?? "");
        }
        editing.set(!editing());
    };
    const canRetire = () => id !== "coordinator" && m().state !== "starting" && m().state !== "retired";
    const control = (action: "interrupt" | "retire" | "wake" | "setModel") =>
        void s.run(async () => {
            const target = { swarmId: s.session().swarmId, memberId: id };
            await s
                .api()!
                .call(
                    "swarm.member.control",
                    action === "setModel"
                        ? {
                              ...target,
                              action,
                              model: { providerId: provider().trim(), modelId: model().trim() },
                          }
                        : { ...target, action },
                );
            editing.set(false);
        });
    const roleLabel = () => {
        const r = m().role?.trim() ?? "";
        return r && r.toLowerCase() !== id.toLowerCase() ? r : "";
    };
    const modelSummary = () => formatMemberModelSummary(m().effectiveModel, m().desiredModel);
    const sublabel = () => {
        const parts: string[] = [];
        const summary = modelSummary();
        if (summary) parts.push(summary);
        if (m().target.readOnly) parts.push(tr("Read only"));
        return parts.join(" · ");
    };
    const hasControl = () =>
        Boolean(s.api()?.allows("swarm.member.control") && (m().target.bound || canRetire()));
    const canDiff = () =>
        Boolean(s.api()?.allows("swarm.member.diff") && destination(m()) && !s.busy());
    const openChanges = () =>
        void s.run(async () => {
            await s.session().diff(id);
            s.wide.set(true);
        });

    return (
        <View testID={"swarm.member." + id} class="gap-1">
            <View
                testID={"swarm.member.row." + id}
                class="flex-row items-center min-h-[48px] rounded-(--radius-sm) px-2.5 py-1.5 gap-2 hover:bg-nav-hover"
            >
                <Button
                    testID={"swarm.open." + id}
                    accessibilityLabel={[id, roleLabel(), memberStateLabel(m())].filter(Boolean).join(" · ")}
                    disabled={!destination(m())}
                    onPress={() => void s.drill(m())}
                    class="flex-1 min-w-0 flex-row items-center gap-2.5 py-0.5 rounded-(--radius-nav) focus-visible:border-foreground focus-visible:border"
                >
                    <View class={memberDotClass(m())} />
                    <View class="flex-1 min-w-0 gap-0.5">
                        <View class="flex-row items-center gap-1.5 min-w-0">
                            <Text class="text-[13px] font-semibold text-foreground truncate">{id}</Text>
                            {() =>
                                roleLabel() ? (
                                    <Text class="text-xs text-muted-foreground truncate">
                                        · {roleLabel()}
                                    </Text>
                                ) : null
                            }
                        </View>
                        {() => {
                            const sub = sublabel();
                            return sub ? (
                                <Text class="text-xs text-muted-foreground truncate">{sub}</Text>
                            ) : null;
                        }}
                    </View>
                    <Text class={memberStateTextClass(m())}>{memberStateLabel(m())}</Text>
                </Button>
                <DropdownMenu
                    placement="bottom"
                    align="end"
                    size="sm"
                    contentClass="min-w-[164px]"
                    trigger={
                        <LongbridgeButton
                            variant="ghost"
                            size="xs"
                            iconOnly
                            testID={"swarm.menu." + id}
                            accessibilityLabel={tr("More options") + " · " + id}
                        >
                            <Icon
                                icon={Ellipsis}
                                size={14}
                                class={iconClassFor(colorScheme(), "muted")}
                            />
                        </LongbridgeButton>
                    }
                >
                    <DropdownMenuItem
                        testID={"swarm.menu.open." + id}
                        disabled={!destination(m())}
                        onSelect={() => void s.drill(m())}
                    >
                        <Icon
                            icon={MessageSquare}
                            size={14}
                            class={iconClassFor(colorScheme(), "default")}
                        />
                        {tr("Open chat")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                        testID={"swarm.changes." + id}
                        disabled={!canDiff()}
                        onSelect={openChanges}
                    >
                        <Icon
                            icon={FileDiff}
                            size={14}
                            class={iconClassFor(colorScheme(), "default")}
                        />
                        {tr("Changes")}
                    </DropdownMenuItem>
                    {() =>
                        hasControl() && m().target.bound ? (
                            <DropdownMenuItem
                                testID={"swarm.control." + id}
                                disabled={!s.canWrite()}
                                onSelect={() => control(m().state === "working" ? "interrupt" : "wake")}
                            >
                                <Icon
                                    icon={m().state === "working" ? Square : Play}
                                    size={13}
                                    class={iconClassFor(colorScheme(), "default")}
                                />
                                {m().state === "working" ? tr("Interrupt") : tr("Wake")}
                            </DropdownMenuItem>
                        ) : null
                    }
                    {() =>
                        hasControl() && m().target.bound && !props.quick ? (
                            <DropdownMenuItem
                                testID={"swarm.setModel." + id}
                                disabled={!s.canWrite()}
                                onSelect={toggleModel}
                            >
                                <Icon
                                    icon={SlidersHorizontal}
                                    size={14}
                                    class={iconClassFor(colorScheme(), "default")}
                                />
                                {tr("Set model")}
                            </DropdownMenuItem>
                        ) : null
                    }
                    {() =>
                        hasControl() && !props.quick && canRetire() ? (
                            <DropdownMenuSeparator />
                        ) : null
                    }
                    {() =>
                        hasControl() && !props.quick && canRetire() ? (
                            <DropdownMenuItem
                                variant="destructive"
                                testID={"swarm.retire." + id}
                                disabled={!s.canWrite()}
                                onSelect={() => control("retire")}
                            >
                                <Icon icon={UserMinus} size={14} class="text-destructive" />
                                {tr("Retire")}
                            </DropdownMenuItem>
                        ) : null
                    }
                </DropdownMenu>
            </View>
            {() =>
                props.quick
                    ? s.current()?.openAsks
                          .filter(
                              (ask) =>
                                  (ask.source === "board_ask"
                                      ? ask.targetMemberId
                                      : ask.memberId) === id,
                          )
                          .map((ask) => (
                              <Text class="text-xs text-warning px-2.5">{ask.summary}</Text>
                          ))
                    : null
            }
            {() =>
                editing() && hasControl() && m().target.bound ? (
                    <View
                        testID={"swarm.modelEditor." + id}
                        class="gap-1.5 mx-2.5 mb-1 p-2.5 rounded-(--radius-sm) border border-border bg-surface"
                    >
                        <Input
                            value={provider()}
                            placeholder={tr("Provider ID")}
                            accessibilityLabel={tr("Provider ID")}
                            onChange={(e) => provider.set(e.value)}
                        />
                        <Input
                            value={model()}
                            placeholder={tr("Model ID")}
                            accessibilityLabel={tr("Model ID")}
                            onChange={(e) => model.set(e.value)}
                        />
                        <View class="flex-row items-center gap-1.5 pt-0.5">
                            <SurfaceButton
                                variant="secondary"
                                compact
                                label={tr("Save")}
                                disabled={!s.canWrite() || !model().trim() || !provider().trim()}
                                onPress={() => control("setModel")}
                            />
                            <Action label={tr("Cancel")} onPress={() => editing.set(false)} />
                        </View>
                    </View>
                ) : null
            }
        </View>
    );
}

function Members(props: { swarm: DesktopSwarm }) {
    const s = props.swarm;
    const name = signal(""),
        role = signal(""),
        brief = signal(""),
        readOnly = signal(true),
        showRetired = signal(false),
        adding = signal(false);
    const retired = () => s.current()?.members.filter((m) => m.state === "retired") ?? [];
    return (
        <View testID="swarm.members" class="gap-1.5 pt-2">
            {s.api()?.allows("swarm.member.spawn") ? (
                <View class="flex-row items-center pb-1">
                    <SurfaceButton
                        testID="swarm.addMember"
                        variant="secondary"
                        icon={adding() ? undefined : Plus}
                        label={adding() ? tr("Cancel") : tr("Add member")}
                        disabled={!s.canWrite()}
                        onPress={() => adding.set(!adding())}
                    />
                </View>
            ) : null}
            {() =>
                adding() ? (
                    <View class="gap-2 p-2.5 mb-1 rounded-(--radius-sm) border border-border bg-surface">
                        <Input
                            value={name()}
                            placeholder={tr("Name")}
                            accessibilityLabel={tr("Name")}
                            onChange={(e) => name.set(e.value)}
                        />
                        <Input
                            value={role()}
                            placeholder={tr("Role")}
                            accessibilityLabel={tr("Role")}
                            onChange={(e) => role.set(e.value)}
                        />
                        <Input
                            value={brief()}
                            placeholder={tr("Brief")}
                            accessibilityLabel={tr("Brief")}
                            onChange={(e) => brief.set(e.value)}
                        />
                        <Checkbox checked={readOnly()} onChange={(e) => readOnly.set(e.checked)}>
                            {tr("Read only")}
                        </Checkbox>
                        <View class="flex-row items-center gap-1.5">
                            <SurfaceButton
                                variant="secondary"
                                compact
                                label={tr("Start member")}
                                disabled={!s.canWrite() || !name().trim() || !role().trim() || !brief().trim()}
                                onPress={() =>
                                    void s.run(async () => {
                                        await s.api()!.call("swarm.member.spawn", {
                                            swarmId: s.session().swarmId,
                                            name: name().trim(),
                                            role: role().trim(),
                                            brief: brief().trim(),
                                            readOnly: readOnly(),
                                            workspaceMode: "inherit",
                                            contextMode: "fresh",
                                        });
                                        adding.set(false);
                                        name.set("");
                                        role.set("");
                                        brief.set("");
                                    })
                                }
                            />
                        </View>
                    </View>
                ) : null
            }
            <Each of={s.current()?.members.filter((m) => m.state !== "retired")} key={(m) => m.memberId}>
                {(member) => <Member swarm={s} member={member} />}
            </Each>
            {() =>
                retired().length ? (
                    <View class="pt-1">
                        <Action
                            label={tr("Retired ({0})", retired().length)}
                            onPress={() => showRetired.set(!showRetired())}
                        />
                    </View>
                ) : null
            }
            <Each of={showRetired() ? retired() : []} key={(m) => m.memberId}>
                {(member) => <Member swarm={s} member={member} />}
            </Each>
        </View>
    );
}

function Changes(props: { swarm: DesktopSwarm }) {
    const s = props.swarm,
        diff = () => s.state().diff!;
    return (
        <View class="flex-1 gap-2" testID="swarm.changes">
            <View class="flex-row items-center gap-1.5">
                <Action label={tr("Back to members")} onPress={() => s.wide.set(false)} />
                <Text class="text-[13px] font-semibold text-foreground">
                    {diff().memberId} · {tr("Changes")}
                </Text>
            </View>
            {() => (diff().truncated ? <Text class="text-xs text-muted-foreground">{tr("Partial diff")}</Text> : null)}
            {() =>
                diff().cursor ? (
                    <Action
                        label={tr("Load more")}
                        disabled={s.busy()}
                        onPress={() => void s.run(() => s.session().diff(diff().memberId, true))}
                    />
                ) : null
            }
            {() =>
                diff().diff ? (
                    <DiffView
                        testID="swarm.patch"
                        accessibilityLabel={tr("Changes")}
                        patch={diff().diff}
                        layout="unified"
                        softWrap
                        class="flex-1 min-w-0"
                    />
                ) : (
                    <Text class="text-xs text-muted-foreground">{tr("No changes")}</Text>
                )
            }
        </View>
    );
}

export function Sidecar(props: { swarm: DesktopSwarm; collapse: () => void }) {
    const s = props.swarm,
        id = signal("");
    const boardCount = () => s.current()?.boardSeq ?? 0;
    const activeMemberCount = () =>
        s.current()?.members.filter((m) => m.state !== "retired").length ?? 0;
    const tabCount = (tab: (typeof tabs)[number]): number | undefined => {
        if (tab === "Board") return boardCount();
        if (tab === "Members") return activeMemberCount();
        return undefined;
    };

    return (
        <View testID="swarm.sidecar" class="flex-1 gap-2 p-3 bg-background">
            {() => {
                const snap = s.current();
                if (!snap) {
                    return (
                        <View class="flex-row items-center justify-end">
                            <Action testID="swarm.collapse" label={tr("Collapse")} onPress={props.collapse} />
                        </View>
                    );
                }
                const attention = snap.status === "open" && swarmAttentionCount(snap) > 0;
                return (
                    <View class="flex-row items-center gap-2">
                        <Text class="flex-1 min-w-0 text-[13px] font-semibold text-foreground truncate">
                            {snap.title || "Swarm"}
                        </Text>
                        <View class="flex-row items-center gap-1.5 shrink-0">
                            <View class={swarmStatusDotClass(snap)} />
                            <Text
                                class={
                                    attention
                                        ? "text-[11px] font-medium text-warning"
                                        : "text-[11px] font-medium text-muted-foreground"
                                }
                            >
                                {swarmStatusSummary(snap)}
                            </Text>
                        </View>
                        <Action testID="swarm.collapse" label={tr("Collapse")} onPress={props.collapse} />
                    </View>
                );
            }}
            {() =>
                s.error() || s.state().error ? (
                    <Text testID="swarm.error" class="text-xs text-muted-foreground">
                        {s.error() || s.state().error?.code}
                    </Text>
                ) : null
            }
            {() =>
                !s.visibleId() ? (
                    <View class="gap-2">
                        {s.api()?.allows("swarm.open") ? (
                            <Action
                                testID="swarm.start"
                                label={tr("Open Swarm for this chat")}
                                disabled={s.busy()}
                                onPress={() => void s.run(() => s.attach())}
                            />
                        ) : null}
                        {() =>
                            s.error() === "SWARM_CLOSED" && s.api()?.allows("swarm.open") ? (
                                <Action
                                    label={tr("Start new Swarm")}
                                    onPress={() => void s.run(() => s.attach(undefined, true))}
                                />
                            ) : null
                        }
                        <Input
                            accessibilityLabel={tr("Swarm ID")}
                            placeholder={tr("Swarm ID")}
                            value={id()}
                            onChange={(e) => id.set(e.value)}
                        />
                        <Action
                            label={tr("View Swarm")}
                            disabled={s.busy() || !id().trim()}
                            onPress={() => void s.run(() => s.attach(id().trim()))}
                        />
                    </View>
                ) : s.wide() ? (
                    <Changes swarm={s} />
                ) : (
                    <>
                        <Tabs
                            orientation="horizontal"
                            accessibilityLabel="Swarm"
                            class="flex-row items-center gap-1 border-b border-border"
                            indicatorStyle={{
                                height: 2,
                                bottom: 0,
                                backgroundColor: palette().text,
                            }}
                        >
                            {tabs.map((tab) => {
                                const count = () => tabCount(tab);
                                return (
                                    <Tab
                                        testID={"swarm.tab." + tab}
                                        selected={s.tab() === tab}
                                        accessibilityLabel={
                                            count() !== undefined ? `${tr(tab)} ${count()}` : tr(tab)
                                        }
                                        class="flex-row items-center justify-center gap-1 h-8 px-1.5 hover:bg-muted focus-visible:border-foreground focus-visible:border"
                                        onPress={() => {
                                            s.tab.set(tab);
                                            if ((tab === "Board" || tab === "Graph") && !s.state().loadingBoard &&
                                                (!s.state().board || (tab === "Graph" && s.state().board?.topic))) void s.board();
                                        }}
                                    >
                                        <Text
                                            class={
                                                s.tab() === tab
                                                    ? "text-xs font-medium text-foreground"
                                                    : "text-xs text-muted-foreground"
                                            }
                                        >
                                            {tr(tab)}
                                        </Text>
                                        {() => {
                                            const n = count();
                                            if (n === undefined) return null;
                                            return (
                                                <Text class="text-[11px] text-muted-foreground">
                                                    {String(n)}
                                                </Text>
                                            );
                                        }}
                                    </Tab>
                                );
                            })}
                        </Tabs>
                        <Scroll class="flex-1">
                            {() =>
                                s.tab() === "Overview" ? (
                                    <Overview swarm={s} />
                                ) : s.tab() === "Board" ? (
                                    <Board swarm={s} />
                                ) : s.tab() === "Graph" ? (
                                    <Graph swarm={s} card={member => <Member swarm={s} member={member} quick />} />
                                ) : (
                                    <Members swarm={s} />
                                )
                            }
                        </Scroll>
                    </>
                )
            }
        </View>
    );
}
