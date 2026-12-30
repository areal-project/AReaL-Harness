import { mount, Storage } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "../../app-shell/AppShell";
import { createProductionAdapter } from "./ProductionMatrixApp";
import type { OpenSessionResult } from "../../features/chat/types";
import type { SwarmSnapshot, SwarmTarget } from "../../../client-ts/generated/host-protocol.ts";
import type {
    SwarmTransport,
    Method,
    Params,
    Result,
    Push,
} from "../../../client-ts/src/swarm/index.ts";

const host = createProductionAdapter("chat");
const target: SwarmTarget = {
    bound: true,
    logicalProjectId: "proj-areal",
    executionProjectId: "proj-areal",
    threadId: "thread-chrome",
    serviceGeneration: "svc-1",
    writable: true,
    readOnly: false,
    retiredReadable: true,
    capabilities: {
        supportsLoadSession: false,
        supportsResume: true,
        supportsFork: true,
        supportsConfigOptions: true,
        supportsMcpHttp: false,
        telemetryNullable: true,
    },
};
const snapshot: SwarmSnapshot = {
    swarmId: "audit",
    logicalProjectId: "proj-areal",
    parentThreadId: "thread-chrome",
    title: "Desktop review",
    brief: "Check API boundaries before release.",
    plan: "Verify the updated client and review the patch.",
    status: "open",
    metaRevision: 3,
    eventSeq: 0,
    boardSeq: 1,
    swarmGeneration: 1,
    truncated: false,
    members: [
        {
            memberId: "coordinator",
            role: "coordinator",
            runtimeKind: "areal-native",
            state: "working",
            target,
            effectiveModel: {
                providerId: "app_88e7de55481e4c378ca7c1b4627491fb",
                modelId: "gpt-6.1-terra",
            },
            desiredModel: undefined,
        },
        {
            memberId: "reader",
            role: "Review",
            runtimeKind: "areal-native",
            state: "waiting",
            target: { ...target, threadId: "thread-review", readOnly: true, writable: false },
            effectiveModel: { providerId: "local", modelId: "small" },
            desiredModel: { providerId: "local", modelId: "large" },
        },
    ],
    openAsks: [
        {
            source: "board_ask",
            askId: "question",
            kind: "clarification",
            summary: "Ship the patch?",
            targetMemberId: "reader",
        },
    ],
};
const scenario = Storage.getItem("scene");
const reader = snapshot.members[1];
function prepare(scene: string | null) {
    if (scene === "closed" || scene === "closing") {
        snapshot.status = scene;
        snapshot.openAsks = [];
        snapshot.members = snapshot.members.map((m) => ({
            ...m, state: "retired", target: { ...m.target, bound: false, writable: false },
        }));
    }
    if (scene === "blocked") {
        reader.state = "blocked";
        reader.blockedReason = "START_FAILED";
        reader.target = { ...reader.target, bound: false, threadId: undefined, serviceGeneration: undefined };
        snapshot.members.push({ ...reader, memberId: "pending", state: "starting" });
    }
    if (scene === "worktree" || scene === "ungrouped") {
        reader.target.threadId = "thread-unlisted";
        if (scene === "worktree") {
            reader.target.executionProjectId = "project-worktree";
            reader.target.serviceGeneration = "svc-2";
        }
        host.workbenchRead = async <T,>(method: string, params?: Record<string, unknown>) => {
            const req = params?.request as { operation?: string; projectId?: string; threadId?: string };
            if (method === "desktop.command" && req?.operation === "inspect")
                return { configuration: { model: { providerId: req.projectId, modelId: req.threadId } } } as T;
            return {} as T;
        };
    }
}
let releaseRead: (() => void) | undefined;
let eventSeq = 0;
let push: (event: Push) => void;
let live: OpenSessionResult["identity"] | undefined;
const open = host.openThread;
host.openThread = async (...args) => {
    const result = await open(...args);
    live = result.identity;
    if (live.threadId === "thread-review") releaseRead?.();
    return result;
};
host.composerLive = (id) => id === live;
const transport: SwarmTransport = {
    generation: "gen-prod-1",
    allows: () => true,
    listen(cb) {
        push = cb;
        return () => {};
    },
    async call<M extends Method>(method: M, params: Params<M>): Promise<Result<M>> {
        const scene = await scenario;
        switch (method) {
            case "swarm.open":
                if (scene === "reopen") throw Object.assign(Error("SWARM_CLOSED"), { code: "SWARM_CLOSED" });
                return snapshot as Result<M>;
            case "swarm.read":
                if (scene === "pending")
                    await new Promise<void>((resolve) => { releaseRead = resolve; });
                if (!("includeRetired" in params && params.includeRetired)) throw Error("missing history");
                return snapshot as Result<M>;
            case "swarm.subscribe":
                prepare(scene);
                return {
                    subscriptionId: "test",
                    hostGeneration: "gen-prod-1",
                    baselineEventSeq: 0,
                    snapshot: { ...snapshot, members: snapshot.members.filter((m) => m.state !== "retired") },
                } as Result<M>;
            case "swarm.board.list": {
                releaseRead?.();
                const topicFilter = "topic" in params ? params.topic : undefined;
                const allMessages = [
                    {
                        senderKind: "member" as const,
                        senderId: "reader",
                        boardSeq: 1,
                        topic: "api",
                        text: "Checked both routes.",
                        createdAtMs: 1,
                    },
                ];
                return {
                    messages: topicFilter
                        ? allMessages.filter((m) => m.topic === topicFilter)
                        : allMessages,
                    truncated: false,
                } as Result<M>;
            }
            case "swarm.member.control": {
                if (!("action" in params)) throw Error("missing action");
                const current = snapshot.members.find((m) => m.memberId === params.memberId);
                if (!current) throw Error("wrong member");
                const retired = params.action === "retire";
                const member = {
                    ...current,
                    state: retired ? "retired" as const : "waiting" as const,
                    blockedReason: undefined,
                    desiredModel: params.action === "setModel" ? params.model : undefined,
                };
                push({
                    event: "swarm.member.stateChanged",
                    subscriptionId: "test",
                    hostGeneration: "gen-prod-1",
                    swarmId: "audit",
                    eventSeq: ++eventSeq,
                    ...member,
                });
                return member as Result<M>;
            }
            case "swarm.member.send": {
                if (scene === "send-error") throw Error("Member send failed");
                if (
                    live?.threadId !== "thread-review" ||
                    !("memberId" in params) ||
                    params.memberId !== "reader" ||
                    !("resolveAskId" in params) ||
                    params.resolveAskId !== "question" ||
                    !("text" in params) ||
                    params.text !== "Ship it"
                )
                    throw Error("wrong reply");
                push({
                    event: "swarm.updated",
                    subscriptionId: "test",
                    hostGeneration: "gen-prod-1",
                    swarmId: "audit",
                    eventSeq: 1,
                    status: "open",
                    metaRevision: 3,
                    openAsks: [],
                });
                return { memberId: "reader", turnId: "accepted" } as Result<M>;
            }
            case "swarm.member.diff":
                return {
                    token: "test",
                    truncated: true,
                    diff: "diff --git a/note.txt b/note.txt\n--- a/note.txt\n+++ b/note.txt\n@@ -1 +1 @@\n-before\n+after\n",
                } as Result<M>;
            case "swarm.unsubscribe":
                return { closed: true } as Result<M>;
            default:
                throw Error(method);
        }
    },
};
host.swarm = () => transport;
mount(() => (
    <Window id="main" title="Swarm" defaultSize={{ width: 1440, height: 900 }}>
        <AppShell adapter={host} demo={false} />
    </Window>
));
