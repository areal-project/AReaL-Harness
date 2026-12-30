import { Scroll, Text, View, colorScheme, computed, signal } from "nsh";
import { Tab, Tabs, DiffView, Button } from "nsh/base";
import { Input, Checkbox } from "nsh-longbridge";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { SurfaceButton } from "../../ui-kit/SurfacePrimitives";
import { tr } from "../../shared/i18n";
import { destination } from "../../../client-ts/src/swarm/index.ts";
import type { SwarmMember, SwarmModel } from "../../../client-ts/generated/host-protocol.ts";
import { Graph } from "./Graph";
import type { DesktopSwarm } from "./desktop";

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
            {props.count ? tr("Needs you · {0}", props.count) : tr("No open asks")}
        </Text>
    );
}

export function Strip(props: { swarm: DesktopSwarm; expand: () => void }) {
    const s = props.swarm;
    return () => {
        const snap = s.current();
        if (!snap) return null;
        const count = snap.members.filter((m) => m.state !== "retired").length;
        return (
            <Button
                testID="swarm.strip"
                accessibilityLabel={tr("Expand Swarm")}
                onPress={props.expand}
                class="flex-row items-center h-[34px] px-3 gap-2 rounded-(--radius-sm) bg-surface hover:bg-muted focus-visible:border-foreground focus-visible:border"
            >
                <Text class="text-[13px] font-semibold text-foreground">Swarm</Text>
                <Text class="flex-1 text-xs text-muted-foreground">
                    {count === 1 ? tr("1 member") : tr("{0} members", count)} ·{" "}
                    {tr(snap.status)}
                </Text>
                <Attention count={snap.openAsks.length} />
                <Text class="text-xs text-muted-foreground">›</Text>
            </Button>
        );
    };
}

