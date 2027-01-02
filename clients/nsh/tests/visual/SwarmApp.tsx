import { mount, signal, Storage, Text } from "nsh";
import { SurfaceButton } from "../../ui-kit/SurfacePrimitives";
import { Window } from "nsh/desktop";
import { AppShell } from "../../app-shell/AppShell";
import { notify } from "../../ui-kit/Workbench";
import { makeComposerCatalog } from "./composerFixtures";
import { createProductionAdapter } from "./ProductionMatrixApp";
import type { OpenSessionResult } from "../../features/chat/types";
import type { DomainTransport } from "../../shared/domainTransport";
import type { WorktreeItem } from "../../generated/domains/worktree";
import type { SwarmSnapshot, SwarmTarget, SwarmMessage, RemoteCommandResult } from "../../../client-ts/generated/host-protocol.ts";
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
const graphMessages: SwarmMessage[] = [
    ["user", "coordinator"], ["coordinator", "reader"], ["reader", "builder"], ["builder", "reader"],
    ["coordinator", "tester"], ["audit", "writer"], ["builder", "audit"], ["audit", "builder"],
    ["writer", "audit"], ["reader", "builder"], ["reader", "builder"],
].map(([senderId, to], index) => ({
    senderKind: senderId === "user" ? "user" : "member", senderId, boardSeq: index + 1,
    topic: "api", text: "Review @" + to, mentions: [to], createdAtMs: index,
    ...(index === 3 && { ask: { status: "open", askId: "question", targetMemberId: to,
        kind: "clarification", summary: "Ship the patch?" } }),
}));
const REAL_MODEL_JSON_PLAN = JSON.stringify({
    goal: {
        title: "Parallel small-repo review",
        line: "Review src/ and tests/ independently, collect Board findings, and summarize them for the user.",
    },
    tasks: {
        "src-review": "Read-only review of src/; post findings to Board",
        "tests-review": "Read-only review of tests/; post findings to Board",
    },
    threads: [
        { id: "src", title: "Implementation", tasks: ["src-review"] },
        { id: "tests", title: "Tests", tasks: ["tests-review"] },
    ],
});

