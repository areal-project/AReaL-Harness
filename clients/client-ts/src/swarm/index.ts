import type {
  LoopbackMethodMap,
  LoopbackHelloResult,
  SwarmBoardListResult,
  SwarmMemberDiffResult,
  SwarmMember,
  SwarmSnapshot,
  SwarmOpenAsks,
  SwarmSubscribeResult,
  SwarmBoardPostedNotification,
  SwarmMemberStateChangedNotification,
  SwarmUpdatedNotification,
} from "../../generated/host-protocol.ts";

export type Method = Extract<keyof LoopbackMethodMap, `swarm.${string}`>;
export type Params<M extends Method> = LoopbackMethodMap[M]["request"]["params"];
export type Result<M extends Method> = LoopbackMethodMap[M]["result"];
export type Push = (
  | SwarmBoardPostedNotification
  | SwarmMemberStateChangedNotification
  | SwarmUpdatedNotification
)["params"];
export type Ask = SwarmOpenAsks[number];
export type BoardAsk = Extract<Ask, { source: "board_ask" }>;
export type Target = { projectId: string; threadId: string };
export type SwarmTransport = {
  generation: string;
  allows(method: Method): boolean;
  call<M extends Method>(method: M, params: Params<M>): Promise<Result<M>>;
  listen(listener: (event: Push) => void): () => void;
};

type Mutation = Extract<NonNullable<LoopbackHelloResult["writeMethods"]>[number], Method>;
const reads = {
  "swarm.read": true,
  "swarm.board.list": true,
  "swarm.member.diff": true,
  "swarm.subscribe": true,
  "swarm.unsubscribe": true,
} satisfies Record<Exclude<Method, Mutation>, boolean>;
export function swarmAccess(hello: {
  negotiatedCapabilities: string[];
  methods: string[];
  writeMethods?: string[];
}) {
  const enabled = hello.negotiatedCapabilities.includes("swarmV1");
  return (method: Method) =>
    enabled && (method in reads ? hello.methods : hello.writeMethods)?.includes(method) === true;
}

export function memberAt(snapshot: SwarmSnapshot | undefined, target: Target | null) {
  return (
    target &&
    snapshot?.members.find(
      (m) =>
        m.target.executionProjectId === target.projectId && m.target.threadId === target.threadId,
    )
  );
}
export function destination(member: SwarmMember): Target | undefined {
  const { bound, executionProjectId, threadId, retiredReadable } = member.target;
  if (executionProjectId && threadId && (bound || (member.state === "retired" && retiredReadable)))
    return { projectId: executionProjectId, threadId };
}

// 输入区和线程持久化共用键，不能只用逻辑项目或成员名。
export function threadDrafts<T>(namespace: string) {
  const entries = new Map<string, T>();
  const key = (projectId: string, threadId: string) =>
    JSON.stringify(["areal:nsh", namespace, "draft", projectId, threadId]);
  return { entries, key };
}
export function switchGeneration() {
  let generation = 0;
  return () => {
    const own = ++generation;
    return () => generation === own;
  };
}

export type SwarmState = {
  snapshot?: SwarmSnapshot;
  board?: SwarmBoardListResult & { topic?: string };
  diff?: SwarmMemberDiffResult & { memberId: string };
  error?: { code: string; message: string };
  syncing?: boolean;
  loadingBoard?: boolean;
};
export function failure(e: unknown) {
  const code = e && typeof e === "object" && "code" in e ? String(e.code) : "SWARM_UNAVAILABLE";
  return { code, message: e instanceof Error ? e.message : String(e) };
}
function reject(code: string): never {
  throw Object.assign(Error(code), { code });
}
function apply(snapshot: SwarmSnapshot, event: Push): SwarmSnapshot | undefined {
  if (event.resyncRequired) return;
  const next = { ...snapshot, eventSeq: event.eventSeq };
  switch (event.event) {
    case "swarm.updated":
      // 增量不含标题与简报，元数据变动时必须重读。
      if (event.metaRevision !== snapshot.metaRevision || event.status === "closed") return;
      return {
        ...next,
        status: event.status,
        plan: event.plan ?? snapshot.plan,
        openAsks: event.openAsks ?? snapshot.openAsks,
      };
    case "swarm.member.stateChanged": {
      const existing = snapshot.members.find((m) => m.memberId === event.memberId);
      if (!existing) return;
      const { state, blockedReason, target, effectiveModel, desiredModel } = event;
      const member = { ...existing, state, blockedReason, target, effectiveModel, desiredModel };
      return { ...next, members: snapshot.members.map((m) => (m === existing ? member : m)) };
    }
    case "swarm.board.posted": {
      const delta = event.openAsksDelta;
      const keep = snapshot.openAsks.filter((a) =>
        a.source === "board_ask"
          ? !delta?.removedAskIds?.includes(a.askId)
          : !delta?.removedInteractionIds?.includes(a.interactionId),
      );
      return { ...next, boardSeq: event.boardSeq, openAsks: [...keep, ...(delta?.added ?? [])] };
    }
  }
}

