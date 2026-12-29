import { Scroll, Text, View, colorScheme, signal } from "nsh";
import { Tab, Tabs, DiffView, Button } from "nsh/base";
import { Input, Checkbox } from "nsh-longbridge";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { SurfaceButton } from "../../ui-kit/SurfacePrimitives";
import { tr } from "../../shared/i18n";
import { destination } from "../../../client-ts/src/swarm/index.ts";
import type { SwarmMember, SwarmModel } from "../../../client-ts/generated/host-protocol.ts";
import type { DesktopSwarm } from "./desktop";

const palette = () => surfacePalette(colorScheme());
const row = { flexDirection: "row" as const, alignItems: "center" as const, gap: 4 };
const section = () => ({
    gap: 8,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderColor: palette().border,
});
const meta = () => ({ fontSize: tokens.typography.meta, color: palette().muted });
const title = () => ({
    fontSize: tokens.typography.body,
    fontWeight: "600" as const,
    color: palette().text,
});
const modelName = (m?: SwarmModel) => (m ? m.providerId + " / " + m.modelId : "—");
const tabs = ["Overview", "Board", "Members"] as const;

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
        return (
            <Button
                testID="swarm.strip"
                accessibilityLabel={tr("Expand Swarm")}
                onPress={props.expand}
                class="hover:bg-muted focus-visible:border-foreground focus-visible:border"
                style={{
                    ...row,
                    height: 34,
                    paddingHorizontal: 12,
                    gap: 8,
                    borderRadius: tokens.radius.sm,
                    backgroundColor: palette().surface,
                }}
            >
                <Text style={title()}>Swarm</Text>
                <Text style={{ ...meta(), flex: 1 }}>
                    {tr("{0} members", snap.members.filter((m) => m.state !== "retired").length)} ·{" "}
                    {tr(snap.status)}
                </Text>
                <Attention count={snap.openAsks.length} />
                <Text style={meta()}>›</Text>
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
            <View testID="swarm.breadcrumb" style={{ ...row, paddingHorizontal: 12 }}>
                <Action
                    label={tr("Parent")}
                    testID="swarm.parent"
                    onPress={() => void s.drill(parent)}
                />
                <Text style={meta()}>›</Text>
                <Text style={title()}>{m.memberId}</Text>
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
                <View testID={"swarm.ask." + ask.source} style={section()}>
                    <Text style={meta()}>
                        {id} · {board ? tr("Question") : tr("Pending interaction")}
                    </Text>
                    <Text style={title()}>{ask.summary}</Text>
                    <View style={row}>
                        <Action
                            testID={board ? "swarm.reply" : "swarm.reviewInteraction"}
                            label={board ? tr("Reply") : tr("Review in chat")}
                            disabled={
                                !target ||
                                !destination(target) ||
                                (board && (!s.canWrite() || !s.api()?.allows("swarm.member.send")))
                            }
                            onPress={() =>
                                void s.drill(target!, board ? ask : undefined)
                            }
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
        <View testID="swarm.overview" style={{ gap: 8 }}>
            <View style={section()}>
                <Text style={title()}>{snap().title}</Text>
                <Text style={meta()}>
                    {tr(snap().status)} · {tr("Revision {0}", snap().metaRevision)}
                </Text>
                {snap().brief ? (
                    <Text style={{ color: palette().text }}>{snap().brief}</Text>
                ) : null}
            </View>
            <Attention count={snap().openAsks.length} />
            <Asks swarm={s} />
            <View style={section()}>
                <Text style={title()}>{tr("Plan")}</Text>
                {() =>
                    editing() ? (
                        <>
                            <Input
                                value={plan()}
                                accessibilityLabel={tr("Plan")}
                                onChange={(e) => plan.set(e.value)}
                            />
                            <View style={row}>
                                <Action
                                    label={tr("Save")}
                                    disabled={!s.canWrite()}
                                    onPress={() =>
                                        void s.run(async () => {
                                            await s
                                                .api()!
                                                .call("swarm.update", {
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
                        </>
                    ) : (
                        <>
                            <Text style={meta()}>{snap().plan || tr("No plan yet")}</Text>
                            {s.api()?.allows("swarm.update") && snap().status === "open" ? (
                                <Action
                                    label={tr("Edit plan")}
                                    onPress={() => {
                                        revision = snap().metaRevision;
                                        plan.set(snap().plan ?? "");
                                        editing.set(true);
                                    }}
                                />
                            ) : null}
                        </>
                    )
                }
            </View>
            {snap().truncated ? <Text style={meta()}>{tr("Partial snapshot")}</Text> : null}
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
    );
}
function Board(props: { swarm: DesktopSwarm }) {
    const s = props.swarm;
    const board = () => s.state().board;
    const topic = signal(board()?.topic ?? "");
    const load = (more = false) =>
        void s.board(more ? board()?.topic : topic().trim() || undefined, more);
    return (
        <View testID="swarm.board" style={{ gap: 8 }}>
            <Asks swarm={s} />
            <View style={row}>
                <Input
                    style={{ flex: 1 }}
                    placeholder={tr("All topics")}
                    accessibilityLabel={tr("Topic")}
                    value={topic()}
                    onChange={(e) => topic.set(e.value)}
                />
                <Action label={tr("Filter")} onPress={() => load()} />
            </View>
            {() =>
                board()?.messages.map((m) => (
                    <View style={section()}>
                        <Text style={meta()}>
                            {m.senderId} · {m.topic} · #{m.boardSeq}
                        </Text>
                        <Text style={{ color: palette().text }}>{m.text}</Text>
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
                    <Text style={meta()}>{s.state().loadingBoard ? tr("Loading…") : tr("No messages")}</Text>
                ) : null
            }
        </View>
    );
}
function Member(props: { swarm: DesktopSwarm; member: () => SwarmMember }) {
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
    return (
        <View testID={"swarm.member." + id} style={section()}>
            <View style={row}>
                <Text style={{ ...title(), flex: 1 }}>{id}</Text>
                <Text style={meta()}>{tr(m().state)}</Text>
                {m().target.readOnly ? <Text style={meta()}>· {tr("Read only")}</Text> : null}
            </View>
            <Text style={meta()}>
                {m().role}
                {m().blockedReason ? " · " + m().blockedReason : ""}
            </Text>
            <Text style={meta()}>
                {tr("Effective")} {modelName(m().effectiveModel)}
            </Text>
            <Text style={meta()}>
                {tr("Desired")} {modelName(m().desiredModel)}
            </Text>
            <View style={{ ...row, flexWrap: "wrap" }}>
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
            </View>
            {s.api()?.allows("swarm.member.control") && (m().target.bound || canRetire()) ? (
                <>
                    <View style={{ ...row, flexWrap: "wrap" }}>
                        {m().target.bound ? (
                            <>
                                <Action
                                    label={m().state === "working" ? tr("Interrupt") : tr("Wake")}
                                    disabled={!s.canWrite()}
                                    onPress={() => control(m().state === "working" ? "interrupt" : "wake")}
                                />
                                <Action
                                    label={tr("Set model")}
                                    disabled={!s.canWrite()}
                                    onPress={toggleModel}
                                />
                            </>
                        ) : null}
                        {canRetire() ? (
                            <Action
                                label={tr("Retire")}
                                disabled={!s.canWrite()}
                                onPress={() => control("retire")}
                            />
                        ) : null}
                    </View>
                    {() =>
                        editing() && m().target.bound ? (
                            <>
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
                                    disabled={
                                        !s.canWrite() || !model().trim() || !provider().trim()
                                    }
                                    onPress={() => control("setModel")}
                                />
                            </>
                        ) : null
                    }
                </>
            ) : null}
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
        <View testID="swarm.members" style={{ gap: 8 }}>
            {s.api()?.allows("swarm.member.spawn") ? (
                <Action
                    label={adding() ? tr("Cancel") : tr("Add member")}
                    disabled={!s.canWrite()}
                    onPress={() => adding.set(!adding())}
                />
            ) : null}
            {() =>
                adding() ? (
                    <>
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
                            disabled={
                                !s.canWrite() || !name().trim() || !role().trim() || !brief().trim()
                            }
                            onPress={() =>
                                void s.run(async () => {
                                    await s
                                        .api()!
                                        .call("swarm.member.spawn", {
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
                    </>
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
        <View style={{ flex: 1, gap: 8 }} testID="swarm.changes">
            <View style={row}>
                <Action label={tr("Back to members")} onPress={() => s.wide.set(false)} />
                <Text style={title()}>
                    {diff().memberId} · {tr("Changes")}
                </Text>
            </View>
            {() => (diff().truncated ? <Text style={meta()}>{tr("Partial diff")}</Text> : null)}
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
                        style={{ flex: 1, minWidth: 0 }}
                    />
                ) : (
                    <Text style={meta()}>{tr("No changes")}</Text>
                )
            }
        </View>
    );
}
export function Sidecar(props: { swarm: DesktopSwarm; collapse: () => void }) {
    const s = props.swarm,
        id = signal("");
    return (
        <View
            testID="swarm.sidecar"
            style={{ flex: 1, gap: 8, padding: 12, backgroundColor: palette().bg }}
        >
            <View style={row}>
                <Text style={{ ...title(), flex: 1 }}>Swarm</Text>
                <Action testID="swarm.collapse" label={tr("Collapse")} onPress={props.collapse} />
            </View>
            {() =>
                s.error() || s.state().error ? (
                    <Text testID="swarm.error" style={meta()}>
                        {s.error() || s.state().error?.code}
                    </Text>
                ) : null
            }
            {() =>
                !s.visibleId() ? (
                    <>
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
                    </>
                ) : s.wide() ? (
                    <Changes swarm={s} />
                ) : (
                    <>
                        <Tabs
                            orientation="horizontal"
                            accessibilityLabel="Swarm"
                            style={row}
                            indicatorStyle={{
                                height: 2,
                                bottom: 0,
                                backgroundColor: palette().text,
                            }}
                        >
                            {tabs.map((tab) => (
                                <Tab
                                    testID={"swarm.tab." + tab}
                                    selected={s.tab() === tab}
                                    accessibilityLabel={tr(tab)}
                                    class="hover:bg-muted focus-visible:border-foreground focus-visible:border"
                                    style={{
                                        height: 32,
                                        justifyContent: "center",
                                        alignItems: "center",
                                        flex: 1,
                                    }}
                                    onPress={() => {
                                        s.tab.set(tab);
                                        if (tab === "Board" && !s.state().board)
                                            void s.board();
                                    }}
                                >
                                    <Text
                                        style={{
                                            ...meta(),
                                            color:
                                                s.tab() === tab ? palette().text : palette().muted,
                                        }}
                                    >
                                        {tr(tab)}
                                    </Text>
                                </Tab>
                            ))}
                        </Tabs>
                        <Scroll style={{ flex: 1 }}>
                            {() =>
                                s.tab() === "Overview" ? (
                                    <Overview swarm={s} />
                                ) : s.tab() === "Board" ? (
                                    <Board swarm={s} />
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