export function EntryPill(props: { swarm: DesktopSwarm; expand: () => void }) {
    return () => {
        const snap = props.swarm.current();
        if (!snap || snap.status !== "open") return null;
        const active = snap.members.filter(m => m.state === "working" || m.state === "starting").length;
        const attention = snap.openAsks.length || snap.members.filter(m =>
            m.state === "blocked" || m.blockedReason === "needs_user").length;
        const status = "Swarm · " + (active ? tr("{0} active", active) : tr("idle"));
        return (
            <Button testID="swarm.entry" onPress={props.expand}
                accessibilityLabel={status + (attention ? " · " + tr("Needs you · {0}", attention) : "")}
                class="absolute right-5 top-3 flex-row items-center gap-1.5 px-3 h-7 rounded-full bg-surface border border-border hover:bg-muted focus-visible:border-foreground">
                <Text class="text-xs font-medium text-foreground">{status}</Text>
                {attention ? (
                    <View class="flex-row items-center gap-1">
                        <View class="w-1.5 h-1.5 rounded-full bg-warning" />
                        <Text class="text-[11px] font-medium text-warning">{String(attention)}</Text>
                    </View>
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
                        <Text class="text-xs text-muted-foreground">
                            {snap().plan || tr("No plan yet")}
                        </Text>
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

function memberDotClass(state: SwarmMember["state"]): string {
    if (state === "working") return "w-1.5 h-1.5 rounded-full bg-foreground shrink-0";
    if (state === "blocked") return "w-1.5 h-1.5 rounded-full bg-warning shrink-0";
    return "w-1.5 h-1.5 rounded-full bg-muted-foreground shrink-0";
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
    const hasControl = () =>
        Boolean(s.api()?.allows("swarm.member.control") && (m().target.bound || canRetire()));

    return (
        <View testID={"swarm.member." + id} class="gap-1.5 py-2.5 border-b border-border">
            <View class="flex-row items-center gap-1.5">
                <View class={memberDotClass(m().state)} />
                <Text class="text-[13px] font-semibold text-foreground">{id}</Text>
                {() => (roleLabel() ? <Text class="text-xs text-muted-foreground">· {roleLabel()}</Text> : null)}
                <View class="flex-1" />
                <Text class="text-[11px] text-muted-foreground">
                    {tr(m().state)}
                    {m().target.readOnly ? " · " + tr("Read only") : ""}
                </Text>
            </View>
            {() => {
                const summary = modelSummary();
                const blocked = m().blockedReason;
                if (!summary && !blocked) return null;
                return (
                    <View class="flex-row flex-wrap items-center gap-1.5">
                        {summary ? <Text class="text-xs text-muted-foreground">{summary}</Text> : null}
                        {blocked ? <Text class="text-xs text-warning">{blocked}</Text> : null}
                    </View>
                );
            }}
            {() => props.quick ? s.current()?.openAsks.filter(ask =>
                (ask.source === "board_ask" ? ask.targetMemberId : ask.memberId) === id
            ).map(ask => <Text class="text-xs text-warning">{ask.summary}</Text>) : null}
            <View class="flex-row flex-wrap items-center gap-1">
                <Action
                    testID={"swarm.open." + id}
                    label={tr("Open chat")}
                    disabled={!destination(m())}
                    onPress={() => void s.drill(m())}
                />
                <Action
                    testID={"swarm.changes." + id}
                    label={tr("Changes")}
                    disabled={!s.api()?.allows("swarm.member.diff") || !destination(m()) || s.busy()}
                    onPress={() =>
                        void s.run(async () => {
                            await s.session().diff(id);
                            s.wide.set(true);
                        })
                    }
                />
                {() =>
                    hasControl() ? (
                        <>
                            {m().target.bound ? (
                                <>
                                    <Action
                                        label={m().state === "working" ? tr("Interrupt") : tr("Wake")}
                                        disabled={!s.canWrite()}
                                        onPress={() => control(m().state === "working" ? "interrupt" : "wake")}
                                    />
                                    {props.quick ? null : <Action
                                        label={tr("Set model")}
                                        disabled={!s.canWrite()}
                                        onPress={toggleModel}
                                    />}
                                </>
                            ) : null}
                            {!props.quick && canRetire() ? (
                                <Action
                                    label={tr("Retire")}
                                    disabled={!s.canWrite()}
                                    onPress={() => control("retire")}
                                />
                            ) : null}
                        </>
                    ) : null
                }
            </View>
            {() =>
                editing() && hasControl() && m().target.bound ? (
                    <View class="gap-1.5 pt-1">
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
                        <Action
                            label={tr("Save")}
                            disabled={!s.canWrite() || !model().trim() || !provider().trim()}
                            onPress={() => control("setModel")}
                        />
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
                <View class="flex-row items-center">
                    <Action
                        label={adding() ? tr("Cancel") : tr("Add member")}
                        disabled={!s.canWrite()}
                        onPress={() => adding.set(!adding())}
                    />
                </View>
            ) : null}
            {() =>
                adding() ? (
                    <View class="gap-1.5 pb-2 border-b border-border">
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
                        <Action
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
                ) : null
            }
            <Each of={s.current()?.members.filter((m) => m.state !== "retired")} key={(m) => m.memberId}>
                {(member) => <Member swarm={s} member={member} />}
            </Each>
            {() =>
                retired().length ? (
                    <Action
                        label={tr("Retired ({0})", retired().length)}
                        onPress={() => showRetired.set(!showRetired())}
                    />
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
    const swarmLive = () => {
        const snap = s.current();
        if (!snap || snap.status !== "open") return false;
        return snap.members.some((m) => m.state === "working");
    };
    const swarmStatusLabel = () => {
        const snap = s.current();
        if (!snap) return "";
        if (snap.status === "open") return swarmLive() ? tr("Live") : tr("Waiting");
        return tr(snap.status);
    };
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
                return (
                    <View class="flex-row items-center gap-2">
                        <Text class="flex-1 min-w-0 text-[13px] font-semibold text-foreground truncate">
                            {snap.title || "Swarm"}
                        </Text>
                        <View class="flex-row items-center gap-1.5 shrink-0">
                            <View
                                class={
                                    swarmLive()
                                        ? "w-1.5 h-1.5 rounded-full bg-foreground"
                                        : "w-1.5 h-1.5 rounded-full bg-muted-foreground"
                                }
                            />
                            <Text class="text-[11px] font-medium text-muted-foreground">
                                {swarmStatusLabel()}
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