export function swarmSession(
  transport: SwarmTransport,
  swarmId: string,
  changed: (state: SwarmState) => void,
) {
  let state: SwarmState = {};
  let owner: SwarmSubscribeResult | undefined;
  let stopped = false,
    requested = 0;
  const before: Push[] = [];
  const boardSwitch = switchGeneration(),
    diffSwitch = switchGeneration();
  let listing: SwarmBoardListResult["messages"] | undefined;
  function update(delta: Partial<SwarmState>) {
    if (stopped) return;
    state = { ...state, ...delta };
    changed(state);
  }
  async function board(topic?: string, more = false) {
    const current = boardSwitch();
    const previous = more && state.board?.topic === topic ? state.board : undefined;
    const arrived: SwarmBoardListResult["messages"] = [];
    listing = arrived;
    update({ loadingBoard: true });
    let page: SwarmBoardListResult;
    try {
      page = await transport.call("swarm.board.list", { swarmId, topic, cursor: previous?.cursor });
    } catch (e) {
      if (!current()) return;
      update({ loadingBoard: false });
      throw e;
    } finally {
      if (current()) listing = undefined;
    }
    if (!current()) return;
    const messages = [...(previous?.messages ?? []), ...page.messages];
    // 读取列表和接收推送可交错，按黑板序号合并页尾。
    if (!page.cursor) {
      const end = messages.at(-1)?.boardSeq ?? 0;
      messages.push(...arrived.filter((m) => m.boardSeq > end && (!topic || m.topic === topic)));
    }
    update({ board: { ...page, messages, topic }, loadingBoard: false });
  }
  async function diff(memberId: string, more = false) {
    const current = diffSwitch();
    const previous = more && memberId === state.diff?.memberId ? state.diff : undefined;
    if (!previous) update({ diff: undefined });
    const page = await transport.call("swarm.member.diff", {
      swarmId,
      memberId,
      cursor: previous?.cursor,
    });
    if (!current()) return;
    if (previous && previous.token !== page.token) reject("TARGET_CHANGED");
    update({ diff: { ...page, memberId, diff: (previous?.diff ?? "") + page.diff } });
  }
  let reading: Promise<void> | undefined;
  function refresh() {
    if (stopped) return Promise.resolve();
    // 订阅缓冲区中的推送可能先发起重读，挂接方也必须等到该快照可用。
    return (reading ??= refreshState());
  }
  async function refreshState() {
    const previousBoard = state.board;
    update({ syncing: true, error: undefined });
    try {
      // 同时只允许一次读，追赶在途推送至多再读一次；持续落后由用户显式刷新。
      for (let i = 0; i < 2; i++) {
        const snapshot = await transport.call("swarm.read", { swarmId, includeRetired: true });
        if (stopped) return;
        if (snapshot.swarmId !== swarmId) reject("TARGET_CHANGED");
        if (snapshot.eventSeq >= (state.snapshot?.eventSeq ?? 0)) update({ snapshot });
        if (snapshot.eventSeq >= requested) break;
      }
      if ((state.snapshot?.eventSeq ?? 0) < requested) reject("SUBSCRIPTION_LAGGED");
    } catch (e) {
      update({ error: failure(e) });
    } finally {
      reading = undefined;
      update({ syncing: false });
    }
    if (previousBoard && previousBoard === state.board && !state.loadingBoard && !stopped) {
      try {
        await board(previousBoard.topic);
      } catch (e) {
        update({ error: failure(e) });
      }
    }
  }
  function receive(event: Push) {
    if (stopped || event.swarmId !== swarmId || event.hostGeneration !== transport.generation)
      return;
    if (!owner) {
      if (before.length === 16) before.shift();
      before.push(event);
      return;
    }
    const s = state.snapshot;
    if (event.subscriptionId !== owner.subscriptionId || !s) return;
    // 降级通知可重复已处理的序号，但仍指出尚未读取的快照。
    const ahead = event.resyncRequired && (event.latestEventSeq ?? event.eventSeq) > s.eventSeq;
    if (!ahead && event.eventSeq <= s.eventSeq) return;
    requested = Math.max(requested, event.eventSeq, event.latestEventSeq ?? 0);
    if (state.syncing) return;
    const snapshot =
      event.eventSeq === s.eventSeq + 1 && requested === event.eventSeq
        ? apply(s, event)
        : undefined;
    if (!snapshot) {
      void refresh();
      return;
    }
    if (event.event === "swarm.board.posted" && "message" in event) listing?.push(event.message);
    const b = state.board;
    if (
      event.event === "swarm.board.posted" &&
      "message" in event &&
      b &&
      !b.cursor &&
      (!b.topic || b.topic === event.message.topic) &&
      (b.messages.at(-1)?.boardSeq ?? 0) < event.boardSeq
    )
      update({ snapshot, board: { ...b, messages: [...b.messages, event.message] } });
    else update({ snapshot });
  }
  const unlisten = transport.listen(receive);
  async function start() {
    try {
      const sub = await transport.call("swarm.subscribe", { swarmId });
      if (
        stopped ||
        sub.snapshot.swarmId !== swarmId ||
        sub.hostGeneration !== transport.generation ||
        sub.baselineEventSeq !== sub.snapshot.eventSeq
      ) {
        await transport.call("swarm.unsubscribe", { subscriptionId: sub.subscriptionId });
        if (!stopped) reject("TARGET_CHANGED");
        return;
      }
      owner = sub;
      update({ snapshot: sub.snapshot });
      before.splice(0).forEach(receive);
    } catch (e) {
      unlisten();
      update({ error: failure(e) });
      throw e;
    }
  }
  function resolve(ask: Ask, memberId?: string) {
    if (ask.source !== "board_ask") reject("FORBIDDEN_APPROVAL_BYPASS");
    if (
      !state.snapshot?.openAsks.some(
        (a) =>
          a.source === "board_ask" &&
          a.askId === ask.askId &&
          a.targetMemberId === (memberId ?? ask.targetMemberId),
      )
    )
      reject("ASK_NOT_OPEN");
    return ask.askId;
  }
  return {
    swarmId,
    start,
    refresh,
    board,
    diff,
    read: () => state,
    async send(memberId: string, text: string, reply?: Ask) {
      const member = state.snapshot?.members.find((m) => m.memberId === memberId);
      if (
        stopped ||
        state.snapshot?.status !== "open" ||
        !member?.target.bound ||
        member.state === "retired"
      )
        reject("TARGET_CHANGED");
      return transport.call("swarm.member.send", {
        swarmId,
        memberId,
        text,
        ...(reply && { resolveAskId: resolve(reply, memberId) }),
      });
    },
    async resolve(ask: Ask) {
      if (stopped || state.snapshot?.status !== "open") reject("TARGET_CHANGED");
      return transport.call("swarm.board.post", { swarmId, resolveAskId: resolve(ask) });
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      unlisten();
      if (owner && transport.allows("swarm.unsubscribe"))
        await transport.call("swarm.unsubscribe", { subscriptionId: owner.subscriptionId });
    },
  };
}

