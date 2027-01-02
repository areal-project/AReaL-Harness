import { Scroll, Text, View, colorScheme, computed, signal } from "nsh";
import { Tab, Tabs, DiffView, Button } from "nsh/base";
import { Icon } from "nsh-icon";
import {
    Ellipsis,
    FileDiff,
    GitBranch,
    Hash,
    MessageSquare,
    PanelRightClose,
    Play,
    Plus,
    Search,
    SlidersHorizontal,
    Square,
    UserMinus,
    X,
} from "nsh-icon-lucide";
import {
    Button as LongbridgeButton,
    Checkbox,
    DropdownMenu,
    DropdownMenuItem,
    DropdownMenuSeparator,
    Input,
    InputGroup,
    InputGroupAddon,
    InputGroupButton,
    Textarea,
    Tooltip,
} from "nsh-longbridge";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { iconClassFor } from "../../ui-kit/design";
import { floatingMaterialStyle } from "../../ui-kit/material";
import { SurfaceButton } from "../../ui-kit/SurfacePrimitives";
import { tr, uiLocale } from "../../shared/i18n";
import {
    defaultMemberWorkspaceMode,
    destination,
    matchMemberWorktree,
    swarmWorktreeBadge,
} from "../../../client-ts/src/swarm/index.ts";
import type { SwarmMember, SwarmModel, SwarmSnapshot } from "../../../client-ts/generated/host-protocol.ts";
import type { WorktreeItem } from "../../generated/domains/worktree";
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

