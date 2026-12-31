import {
  defaultMemberWorkspaceMode,
  destination,
  matchMemberWorktree,
  swarmAccess,
  swarmSession,
  swarmWorktreeBadge,
  switchGeneration,
  threadDrafts,
  type Method,
  type Params,
  type Push,
  type Result,
  type SwarmTransport,
} from "./index.ts";
import type { SwarmSnapshot, SwarmMember, SwarmOpenAsks } from "../../generated/host-protocol.ts";

function equal(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw Error(JSON.stringify({ actual, expected }));
}
async function rejected(action: Promise<unknown>, code: string) {
  try {
    await action;
  } catch (e) {
    equal((e as { code: string }).code, code);
    return;
  }
  throw Error("Expected " + code);
}
const member: SwarmMember = {
  memberId: "m",
  role: "review",
  runtimeKind: "areal-native",
  state: "waiting",
  target: {
    logicalProjectId: "parent",
    executionProjectId: "worktree",
    threadId: "thread",
    bound: true,
    writable: false,
    readOnly: true,
    retiredReadable: true,
    capabilities: {
      supportsResume: true,
      supportsConfigOptions: true,
      supportsMcpHttp: false,
      supportsFork: true,
      supportsLoadSession: false,
      telemetryNullable: true,
    },
  },
};
const asks: SwarmOpenAsks = [
  { source: "board_ask", askId: "a", summary: "OK?", targetMemberId: "m", kind: "clarification" },
  { source: "core_interaction", interactionId: "b", memberId: "m", summary: "Approve?" },
];
const base: SwarmSnapshot = {
  swarmId: "one",
  swarmGeneration: 1,
  parentThreadId: "p",
  logicalProjectId: "parent",
  title: "Test",
  metaRevision: 1,
  status: "open",
  boardSeq: 0,
  eventSeq: 1,
  truncated: false,
  openAsks: asks,
  members: [member],
};
const listeners = new Set<(e: Push) => void>();
const push = (e: Push) => listeners.forEach((l) => l(e));
const envelope = { swarmId: "one", subscriptionId: "sub-one", hostGeneration: "h", eventSeq: 2 };
const calls: { method: Method; params: Params<Method> }[] = [];
let read = async () => ({ ...base, eventSeq: 5 });
let token = "token";
let delayedBoard: Promise<Result<"swarm.board.list">> | undefined;
const transport: SwarmTransport = {
  generation: "h",
  allows: () => true,
  listen(cb) {
    listeners.add(cb);
    return () => listeners.delete(cb);
  },
  async call<M extends Method>(method: M, params: Params<M>): Promise<Result<M>> {
    calls.push({ method, params });
    if (method === "swarm.subscribe" && "swarmId" in params) {
      const swarmId = params.swarmId;
      push({ ...envelope, event: "swarm.updated", status: "open", metaRevision: 1, plan: "early" });
      return {
        snapshot: { ...base, swarmId },
        subscriptionId: "sub-" + swarmId,
        hostGeneration: "h",
        baselineEventSeq: 1,
      } as Result<M>;
    }
    if (method === "swarm.read") return (await read()) as Result<M>;
    if (method === "swarm.member.diff")
      return { token, diff: "diff", truncated: true, cursor: "token:4" } as Result<M>;
    if (method === "swarm.board.list")
      return (delayedBoard ?? { messages: [], cursor: "2", truncated: true }) as Result<M>;
    if (method === "swarm.member.send") return { memberId: "m" } as Result<M>;
    if (method === "swarm.unsubscribe") return { closed: true } as Result<M>;
    throw Error(method);
  },
};
const events: number[] = [];
const a = swarmSession(transport, "one", (s) => events.push(s.snapshot!.eventSeq));
const b = swarmSession(transport, "two", () => {});
await Promise.all([a.start(), b.start()]);
equal(events, [1, 2]);
equal(a.read().snapshot?.plan, "early");
for (const override of [
  { subscriptionId: "sub-two" },
  { swarmId: "two" },
  { hostGeneration: "old" },
  { eventSeq: 2 },
])
  push({
    ...envelope,
    eventSeq: 3,
    ...override,
    event: "swarm.updated",
    status: "closed",
    metaRevision: 1,
  });