// During draft creation the shell can publish the receipt target before swarm.subscribe settles.
export function ownsSwarmSelection(previous: Target | null, current: Target | null, created?: Target) {
  return previous === current || Boolean(created && current &&
    created.projectId === current.projectId && created.threadId === current.threadId);
}

export type SwarmWorktreeBadge = {
  branch: string;
  tone?: "muted" | "warn" | "done";
  suffix?: string;
};

export function defaultMemberWorkspaceMode(readOnly: boolean): "inherit" | "worktree" {
  return readOnly ? "inherit" : "worktree";
}

export function matchMemberWorktree<
  T extends { executionProjectId?: string | null; threadId?: string | null },
>(
  worktrees: readonly T[],
  member: { target: { executionProjectId?: string | null; threadId?: string | null } },
): T | null {
  const executionProjectId = member.target.executionProjectId?.trim();
  const threadId = member.target.threadId?.trim();
  if (executionProjectId) {
    const byExecution = worktrees.filter((w) => w.executionProjectId === executionProjectId);
    if (threadId) {
      const exact = byExecution.find((w) => w.threadId === threadId);
      if (exact) return exact;
    }
    if (byExecution.length > 0) return byExecution[0];
  }
  if (threadId) {
    const byThread = worktrees.find((w) => w.threadId === threadId);
    if (byThread) return byThread;
  }
  return null;
}

export function swarmWorktreeBadge(
  tree: {
    branchName: string;
    setupState?: string;
    landedState?: string;
    lifecycleState?: string;
  } | null,
): SwarmWorktreeBadge | null {
  if (!tree) return null;
  const branch = tree.branchName?.trim();
  if (!branch) return null;
  if (tree.lifecycleState === "removed") {
    return { branch, tone: "muted", suffix: "Archived" };
  }
  if (tree.lifecycleState === "failed") {
    return { branch, tone: "warn", suffix: "Setup failed" };
  }
  if (tree.lifecycleState === "provisioning" || tree.setupState === "running") {
    return { branch, tone: "muted", suffix: "Setting up" };
  }
  if (tree.setupState === "failed" || tree.setupState === "cancelled") {
    return { branch, tone: "warn", suffix: "Setup failed" };
  }
  if (tree.landedState === "merged_local") {
    return { branch, tone: "done", suffix: "Merged" };
  }
  if (tree.landedState === "pushed_branch") {
    return { branch, tone: "done", suffix: "Pushed" };
  }
  if (tree.landedState === "discarded") {
    return { branch, tone: "muted", suffix: "Archived" };
  }
  return { branch, tone: "muted" };
}