function prepare(scene: string | null) {
    if (scene === "planning" || scene === "idle") {
        snapshot.plan = "";
        snapshot.openAsks = [];
        snapshot.members[0].state = scene === "planning" ? "working" : "waiting";
    }
    if (scene === "no-post") postAllowed = false;
    if (scene === "polish") {
        snapshot.title = "Swarm";
        snapshot.brief = "";
        snapshot.plan = REAL_MODEL_JSON_PLAN;
        snapshot.boardSeq = 2;
        snapshot.openAsks = [];
        snapshot.members = [
            snapshot.members[0],
            {
                ...reader,
                memberId: "src-review",
                role: "Review implementation under src/ only",
                state: "waiting",
                effectiveModel: { providerId: "app_88e7de55481e4c378ca7c1b4627491fb", modelId: "gpt-6.1-terra" },
                desiredModel: undefined,
            },
            {
                ...reader,
                memberId: "tests-review",
                role: "Review tests and coverage",
                state: "waiting",
                target: { ...reader.target, threadId: "thread-tests-review" },
                effectiveModel: { providerId: "app_88e7de55481e4c378ca7c1b4627491fb", modelId: "gpt-6.1-terra" },
                desiredModel: undefined,
            },
        ];
    }
    if (scene === "ready") {
        snapshot.members[0].state = "waiting";
        snapshot.openAsks = [];
    }
    if (scene === "graph") {
        snapshot.boardSeq = graphMessages.length;
        reader.state = "blocked";
        reader.blockedReason = "needs_user";
        for (const id of ["builder", "tester", "audit", "writer"]) {
            snapshot.members.push({ ...reader, memberId: id, role: id, state: id === "writer" ? "waiting" : "working",
                blockedReason: undefined, target: { ...target, threadId: "thread-" + id },
                effectiveModel: { providerId: "local", modelId: id === "tester" ? "gpt-5-mini" : "gpt-5.4" },
                desiredModel: undefined });
        }
    }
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
    if (scene === "worktree-isolation" || scene === "nested-worktree") {
        snapshot.openAsks = [];
        snapshot.members[0].state = "waiting";
        if (scene === "nested-worktree") {
            snapshot.logicalProjectId = "project-parent-wt";
            snapshot.members[0].target = {
                ...target,
                logicalProjectId: "project-parent-wt",
                executionProjectId: "project-parent-wt",
                serviceGeneration: "svc-parent-wt",
            };
            reader.target = {
                ...reader.target,
                logicalProjectId: "project-parent-wt",
                executionProjectId: "project-parent-wt",
                serviceGeneration: "svc-parent-wt",
            };
        }
        snapshot.members.push(
            {
                memberId: "builder",
                role: "Implement API",
                runtimeKind: "areal-native",
                state: "waiting",
                target: {
                    ...target,
                    executionProjectId: "project-worktree-builder",
                    threadId: "thread-builder",
                    serviceGeneration: "svc-wt-1",
                    worktreeRef: "req-builder",
                    readOnly: false,
                    writable: true,
                },
                effectiveModel: { providerId: "local", modelId: "coder" },
            },
            {
                memberId: "setupper",
                role: "Setup deps",
                runtimeKind: "areal-native",
                state: "starting",
                target: {
                    ...target,
                    executionProjectId: "project-worktree-setup",
                    threadId: "thread-setup",
                    serviceGeneration: "svc-wt-2",
                    worktreeRef: "req-setup",
                    readOnly: false,
                    writable: true,
                },
                effectiveModel: { providerId: "local", modelId: "coder" },
            },
        );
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
let resolvedScene: string | null = null;
const pendingMember = signal(false);
const reads = signal<string[]>([]);
const spawnLog = signal<string[]>([]);
const watchScopes = signal<string[]>([]);
let releaseMember: () => void;
const worktreeItems: WorktreeItem[] = [
    {
        worktreeId: "wt-builder",
        branchName: "wt-111122223333",
        baseRef: "refs/heads/main",
        baseCommit: "base-1",
        executionProjectId: "project-worktree-builder",
        threadId: "thread-builder",
        setupState: "succeeded",
        setupOutputTail: null,
        queued: false,
        lifecycleState: "active",
        landedState: "merged_local",
        landedSourceHead: "head-1",
        continuedFrom: null,
    },
    {
        worktreeId: "wt-setup",
        branchName: "wt-444455556666",
        baseRef: "refs/heads/main",
        baseCommit: "base-1",
        executionProjectId: "project-worktree-setup",
        threadId: "thread-setup",
        setupState: "running",
        setupOutputTail: null,
        queued: true,
        lifecycleState: "active",
        landedState: "unlanded",
        landedSourceHead: null,
        continuedFrom: null,
    },
];
const baseAuthorityFn = host.authority;
host.authority = () => {
    const auth = baseAuthorityFn?.();
    if (!auth) return auth;
    if (resolvedScene === "worktree-isolation" || resolvedScene === "nested-worktree") {
        return { ...auth, nativeDesktop: true };
    }
    return auth;
};
const baseSubscribeShell = host.subscribeShell;
host.subscribeShell = async (listener) => {
    resolvedScene = await scenario;
    if (resolvedScene === "worktree-isolation" || resolvedScene === "nested-worktree") {
        host.domainTransport = {
            getConnectionState: () => ({ domainsV1Negotiated: true }),
            onConnectionStateChange: () => () => {},
            watch: async ({ method, scope }: { method: string; scope: { kind: string; projectId?: string } }) => {
                if (method === "domain.worktree.watch" && scope.projectId) {
                    watchScopes.update((prev) => [...prev, scope.projectId!]);
                }
                const matching = scope.projectId === "proj-areal" ? worktreeItems : [];
                return {
                    snapshot: { revision: 1, worktrees: matching },
                    dispose: async () => {},
                };
            },
            call: async ({ method, scope }: { method: string; scope: { kind: string; projectId?: string } }) => {
                if (method === "domain.worktree.list") {
                    const matching = scope.projectId === "proj-areal" ? worktreeItems : [];
                    return { revision: 1, worktrees: matching };
                }
                if (method === "domain.worktree.options") {
                    return { defaultBranch: "main", branches: ["main"], environments: [] };
                }
                if (method === "domain.worktree.diff") {
                    return {
                        headCommit: "head-1",
                        safeDiff: "",
                        patchBytes: null,
                        untracked: [],
                        dirty: false,
                        precheck: "ready",
                    };
                }
                return {};
            },
            mutate: async () => ({ worktreeId: "wt-builder", status: "merged_local", unsnapshottable: [] }),
        } as unknown as DomainTransport;
    }
    return baseSubscribeShell((frame) => {
        if (
            frame.snapshot &&
            (resolvedScene === "worktree-isolation" || resolvedScene === "nested-worktree")
        ) {
            const extra = [
                {
                    projectId: "project-worktree-builder",
                    logicalProjectId: "proj-areal",
                    name: "task-builder",
                    serviceGeneration: "svc-wt-1",
                    summaries: { items: [] },
                },
                {
                    projectId: "project-worktree-setup",
                    logicalProjectId: "proj-areal",
                    name: "task-setup",
                    serviceGeneration: "svc-wt-2",
                    summaries: { items: [] },
                },
            ];
            const baseProjects = Array.isArray(frame.snapshot.projects) ? frame.snapshot.projects : [];
            const projects =
                resolvedScene === "nested-worktree"
                    ? [
                          {
                              projectId: "project-parent-wt",
                              logicalProjectId: "proj-areal",
                              name: "wt-parent",
                              serviceGeneration: "svc-parent-wt",
                              summaries: {
                                  items: [{ id: "thread-chrome", name: "Parent worktree chat", updatedAt: 5000 }],
                              },
                          },
                          ...baseProjects,
                          ...extra,
                      ]
                    : [...baseProjects, ...extra];
            listener({
                ...frame,
                snapshot: {
                    ...frame.snapshot,
                    projects,
                },
            });
            return;
        }
        listener(frame);
    });
};
const request = host.request!.bind(host);
host.request = async <T,>(method: string, params?: Record<string, unknown>) => {
    const req = params?.request as { operation?: string; threadId?: string };
    if ((await scenario) === "explorer" && params?.command === "workspace" && (req.operation === "list" || req.operation === "status")) {
        if (req.threadId === "thread-review") {
            reads.update(log => [...log, req.operation!]);
            if (live?.threadId !== req.threadId) throw Error("Stale workspace target");
        }
        if (req.operation === "status") return { available: true, entries: [] } as T;
        return { path: "", truncated: false, total: 1,
            entries: [{ name: req.threadId + ".ts", hidden: false, dir: false, size: 1 }] } as T;
    }
    return request<T>(method, params);
};
const open = host.openThread;
let staleOpens = 0;
host.liveServiceGeneration = (projectId?: string) => {
    if (projectId === "project-worktree-builder") return "svc-wt-1";
    if (projectId === "project-worktree-setup") return "svc-wt-2";
    if (projectId === "project-parent-wt") return "svc-parent-wt";
    return "svc-1";
};
host.refreshShell = async () => {};
host.openThread = async (...args) => {
    const activeScene = await scenario;
    if (args[1] === "thread-new-swarm" && activeScene === "stale" && staleOpens++ === 0)
        throw Object.assign(Error("Project serviceGeneration mismatch"), { code: "STALE_SERVICE_GENERATION" });
    if (activeScene === "explorer" && args[1] === "thread-review") {
        pendingMember.set(true);
        await new Promise<void>(resolve => { releaseMember = resolve; });
        pendingMember.set(false);
    }
    const result = await open(...args);
    if (args[0] === "project-worktree-builder") result.identity.serviceGeneration = "svc-wt-1";
    if (args[0] === "project-worktree-setup") result.identity.serviceGeneration = "svc-wt-2";
    if (args[0] === "project-parent-wt") result.identity.serviceGeneration = "svc-parent-wt";
    if (activeScene === "explorer" || activeScene === "geometry") {
        const thread = result.snapshot.thread as { turns: unknown[] };
        thread.turns = [{ id: "first", status: "completed", items: [
            { id: args[1], type: "userMessage", text: "Review the project and report your findings." },
        ] }];
    }
    if (activeScene === "stream" && args[1] === "thread-chrome") {
        const thread = result.snapshot.thread as { turns: unknown[]; desktop: unknown };
        host.workbenchRead = async <T,>(method: string) => {
            if (method === "desktop.command") return thread.desktop as T;
            if (method === "feedback.read") return { enabled: true, connected: true, opted_in: true } as T;
            return {} as T;
        };
        thread.turns = ["completed", "inProgress"].map((status) => ({
            id: status, status,
            ...(status === "completed" ? { durationMs: 2400 } : {}),
            items: [
                { id: "u-" + status, type: "userMessage", text: "/swarm 调研一下目前的测试架构。" },
                { id: "intro-" + status, type: "agentMessage", text: "I will check the test architecture and report what I find in the project." },
                ...[1, 2].flatMap(i => [
                    { id: "t" + i, type: "dynamicToolCall", tool: "fs_read", status: "completed", arguments: { path: i + ".ts" }, text: "" },
                    { id: "shell" + i, type: "agentMessage", text: "   " },
                ]),
                ...(status === "completed" ? [{ id: "answer", type: "agentMessage", text: "The test architecture includes unit and integration tests for each project." }] : []),
                { id: "empty", type: "agentMessage", text: "" },
            ],
        }));
    }
    if (activeScene === "non-swarm-wake" && args[1] === "thread-chrome") {
        const thread = result.snapshot.thread as { turns: unknown[] };
        thread.turns = [
            {
                id: "turn-non-swarm-1",
                status: "completed",
                items: [
                    {
                        id: "u-human-wake-text",
                        type: "userMessage",
                        text: "Read the Swarm board for updates.",
                    },
                    {
                        id: "a-human-wake-reply",
                        type: "agentMessage",
                        text: "This is an ordinary non-Swarm thread.",
                    },
                ],
            },
        ];
    }
    if (activeScene === "polish" && args[1] === "thread-chrome") {
        const thread = result.snapshot.thread as { turns: unknown[] };
        thread.turns = [
            {
                id: "turn-swarm-1",
                status: "completed",
                items: [
                    {
                        id: "u-swarm-brief",
                        type: "userMessage",
                        text: "Review this small repo in parallel: use swarm_manage to spawn two read-only workers (one for src/, one for tests/), have them post findings to the Board, then summarize both findings for me.",
                    },
                    {
                        id: "a-swarm-spawn",
                        type: "agentMessage",
                        text: "I launched two read-only workers (`src-review` and `tests-review`) and armed a completion wait on the Swarm board.",
                    },
                ],
            },
            {
                id: "turn-swarm-wake",
                status: "completed",
                items: [
                    {
                        id: "u-swarm-wake",
                        type: "userMessage",
                        text: "Swarm all_done. Read board through sequence 2 and check the team state.",
                    },
                    {
                        id: "a-swarm-summary",
                        type: "agentMessage",
                        text: [
                            "### Summary of Parallel Findings",
                            "",
                            "- **`src/`**: `clamp` and `average` handle standard bounds cleanly, while the `.env` parser lacks quote handling and inline comment stripping.",
                            "- **`tests/`**: `math.test.ts` covers basic assertions, leaving parser edge cases untested.",
                        ].join("\n"),
                    },
                ],
            },
            {
                id: "turn-swarm-human",
                status: "completed",
                items: [
                    {
                        id: "u-swarm-human-mention",
                        type: "userMessage",
                        text: "Swarm all_done",
                    },
                    {
                        id: "a-swarm-human-reply",
                        type: "agentMessage",
                        text: "Yes, both workers finished cleanly and posted their findings to the Board.",
                    },
                ],
            },
        ];
    }
    live = result.identity;
    if (live.threadId === "thread-review") releaseRead?.();
    return result;
};
host.composerLive = (id) => id === live;
let opened = false;
let sent = 0;
let postAllowed = true;
host.composerModels = async (projectId, serviceGeneration) => ({ ...makeComposerCatalog(), projectId, serviceGeneration });
host.command = async <T,>(method: string, params: Record<string, unknown> = {}) => {
    if (method !== "session.create" || params.firstMessage) throw Error("Swarm must bind before first send");
    const threadId = "thread-new-swarm";
    snapshot.parentThreadId = threadId;
    target.threadId = threadId;
    return { commandId: params.commandId, method, threadId, admissionState: "accepted",
        target: { projectId: params.projectId, requestId: params.commandId }, submissionUnknown: false } as T;
};
const baseSendTurn = host.sendTurn;
host.sendTurn = async (request) => {
    if (request.text === "Trigger swarm updates") {
        push({
            event: "swarm.member.stateChanged",
            subscriptionId: "test",
            hostGeneration: "gen-prod-1",
            swarmId: "audit",
            eventSeq: ++eventSeq,
            ...snapshot.members[0],
            state: "waiting",
        });
        push({
            event: "swarm.board.posted",
            subscriptionId: "test",
            hostGeneration: "gen-prod-1",
            swarmId: "audit",
            eventSeq: ++eventSeq,
            boardSeq: 2,
            message: {
                senderKind: "member",
                senderId: "reader",
                boardSeq: 2,
                topic: "api",
                text: "All checks completed.",
                createdAtMs: 2,
            },
        });
        push({
            event: "swarm.updated",
            subscriptionId: "test",
            hostGeneration: "gen-prod-1",
            swarmId: "audit",
            eventSeq: ++eventSeq,
            status: "open",
            metaRevision: 3,
            plan: "All checks completed.",
            openAsks: [],
        });
    }
    return baseSendTurn(request);
};
host.composerSend = async (identity, commandId, params) => {
    if (!opened || identity.threadId !== target.threadId || params.text !== "/swarm Check both routes")
        throw Error("Unexpected coordinator send");
    push({ event: "swarm.updated", subscriptionId: "test", hostGeneration: "gen-prod-1", swarmId: "audit",
        eventSeq: ++eventSeq, status: "open", metaRevision: 3, plan: ++sent === 1 ? "Coordinator received the brief" : "Coordinator received a second brief" });
    return { commandId, method: "session.send", admissionState: "accepted", submissionUnknown: false, turnId: "sent-turn",
        target: { threadId: identity.threadId, projectId: identity.projectId,
            expectedConfigRevision: params.expectedConfigRevision } } as RemoteCommandResult;
};
const transport: SwarmTransport = {
    generation: "gen-prod-1",
    allows: method => method !== "swarm.board.post" || postAllowed,
    listen(cb) {
        push = cb;
        return () => {};
    },
    async call<M extends Method>(method: M, params: Params<M>): Promise<Result<M>> {
        const scene = await scenario;
        switch (method) {
            case "swarm.open":
                if (!("parentThreadId" in params) || params.parentThreadId !== target.threadId || opened)
                    throw Error("Invalid or duplicate open");
                if (scene === "reopen") throw Object.assign(Error("SWARM_CLOSED"), { code: "SWARM_CLOSED" });
                opened = true;
                return snapshot as Result<M>;
            case "swarm.read":
                if (scene === "pending")
                    await new Promise<void>((resolve) => { releaseRead = resolve; });
                if (!("includeRetired" in params && params.includeRetired)) throw Error("missing history");
                return snapshot as Result<M>;
            case "swarm.subscribe":
                prepare(scene);
                if (scene === "polish") {
                    queueMicrotask(() => notify("Reply completed · Open task for details"));
                }
                return {
                    subscriptionId: "test",
                    hostGeneration: "gen-prod-1",
                    baselineEventSeq: 0,
                    snapshot: { ...snapshot, members: snapshot.members.filter((m) => m.state !== "retired") },
                } as Result<M>;
            case "swarm.board.list": {
                releaseRead?.();
                const topicFilter = "topic" in params ? params.topic : undefined;
                const allMessages = scene === "graph" ? graphMessages : [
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
            case "swarm.board.post": {
                if (scene === "post-error") throw Error("Board post failed");
                if (!("text" in params) || !("topic" in params) || params.topic !== "api" || params.mentions?.join() !== "reader")
                    throw Error("Bad board topic or mentions");
                push({ event: "swarm.board.posted", subscriptionId: "test", hostGeneration: "gen-prod-1",
                    swarmId: "audit", eventSeq: ++eventSeq, boardSeq: 2, message: { senderKind: "user",
                        senderId: "user", boardSeq: 2, topic: params.topic, text: params.text, createdAtMs: 2 } });
                return { eventSeq, boardSeq: 2 } as Result<M>;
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
            case "swarm.update": {
                if ("plan" in params && typeof params.plan === "string") {
                    snapshot.plan = params.plan;
                }
                snapshot.metaRevision += 1;
                push({
                    event: "swarm.updated",
                    subscriptionId: "test",
                    hostGeneration: "gen-prod-1",
                    swarmId: "audit",
                    eventSeq: ++eventSeq,
                    status: snapshot.status,
                    metaRevision: snapshot.metaRevision,
                    plan: snapshot.plan,
                });
                return snapshot as Result<M>;
            }
            case "swarm.member.spawn": {
                if (!("name" in params)) throw Error("missing member spawn params");
                spawnLog.update((prev) => [
                    ...prev,
                    JSON.stringify({
                        name: params.name,
                        readOnly: params.readOnly,
                        workspaceMode: params.workspaceMode,
                        contextMode: params.contextMode,
                    }),
                ]);
                const spawned = {
                    memberId: params.name,
                    role: params.role,
                    runtimeKind: "areal-native" as const,
                    state: "waiting" as const,
                    target: {
                        ...target,
                        executionProjectId:
                            params.workspaceMode === "worktree"
                                ? "project-wt-" + params.name
                                : target.executionProjectId,
                        threadId: "thread-" + params.name,
                        readOnly: params.readOnly,
                        writable: !params.readOnly,
                        ...(params.workspaceMode === "worktree" && { worktreeRef: "req-" + params.name }),
                    },
                };
                snapshot.members.push(spawned);
                push({
                    event: "swarm.member.stateChanged",
                    subscriptionId: "test",
                    hostGeneration: "gen-prod-1",
                    swarmId: "audit",
                    eventSeq: ++eventSeq,
                    ...spawned,
                });
                return spawned as Result<M>;
            }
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
        {() => pendingMember() || reads().length ? (
            <SurfaceButton testID="probe.release" label={"Member reads: " + reads().join(",")}
                onPress={() => releaseMember()} />
        ) : null}
        {() => spawnLog().length ? (
            <Text testID="probe.spawns">{spawnLog().join("\n")}</Text>
        ) : null}
        {() => watchScopes().length ? (
            <Text testID="probe.watchScopes">{watchScopes().join(",")}</Text>
        ) : null}
        <AppShell adapter={host} demo={false} />
    </Window>
));