equal(events, [1, 2]);
equal(b.read().snapshot?.eventSeq, 1);
const model = { providerId: "p", modelId: "next" };
push({
  ...envelope,
  eventSeq: 3,
  event: "swarm.member.stateChanged",
  memberId: "m",
  state: "working",
  target: member.target,
  desiredModel: model,
});
equal(a.read().snapshot?.members[0].effectiveModel, undefined);
equal(a.read().snapshot?.members[0].desiredModel, model);
const turn = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
push({ ...envelope, eventSeq: 5, event: "swarm.updated", status: "open", metaRevision: 1 });
await turn();
equal(a.read().snapshot?.eventSeq, 5);
read = async () => ({ ...base, eventSeq: 7, brief: "new" });
push({
  ...envelope,
  eventSeq: 6,
  event: "swarm.board.posted",
  resyncRequired: true,
  latestEventSeq: 7,
});
await turn();
equal(a.read().snapshot?.brief, "new");
equal(calls.filter((c) => c.method === "swarm.read").length, 2);
await a.send("m", "plain");
equal(calls.at(-1)?.params, { swarmId: "one", memberId: "m", text: "plain" });
await a.send("m", "reply", asks[0]);
equal(calls.at(-1)?.params, { swarmId: "one", memberId: "m", text: "reply", resolveAskId: "a" });
const count = calls.length;
await rejected(a.send("m", "approve", asks[1]), "FORBIDDEN_APPROVAL_BYPASS");
await rejected(a.resolve(asks[1]), "FORBIDDEN_APPROVAL_BYPASS");
equal(calls.length, count);
await a.board("api");
await a.board("api", true);
equal(calls.at(-1)?.params, { swarmId: "one", topic: "api", cursor: "2" });
await a.diff("m");
await a.diff("m", true);
equal(a.read().diff?.diff, "diffdiff");
equal(a.read().diff?.truncated, true);
token = "new";
await rejected(a.diff("m", true), "TARGET_CHANGED");
read = async () => {
  throw Object.assign(Error("offline"), { code: "CORE_UNAVAILABLE" });
};
push({ ...envelope, eventSeq: 8, event: "swarm.updated", resyncRequired: true });
await turn();
equal(a.read().error?.code, "CORE_UNAVAILABLE");
read = async () => base;
push({ ...envelope, eventSeq: 10, event: "swarm.member.stateChanged", resyncRequired: true });
await turn();
equal(a.read().error?.code, "SUBSCRIPTION_LAGGED");
equal(calls.filter((c) => c.method === "swarm.read").length, 5);
await a.stop();
await b.stop();
equal(listeners.size, 0);

const history = swarmSession(transport, "one", () => {});
await history.start();
equal(history.read().snapshot?.eventSeq, 2);
let finishRead!: () => void;
const pendingRead = new Promise<void>((resolve) => { finishRead = resolve; });
read = async () => {
  await pendingRead;
  return { ...base, eventSeq: 4, brief: "recovered" };
};
const degraded = {
  ...envelope,
  event: "swarm.updated",
  resyncRequired: true,
  latestEventSeq: 4,
} as const;
const beforeResync = calls.length;
push({ ...degraded, subscriptionId: "other" });
equal(calls.length, beforeResync);
push(degraded);
equal(calls.length, beforeResync + 1);
// 订阅期间缓存的推送可能先触发重读，随后 attach 必须等待同一次读取。
let ready = false;
const joined = history.refresh().then(() => { ready = true; });
await turn();
equal(ready, false);
finishRead();
await joined;
equal(history.read().snapshot?.brief, "recovered");
push(degraded);
equal(calls.length, beforeResync + 1);
let failBoard!: (e: Error) => void;
delayedBoard = new Promise((_, reject) => { failBoard = reject; });
const older = history.board("old");
equal(history.read().loadingBoard, true);
delayedBoard = undefined;
await history.board("new");
failBoard(Error("late"));
await older;
equal(history.read().board?.topic, "new");
equal(history.read().loadingBoard, false);
await history.stop();
equal(destination(member), { projectId: "worktree", threadId: "thread" });
const { entries, key } = threadDrafts<string>("owner");
entries.set(key("worktree", "thread"), "kept");
equal(entries.get(key("parent", "thread")), undefined);
equal(entries.get(key("worktree", "other")), undefined);
const begin = switchGeneration(),
  old = begin(),
  latest = begin();