function EntryPill(props: { swarm: DesktopSwarm; expand: () => void }) {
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
                class="shrink-0 flex-row items-center gap-1.5 px-3 h-7 rounded-full bg-surface border border-border hover:bg-muted focus-visible:border-foreground"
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

export function SwarmHeader(props: { swarm: DesktopSwarm; expand?: () => void }) {
    return (
        <View class="flex-row items-center px-3 gap-2">
            <View class="flex-1 min-w-0 overflow-hidden">
                <Breadcrumb swarm={props.swarm} />
            </View>
            {props.expand ? (
                <View class="py-1">
                    <EntryPill swarm={props.swarm} expand={props.expand} />
                </View>
            ) : null}
        </View>
    );
}

function Breadcrumb(props: { swarm: DesktopSwarm }) {
    const s = props.swarm;
    return () => {
        const m = s.member(),
            parent = s.current()?.members.find((m) => m.memberId === "coordinator");
        if (!parent || !m || (m === parent && !s.reply())) return null;
        return (
            <View testID="swarm.breadcrumb" class="flex-row items-center gap-1">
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

function PlanEditor(props: {
    swarm: DesktopSwarm;
    value: () => string;
    saving: () => boolean;
    onChange: (value: string) => void;
    onCancel: () => void;
    onSave: () => void;
}) {
    const looksStructured = () => /^\s*[\[{]/.test(props.value());
    return (
        <View testID="swarm.plan.editorCard" class="gap-1.5">
            <Textarea
                testID="swarm.plan.editor"
                size="sm"
                autoFocus
                value={props.value()}
                disabled={props.saving()}
                accessibilityLabel={tr("Plan")}
                placeholder={tr("Outline goals, tasks, or structured JSON plan…")}
                class={
                    looksStructured()
                        ? "min-h-[120px] max-h-[260px] rounded-md bg-background text-xs font-mono"
                        : "min-h-[120px] max-h-[260px] rounded-md bg-background text-xs"
                }
                onChange={(e) => props.onChange(e.value)}
            />
            <View class="flex-row justify-end items-center gap-2 pt-1.5">
                <LongbridgeButton
                    testID="swarm.plan.cancel"
                    size="xs"
                    variant="ghost"
                    disabled={props.saving()}
                    onPress={props.onCancel}
                >
                    {tr("Cancel")}
                </LongbridgeButton>
                <LongbridgeButton
                    testID="swarm.plan.save"
                    size="xs"
                    variant="default"
                    loading={props.saving()}
                    disabled={!props.swarm.canWrite() || props.saving()}
                    onPress={props.onSave}
                >
                    {tr("Save")}
                </LongbridgeButton>
            </View>
        </View>
    );
}

function Overview(props: { swarm: DesktopSwarm }) {
    const s = props.swarm;
    const snap = () => s.current()!;
    const editing = signal(false),
        plan = signal(""),
        saving = signal(false);
    let revision = 0;
    const savePlan = () => {
        if (!s.canWrite() || saving()) return;
        saving.set(true);
        void s.run(async () => {
            try {
                await s.api()!.call("swarm.update", {
                    swarmId: snap().swarmId,
                    expectedMetaRevision: revision,
                    plan: plan(),
                });
                editing.set(false);
            } finally {
                saving.set(false);
            }
        });
    };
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
                        <PlanEditor
                            swarm={s}
                            value={plan}
                            saving={saving}
                            onChange={(value) => plan.set(value)}
                            onCancel={() => editing.set(false)}
                            onSave={savePlan}
                        />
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
        <View class="pb-2 border-b border-border">
            <View
                testID="swarm.post.composer"
                class="rounded-md border border-input bg-surface overflow-hidden"
            >
                <View class="px-2.5 pt-2 pb-1.5">
                    <Textarea
                        testID="swarm.post.text"
                        variant="unstyled"
                        size="sm"
                        value={text()}
                        placeholder={tr("Post to board…")}
                        accessibilityLabel={tr("Post to board…")}
                        class="min-h-[56px] max-h-[140px] text-xs text-foreground"
                        onChange={(e) => text.set(e.value)}
                    />
                </View>
                <View class="border-t border-border px-2 py-1.5 flex-row items-center gap-1.5">
                    <View class="flex-1 min-w-0 flex-row items-center gap-1">
                        <Icon icon={Hash} size={12} class={iconClassFor(colorScheme(), "muted")} />
                        <Input
                            size="xs"
                            variant="unstyled"
                            class="flex-1 min-w-0 text-xs text-foreground"
                            value={topic()}
                            placeholder={tr("Post topic")}
                            accessibilityLabel={tr("Post topic")}
                            onChange={(e) => topic.set(e.value)}
                        />
                    </View>
                    <Text class="text-[11px] text-muted-foreground px-1.5 py-0.5 rounded bg-muted shrink-0">
                        @member
                    </Text>
                    <LongbridgeButton
                        testID="swarm.post"
                        size="xs"
                        variant="default"
                        onPress={post}
                        disabled={!s.canWrite() || !text().trim()}
                    >
                        {tr("Post")}
                    </LongbridgeButton>
                </View>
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
            <InputGroup testID="swarm.board.filter" size="xs" class="rounded-md bg-surface">
                <InputGroupAddon align="inlineStart">
                    <Icon icon={Search} size={12} class={iconClassFor(colorScheme(), "muted")} />
                </InputGroupAddon>
                <Input
                    role="search"
                    placeholder={tr("All topics")}
                    accessibilityLabel={tr("Topic")}
                    value={topic()}
                    onChange={(e) => topic.set(e.value)}
                    onSubmit={() => load()}
                    onKeyPress={(e) => {
                        if (e.key === "Escape" && topic()) {
                            topic.set("");
                            load();
                        }
                    }}
                />
                <InputGroupAddon align="inlineEnd">
                    {() =>
                        topic() ? (
                            <InputGroupButton
                                iconOnly
                                testID="swarm.board.filter.clear"
                                accessibilityLabel={tr("Clear topic filter")}
                                onPress={() => {
                                    topic.set("");
                                    load();
                                }}
                            >
                                <Icon icon={X} size={11} class={iconClassFor(colorScheme(), "muted")} />
                            </InputGroupButton>
                        ) : null
                    }
                    <InputGroupButton
                        testID="swarm.board.filter.apply"
                        variant="secondary"
                        onPress={() => load()}
                    >
                        {tr("Filter")}
                    </InputGroupButton>
                </InputGroupAddon>
            </InputGroup>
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

function badgeSuffixLabel(suffix: string): string {
    switch (suffix) {
        case "Setting up":
            return tr("Setting up");
        case "Setup failed":
            return tr("Setup failed");
        case "Merged":
            return tr("Merged");
        case "Pushed":
            return tr("Pushed");
        case "Archived":
            return tr("Archived");
        default:
            return suffix;
    }
}

function Member(props: {
    swarm: DesktopSwarm;
    member: () => SwarmMember;
    quick?: boolean;
    worktrees?: () => readonly WorktreeItem[];
    onOpenMemberChanges?: (member: SwarmMember) => void;
}) {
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
    const worktree = () => {
        if (id === "coordinator") return null;
        const rows = props.worktrees?.();
        if (!rows?.length) return null;
        const matched = matchMemberWorktree(rows, m());
        if (!matched) return null;
        const coord = s.current()?.members.find((entry) => entry.memberId === "coordinator");
        if (
            coord &&
            !m().target.worktreeRef &&
            coord.target.executionProjectId &&
            m().target.executionProjectId === coord.target.executionProjectId &&
            matched.threadId &&
            m().target.threadId &&
            matched.threadId !== m().target.threadId
        ) {
            return null;
        }
        return matched;
    };
    const worktreeBadge = () => swarmWorktreeBadge(worktree());
    const hasWorktree = () => id !== "coordinator" && Boolean(m().target.worktreeRef || worktree());
    const hasControl = () =>
        Boolean(s.api()?.allows("swarm.member.control") && (m().target.bound || canRetire()));
    const canDiff = () =>
        Boolean(s.api()?.allows("swarm.member.diff") && destination(m()) && !s.busy());
    const openChanges = () =>
        void s.run(async () => {
            await s.session().diff(id);
            s.wide.set(true);
        });
    const openMemberLanding = () =>
        void (async () => {
            const current = m();
            if (!destination(current)) return;
            await s.drill(current);
            if (!s.error() && s.member()?.memberId === current.memberId) {
                props.onOpenMemberChanges?.(current);
            }
        })();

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
                        {() => {
                            const badge = worktreeBadge();
                            if (!badge) return null;
                            const suffix = badge.suffix ? badgeSuffixLabel(badge.suffix) : "";
                            const label = suffix ? `${badge.branch} · ${suffix}` : badge.branch;
                            return (
                                <Text
                                    testID={"swarm.worktree." + id}
                                    class={
                                        badge.tone === "warn"
                                            ? "font-mono text-[11px] text-warning truncate"
                                            : "font-mono text-[11px] text-muted-foreground truncate"
                                    }
                                >
                                    {label}
                                </Text>
                            );
                        }}
                    </View>
                    <Text class={memberStateTextClass(m())}>{memberStateLabel(m())}</Text>
                </Button>
                <DropdownMenu
                    contentStyle={floatingMaterialStyle(colorScheme(), "native")}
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
                        hasWorktree() ? (
                            <DropdownMenuItem
                                testID={"swarm.land." + id}
                                disabled={!destination(m()) || s.busy()}
                                onSelect={openMemberLanding}
                            >
                                <Icon
                                    icon={GitBranch}
                                    size={14}
                                    class={iconClassFor(colorScheme(), "default")}
                                />
                                {tr("Review & land")}
                            </DropdownMenuItem>
                        ) : null
                    }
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
                        class="gap-2 mx-2.5 mb-1 p-2.5 rounded-md border border-border bg-surface"
                    >
                        <Input
                            size="sm"
                            class="rounded-md text-xs"
                            value={provider()}
                            placeholder={tr("Provider ID")}
                            accessibilityLabel={tr("Provider ID")}
                            onChange={(e) => provider.set(e.value)}
                            onSubmit={() => {
                                if (s.canWrite() && model().trim() && provider().trim()) {
                                    control("setModel");
                                }
                            }}
                        />
                        <Input
                            size="sm"
                            class="rounded-md text-xs"
                            value={model()}
                            placeholder={tr("Model ID")}
                            accessibilityLabel={tr("Model ID")}
                            onChange={(e) => model.set(e.value)}
                            onSubmit={() => {
                                if (s.canWrite() && model().trim() && provider().trim()) {
                                    control("setModel");
                                }
                            }}
                        />
                        <View class="flex-row justify-end items-center gap-1.5 pt-0.5">
                            <LongbridgeButton size="xs" variant="ghost" onPress={() => editing.set(false)}>
                                {tr("Cancel")}
                            </LongbridgeButton>
                            <LongbridgeButton
                                size="xs"
                                variant="default"
                                disabled={!s.canWrite() || !model().trim() || !provider().trim()}
                                onPress={() => control("setModel")}
                            >
                                {tr("Save")}
                            </LongbridgeButton>
                        </View>
                    </View>
                ) : null
            }
        </View>
    );
}

function Members(props: {
    swarm: DesktopSwarm;
    worktrees?: () => readonly WorktreeItem[];
    onOpenMemberChanges?: (member: SwarmMember) => void;
}) {
    const s = props.swarm;
    const name = signal(""),
        role = signal(""),
        brief = signal(""),
        readOnly = signal(true),
        workspaceMode = signal<"inherit" | "worktree">(defaultMemberWorkspaceMode(true)),
        workspaceTouched = signal(false),
        showRetired = signal(false),
        adding = signal(false);
    const resetForm = () => {
        adding.set(false);
        name.set("");
        role.set("");
        brief.set("");
        readOnly.set(true);
        workspaceMode.set(defaultMemberWorkspaceMode(true));
        workspaceTouched.set(false);
    };
    const retired = () => s.current()?.members.filter((m) => m.state === "retired") ?? [];
    return (
        <View testID="swarm.members" class="gap-1.5 pt-2">
            {s.api()?.allows("swarm.member.spawn") ? (
                <View class="flex-row items-center pb-1">
                    <LongbridgeButton
                        testID="swarm.addMember"
                        size="xs"
                        variant="outline"
                        selected={adding()}
                        disabled={!s.canWrite()}
                        onPress={() => {
                            if (adding()) resetForm();
                            else adding.set(true);
                        }}
                    >
                        <Icon icon={Plus} size={12} class={iconClassFor(colorScheme(), "default")} />
                        {tr("Add member")}
                    </LongbridgeButton>
                </View>
            ) : null}
            {() =>
                adding() ? (
                    <View
                        testID="swarm.addMember.form"
                        class="gap-2 p-2.5 mb-1 rounded-md border border-border bg-surface"
                    >
                        <Input
                            size="sm"
                            class="rounded-md text-xs"
                            value={name()}
                            placeholder={tr("Name")}
                            accessibilityLabel={tr("Name")}
                            onChange={(e) => name.set(e.value)}
                        />
                        <Input
                            size="sm"
                            class="rounded-md text-xs"
                            value={role()}
                            placeholder={tr("Role")}
                            accessibilityLabel={tr("Role")}
                            onChange={(e) => role.set(e.value)}
                        />
                        <Textarea
                            testID="swarm.member.brief"
                            size="sm"
                            class="min-h-[72px] max-h-[160px] rounded-md text-xs"
                            value={brief()}
                            placeholder={tr("Brief")}
                            accessibilityLabel={tr("Brief")}
                            onChange={(e) => brief.set(e.value)}
                        />
                        <Checkbox
                            testID="swarm.add.readOnly"
                            accessibilityLabel={tr("Read only")}
                            checked={readOnly()}
                            onChange={(e) => {
                                readOnly.set(e.checked);
                                if (!workspaceTouched()) {
                                    workspaceMode.set(defaultMemberWorkspaceMode(e.checked));
                                }
                            }}
                        >
                            {tr("Read only")}
                        </Checkbox>
                        <Checkbox
                            testID="swarm.add.worktree"
                            accessibilityLabel={tr("Isolated worktree")}
                            checked={workspaceMode() === "worktree"}
                            onChange={(e) => {
                                workspaceTouched.set(true);
                                workspaceMode.set(e.checked ? "worktree" : "inherit");
                            }}
                        >
                            {tr("Isolated worktree")}
                        </Checkbox>
                        <View class="flex-row justify-end items-center gap-1.5 pt-0.5">
                            <LongbridgeButton size="xs" variant="ghost" onPress={resetForm}>
                                {tr("Cancel")}
                            </LongbridgeButton>
                            <LongbridgeButton
                                testID="swarm.member.start"
                                size="xs"
                                variant="default"
                                disabled={!s.canWrite() || !name().trim() || !role().trim() || !brief().trim()}
                                onPress={() =>
                                    void s.run(async () => {
                                        await s.api()!.call("swarm.member.spawn", {
                                            swarmId: s.session().swarmId,
                                            name: name().trim(),
                                            role: role().trim(),
                                            brief: brief().trim(),
                                            readOnly: readOnly(),
                                            workspaceMode: workspaceMode(),
                                            contextMode: "fresh",
                                        });
                                        resetForm();
                                    })
                                }
                            >
                                {tr("Start member")}
                            </LongbridgeButton>
                        </View>
                    </View>
                ) : null
            }
            <Each of={s.current()?.members.filter((m) => m.state !== "retired")} key={(m) => m.memberId}>
                {(member) => (
                    <Member
                        swarm={s}
                        member={member}
                        worktrees={props.worktrees}
                        onOpenMemberChanges={props.onOpenMemberChanges}
                    />
                )}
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
                {(member) => (
                    <Member
                        swarm={s}
                        member={member}
                        worktrees={props.worktrees}
                        onOpenMemberChanges={props.onOpenMemberChanges}
                    />
                )}
            </Each>
        </View>
    );
}

function CollapseButton(props: { onPress: () => void }) {
    return (
        <LongbridgeButton
            variant="ghost"
            size="xs"
            iconOnly
            class="w-6 h-6 shrink-0"
            testID="swarm.collapse"
            accessibilityLabel={tr("Collapse")}
            tooltip={<Tooltip>{tr("Collapse")}</Tooltip>}
            onPress={props.onPress}
        >
            <Icon icon={PanelRightClose} size={13} class={iconClassFor(colorScheme(), "muted")} />
        </LongbridgeButton>
    );
}

function Changes(props: { swarm: DesktopSwarm; collapse: () => void }) {
    const s = props.swarm,
        diff = () => s.state().diff!;
    return (
        <View class="flex-1 gap-2 p-3" testID="swarm.changes">
            <View class="flex-row items-center justify-between gap-1.5">
                <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                    <Action label={tr("Back to members")} onPress={() => s.wide.set(false)} />
                    <Text class="text-[13px] font-semibold text-foreground truncate">
                        {diff().memberId} · {tr("Changes")}
                    </Text>
                </View>
                <CollapseButton onPress={props.collapse} />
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

export function Sidecar(props: {
    swarm: DesktopSwarm;
    collapse: () => void;
    worktrees?: () => readonly WorktreeItem[];
    onOpenMemberChanges?: (member: SwarmMember) => void;
}) {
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
        <View testID="swarm.sidecar" class="flex-1 bg-background">
            {() =>
                s.error() || s.state().error ? (
                    <Text testID="swarm.error" class="px-3 pt-2 text-xs text-muted-foreground">
                        {s.error() || s.state().error?.code}
                    </Text>
                ) : null
            }
            {() =>
                !s.visibleId() ? (
                    <View class="gap-2 p-3">
                        <View class="flex-row items-center justify-end">
                            <CollapseButton onPress={props.collapse} />
                        </View>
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
                        <View class="flex-row items-center gap-1.5">
                            <Input
                                size="sm"
                                class="rounded-md text-xs flex-1 min-w-0"
                                accessibilityLabel={tr("Swarm ID")}
                                placeholder={tr("Swarm ID")}
                                value={id()}
                                onChange={(e) => id.set(e.value)}
                                onSubmit={() => {
                                    if (!s.busy() && id().trim()) void s.run(() => s.attach(id().trim()));
                                }}
                            />
                            <LongbridgeButton
                                size="sm"
                                variant="secondary"
                                disabled={s.busy() || !id().trim()}
                                onPress={() => void s.run(() => s.attach(id().trim()))}
                            >
                                {tr("View Swarm")}
                            </LongbridgeButton>
                        </View>
                    </View>
                ) : s.wide() ? (
                    <Changes swarm={s} collapse={props.collapse} />
                ) : (
                    <>
                        <View class="flex-row items-center justify-between gap-2 px-2 border-b border-border">
                            <Tabs
                                orientation="horizontal"
                                accessibilityLabel="Swarm"
                                class="flex-row items-center gap-0.5 flex-1 min-w-0"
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
                            <View class="flex-row items-center gap-1.5 shrink-0">
                                {() => {
                                    const snap = s.current();
                                    if (!snap) return null;
                                    const attention = snap.status === "open" && swarmAttentionCount(snap) > 0;
                                    const title = snap.title?.trim();
                                    const customTitle = title && title !== "Swarm" ? title : undefined;
                                    return (
                                        <View
                                            testID="swarm.status"
                                            tooltip={customTitle ? <Tooltip>{customTitle}</Tooltip> : undefined}
                                            class="flex-row items-center gap-1 shrink-0"
                                        >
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
                                    );
                                }}
                                <CollapseButton onPress={props.collapse} />
                            </View>
                        </View>
                        <Scroll class="flex-1 px-3 pb-3">
                            {() =>
                                s.tab() === "Overview" ? (
                                    <Overview swarm={s} />
                                ) : s.tab() === "Board" ? (
                                    <Board swarm={s} />
                                ) : s.tab() === "Graph" ? (
                                    <Graph
                                        swarm={s}
                                        card={(member) => (
                                            <Member
                                                swarm={s}
                                                member={member}
                                                quick
                                                worktrees={props.worktrees}
                                                onOpenMemberChanges={props.onOpenMemberChanges}
                                            />
                                        )}
                                    />
                                ) : (
                                    <Members
                                        swarm={s}
                                        worktrees={props.worktrees}
                                        onOpenMemberChanges={props.onOpenMemberChanges}
                                    />
                                )
                            }
                        </Scroll>
                    </>
                )
            }
        </View>
    );
}