equal([old(), latest()], [false, true]);
const hello = {
  negotiatedCapabilities: ["swarmV1"],
  methods: ["swarm.read", "swarm.subscribe", "swarm.open"],
  writeMethods: ["swarm.update"],
};
const allows = swarmAccess(hello);
equal(
  [allows("swarm.read"), allows("swarm.subscribe"), allows("swarm.open"), allows("swarm.update")],
  [true, true, false, true],
);
equal(swarmAccess({ ...hello, negotiatedCapabilities: [] })("swarm.read"), false);

// Worktree workspace mode defaults, matching, and status badge helpers.
equal(defaultMemberWorkspaceMode(true), "inherit");
equal(defaultMemberWorkspaceMode(false), "worktree");

const trees = [
  { worktreeId: "wt-1", executionProjectId: "exec-1", threadId: "thread-1", branchName: "wt-111122223333" },
  { worktreeId: "wt-2", executionProjectId: "exec-2", threadId: "thread-2", branchName: "wt-444455556666" },
  { worktreeId: "wt-3", executionProjectId: "exec-2", threadId: "thread-3", branchName: "wt-777788889999" },
  { worktreeId: "wt-4", executionProjectId: null, threadId: "thread-4", branchName: "wt-aaaabbbbcccc" },
  { worktreeId: "wt-empty", executionProjectId: null, threadId: null, branchName: "wt-000000000000" },
];
equal(matchMemberWorktree(trees, { target: { executionProjectId: "exec-1", threadId: "thread-1" } })?.worktreeId, "wt-1");
equal(matchMemberWorktree(trees, { target: { executionProjectId: "exec-1", threadId: null } })?.worktreeId, "wt-1");
equal(matchMemberWorktree(trees, { target: { executionProjectId: "exec-2", threadId: "thread-3" } })?.worktreeId, "wt-3");
equal(matchMemberWorktree(trees, { target: { executionProjectId: "parent", threadId: "thread-4" } })?.worktreeId, "wt-4");
equal(matchMemberWorktree(trees, { target: { executionProjectId: null, threadId: "thread-2" } })?.worktreeId, "wt-2");
equal(matchMemberWorktree(trees, { target: { executionProjectId: null, threadId: null } }), null);
equal(matchMemberWorktree(trees, { target: { executionProjectId: "other", threadId: "other" } }), null);

equal(swarmWorktreeBadge(null), null);
equal(swarmWorktreeBadge({ branchName: "   " }), null);
equal(swarmWorktreeBadge({ branchName: "wt-111122223333", lifecycleState: "active", setupState: "none", landedState: "unlanded" }), {
  branch: "wt-111122223333",
  tone: "muted",
});
equal(swarmWorktreeBadge({ branchName: "wt-111122223333", lifecycleState: "provisioning" }), {
  branch: "wt-111122223333",
  tone: "muted",
  suffix: "Setting up",
});
equal(swarmWorktreeBadge({ branchName: "wt-111122223333", lifecycleState: "active", setupState: "running" }), {
  branch: "wt-111122223333",
  tone: "muted",
  suffix: "Setting up",
});
equal(swarmWorktreeBadge({ branchName: "wt-111122223333", lifecycleState: "active", setupState: "failed" }), {
  branch: "wt-111122223333",
  tone: "warn",
  suffix: "Setup failed",
});
equal(swarmWorktreeBadge({ branchName: "wt-111122223333", lifecycleState: "active", setupState: "cancelled" }), {
  branch: "wt-111122223333",
  tone: "warn",
  suffix: "Setup failed",
});
equal(swarmWorktreeBadge({ branchName: "wt-111122223333", lifecycleState: "failed" }), {
  branch: "wt-111122223333",
  tone: "warn",
  suffix: "Setup failed",
});
equal(swarmWorktreeBadge({ branchName: "wt-111122223333", lifecycleState: "active", setupState: "succeeded", landedState: "merged_local" }), {
  branch: "wt-111122223333",
  tone: "done",
  suffix: "Merged",
});
equal(swarmWorktreeBadge({ branchName: "wt-111122223333", lifecycleState: "active", setupState: "none", landedState: "pushed_branch" }), {
  branch: "wt-111122223333",
  tone: "done",
  suffix: "Pushed",
});
equal(swarmWorktreeBadge({ branchName: "wt-111122223333", lifecycleState: "active", landedState: "discarded" }), {
  branch: "wt-111122223333",
  tone: "muted",
  suffix: "Archived",
});
equal(swarmWorktreeBadge({ branchName: "wt-111122223333", lifecycleState: "removed", landedState: "merged_local" }), {
  branch: "wt-111122223333",
  tone: "muted",
  suffix: "Archived",
});
