import { expect, open, test } from "nsh/test";
import { watchProjectWorktrees } from "../features/worktree/model";
import type { WorktreeItem, WorktreeList } from "../generated/domains/worktree";
import type {
  DomainInvalidationEvent,
  DomainSubscriptionHandle,
  DomainTransport,
  DomainSubscribeSpec,
} from "../shared/domainTransport";

function makeWorktreeItem(overrides: Partial<WorktreeItem> = {}): WorktreeItem {
  return {
    worktreeId: "wt-1",
    executionProjectId: "proj-wt-1",
    threadId: "thread-1",
    branchName: "wt-111122223333",
    baseRef: "refs/heads/main",
    baseCommit: "base-oid",
    setupState: "running",
    setupOutputTail: null,
    lifecycleState: "active",
    queued: false,
    landedState: "unlanded",
    landedSourceHead: null,
    continuedFrom: null,
    ...overrides,
  };
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

test("worktree starter, setup fence, branch chip and permanent discard", async () => {
  const app = await open("./WorktreeProbe.tsx", { platform: "macos", width: 780, height: 980 });
  await app.waitFor("id:worktree.retry");
  expect(app.texts("id:draft.worktreeTrigger").join(" ")).toContain("main");
  expect(app.texts("id:overview.worktree").join(" ")).toContain("wt-0123456789ab");
  expect(app.texts("id:worktree.banner").join(" ")).toContain("setup error");
  expect(app.accessibility("id:worktree.merge")?.disabled).toBe(true);
  await app.press("id:worktree.retry");
  await app.waitUntil(() => app.accessibility("id:worktree.merge")?.disabled === false);
  await app.press("id:check.conflict");
  expect(app.accessibility("id:worktree.merge")?.disabled).toBe(true);
  await app.press("id:worktree.precheck");
  await app.waitUntil(() => app.accessibility("id:worktree.merge")?.disabled === false);
  await app.press("id:worktree.merge");
  await app.waitUntil(() => app.texts("id:log").join(" ").includes("merge_local"));
  await app.waitUntil(() => app.accessibility("id:worktree.push")?.disabled === false);
  await app.clear("id:worktree.target");
  await app.type("id:worktree.target", "wt-0123456789ab");
  await app.press("id:worktree.precheck");
  await app.waitUntil(() => app.texts("id:worktree.precheckStatus").join(" ").includes("Ready to push"));
  expect(app.accessibility("id:worktree.merge")?.disabled).toBe(true);
  await app.press("id:worktree.push");
  await app.waitUntil(() => app.texts("id:worktree.precheckStatus").join(" ").includes("Push failed"));
  expect(app.texts("id:log").join(" ")).toContain("wt-0123456789ab");
  expect(app.accessibility("id:worktree.push")?.disabled).toBe(false);
  expect(app.accessibility("id:worktree.discard")?.disabled).toBe(false);
  await app.press("id:worktree.discard");
  await app.press("id:worktree.confirm");
  await app.waitFor("id:worktree.permanent");
  expect(app.texts().join(" ")).toContain("large.bin");
  expect(app.accessibility("id:worktree.confirm")?.disabled).toBe(true);
  await app.press("id:worktree.permanent");
  await app.press("id:worktree.confirm");
  await app.waitFor("id:worktree.continue");
  await app.press("id:worktree.continue");
  expect(app.texts("id:log").join(" ")).toContain("continue");
});

test("LandingBar shows authoritative landedState (Merged / Pushed) even without loaded diff or transient status", async () => {
  for (const [landedState, expected] of [
    ["merged_local", "Merged"],
    ["pushed_branch", "Pushed"],
  ] as const) {
    const app = await open("./WorktreeProbe.tsx", {
      platform: "macos",
      width: 780,
      height: 980,
      storage: { landedState, landedSourceHead: "commit-a", failDiff: "1" },
    });
    await app.waitFor("id:worktree.precheckStatus");
    expect(app.texts("id:worktree.precheckStatus").join(" ")).toBe(expected);
  }
});

test("LandingBar surfaces fresh diff status when HEAD advances or becomes dirty after landing, while preserving Merged at matching HEAD", async () => {
  // 1. merged_local at A + fresh diff at B with conflict -> conflict message, Merge disabled, Push enabled.
  const conflictApp = await open("./WorktreeProbe.tsx", {
    platform: "macos",
    width: 780,
    height: 980,
    storage: {
      landedState: "merged_local",
      landedSourceHead: "commit-a",
      diffHeadCommit: "commit-b",
      diffPrecheck: "conflict",
    },
  });
  await conflictApp.waitUntil(() => conflictApp.accessibility("id:worktree.push")?.disabled === false);
  expect(conflictApp.texts("id:worktree.precheckStatus").join(" ")).toBe("Merge conflict. Resolve it before merging.");
  expect(conflictApp.accessibility("id:worktree.merge")?.disabled).toBe(true);
  expect(conflictApp.accessibility("id:worktree.push")?.disabled).toBe(false);

  // 2. pushed_branch at A + fresh diff at B with ready -> Ready to merge, Merge and Push both enabled.
  const readyApp = await open("./WorktreeProbe.tsx", {
    platform: "macos",
    width: 780,
    height: 980,
    storage: {
      landedState: "pushed_branch",
      landedSourceHead: "commit-a",
      diffHeadCommit: "commit-b",
      diffPrecheck: "ready",
    },
  });
  await readyApp.waitUntil(() => readyApp.accessibility("id:worktree.merge")?.disabled === false);
  expect(readyApp.texts("id:worktree.precheckStatus").join(" ")).toBe("Ready to merge");
  expect(readyApp.accessibility("id:worktree.merge")?.disabled).toBe(false);
  expect(readyApp.accessibility("id:worktree.push")?.disabled).toBe(false);

  // 3. merged_local at A + fresh diff at A with dirty: true -> dirty commit-first message (not Merged).
  const dirtyApp = await open("./WorktreeProbe.tsx", {
    platform: "macos",
    width: 780,
    height: 980,
    storage: {
      landedState: "merged_local",
      landedSourceHead: "commit-a",
      diffHeadCommit: "commit-a",
      diffDirty: "1",
      diffPrecheck: "ready",
    },
  });
  await dirtyApp.waitUntil(() =>
    dirtyApp.texts("id:worktree.precheckStatus").join(" ") === "Commit your changes before landing.");
  expect(dirtyApp.accessibility("id:worktree.merge")?.disabled).toBe(true);
  expect(dirtyApp.accessibility("id:worktree.push")?.disabled).toBe(true);

  // 4. merged_local at A + fresh clean diff at matching commit A -> still renders Merged.
  const sameHeadApp = await open("./WorktreeProbe.tsx", {
    platform: "macos",
    width: 780,
    height: 980,
    storage: {
      landedState: "merged_local",
      landedSourceHead: "commit-a",
      diffHeadCommit: "commit-a",
      diffPrecheck: "ready",
    },
  });
  await sameHeadApp.waitUntil(() => sameHeadApp.accessibility("id:worktree.merge")?.disabled === false);
  expect(sameHeadApp.texts("id:worktree.precheckStatus").join(" ")).toBe("Merged");
});

test("watchProjectWorktrees reconnects transport.watch after domain invalidation and disposes cleanly", async () => {
  interface WatchRecord {
    readonly spec: DomainSubscribeSpec<Record<string, unknown>, WorktreeList>;
    disposed: boolean;
    disposeCalls: number;
  }
  const watches: WatchRecord[] = [];
  const snapshots: WorktreeList[] = [
    { revision: 1, worktrees: [makeWorktreeItem({ setupState: "running" })] },
    { revision: 2, worktrees: [makeWorktreeItem({ setupState: "succeeded" })] },
  ];
  let listCalls = 0;
  const transport = {
    watch: async (spec: DomainSubscribeSpec<Record<string, unknown>, WorktreeList>) => {
      const idx = watches.length;
      const record: WatchRecord = { spec, disposed: false, disposeCalls: 0 };
      watches.push(record);
      const handle: DomainSubscriptionHandle<WorktreeList> = {
        subscriptionId: `sub-${idx + 1}`,
        domain: spec.domain,
        method: spec.method,
        hostGeneration: "gen-1",
        baselineSeq: idx + 1,
        snapshot: snapshots[idx] ?? snapshots[snapshots.length - 1],
        isDisposed: () => record.disposed,
        dispose: async () => {
          record.disposeCalls += 1;
          record.disposed = true;
        },
      };
      return handle;
    },
    call: async ({ method }: { method: string }) => {
      if (method === "domain.worktree.list") {
        listCalls += 1;
        return { revision: 2, worktrees: [makeWorktreeItem({ setupState: "succeeded" })] };
      }
      throw new Error(`unexpected call: ${method}`);
    },
  } as unknown as DomainTransport;

  const observed: Array<readonly WorktreeItem[]> = [];
  const observer = watchProjectWorktrees(transport, "proj-root", (rows) => {
    observed.push(rows);
  });

  await flushMicrotasks();
  expect(watches.length).toBe(1);
  expect(watches[0].spec.scope).toEqual({ kind: "project", projectId: "proj-root" });
  expect(observed.at(-1)?.[0]?.setupState).toBe("running");

  // Simulate DomainTransport invalidating and disposing watch #1 (including a duplicate event).
  watches[0].disposed = true;
  const invalidation: DomainInvalidationEvent = {
    subscriptionId: "sub-1",
    domain: "worktree",
    method: "domain.worktree.watch",
    hostGeneration: "gen-1",
    reason: "SEQ_GAP",
  };
  watches[0].spec.onInvalidate?.(invalidation);
  watches[0].spec.onInvalidate?.(invalidation);
  await flushMicrotasks();

  expect(watches.length).toBe(2);
  expect(watches[1].spec.scope).toEqual({ kind: "project", projectId: "proj-root" });
  expect(watches[1].disposed).toBe(false);
  expect(listCalls).toBe(1);
  expect(observed.at(-1)?.[0]?.setupState).toBe("succeeded");

  // Stale delta arriving from watch #1 must be ignored.
  const countBeforeStale = observed.length;
  watches[0].spec.onDelta(
    { revision: 99, worktrees: [makeWorktreeItem({ setupState: "failed" })] },
    {
      subscriptionId: "sub-1",
      domain: "worktree",
      method: "domain.worktree.watch",
      hostGeneration: "gen-1",
      seq: 99,
      replaceable: false,
      payload: { revision: 99, worktrees: [makeWorktreeItem({ setupState: "failed" })] },
    },
  );
  expect(observed.length).toBe(countBeforeStale);

  // Subsequent delta on watch #2 updates the observed worktree list.
  const landedList: WorktreeList = {
    revision: 3,
    worktrees: [makeWorktreeItem({ setupState: "succeeded", landedState: "merged" })],
  };
  watches[1].spec.onDelta(landedList, {
    subscriptionId: "sub-2",
    domain: "worktree",
    method: "domain.worktree.watch",
    hostGeneration: "gen-1",
    seq: 3,
    replaceable: false,
    payload: landedList,
  });
  expect(observed.at(-1)?.[0]?.landedState).toBe("merged");

  // Cleanup disposes watch #2 cleanly and suppresses any late deltas.
  const countBeforeDispose = observed.length;
  observer.dispose();
  expect(watches[1].disposed).toBe(true);
  expect(watches[1].disposeCalls).toBe(1);
  const postDisposeList: WorktreeList = {
    revision: 4,
    worktrees: [makeWorktreeItem({ setupState: "succeeded", lifecycleState: "removed" })],
  };
  watches[1].spec.onDelta(postDisposeList, {
    subscriptionId: "sub-2",
    domain: "worktree",
    method: "domain.worktree.watch",
    hostGeneration: "gen-1",
    seq: 4,
    replaceable: false,
    payload: postDisposeList,
  });
  expect(observed.length).toBe(countBeforeDispose);
});

test("watchProjectWorktrees bounds reconnect failures and cancels in-flight reconnect on dispose", async () => {
  // 1. Bounded reconnect failure falls back to domain.worktree.list without spinning.
  let watchAttempts = 0;
  let listCalls = 0;
  let firstInvalidate: ((ev: DomainInvalidationEvent) => void) | undefined;
  const failingTransport = {
    watch: async (spec: DomainSubscribeSpec<Record<string, unknown>, WorktreeList>) => {
      watchAttempts += 1;
      if (watchAttempts === 1) {
        firstInvalidate = spec.onInvalidate;
        return {
          subscriptionId: "sub-1",
          domain: spec.domain,
          method: spec.method,
          hostGeneration: "gen-1",
          baselineSeq: 1,
          snapshot: { revision: 1, worktrees: [makeWorktreeItem({ setupState: "running" })] },
          isDisposed: () => false,
          dispose: async () => {},
        };
      }
      throw new Error("reconnect_failed");
    },
    call: async () => {
      listCalls += 1;
      return { revision: 2, worktrees: [makeWorktreeItem({ setupState: "succeeded" })] };
    },
  } as unknown as DomainTransport;

  const observedFailure: Array<readonly WorktreeItem[]> = [];
  const obs1 = watchProjectWorktrees(failingTransport, "proj-fail", (rows) => observedFailure.push(rows));
  await flushMicrotasks();
  expect(watchAttempts).toBe(1);
  firstInvalidate?.({
    subscriptionId: "sub-1",
    domain: "worktree",
    method: "domain.worktree.watch",
    hostGeneration: "gen-1",
    reason: "STALE_GENERATION",
  });
  await flushMicrotasks(12);
  expect(watchAttempts).toBe(2);
  expect(listCalls).toBe(1);
  expect(observedFailure.at(-1)?.[0]?.setupState).toBe("succeeded");
  obs1.dispose();

  // 2. Disposing while watch #2 is still pending immediately disposes watch #2 upon resolution.
  let resolveSecondWatch: ((handle: DomainSubscriptionHandle<WorktreeList>) => void) | undefined;
  let secondDisposed = false;
  let secondOnDelta: DomainSubscribeSpec<Record<string, unknown>, WorktreeList>["onDelta"] | undefined;
  let invalidateFirst: ((ev: DomainInvalidationEvent) => void) | undefined;
  let pendingAttempts = 0;
  const pendingTransport = {
    watch: (spec: DomainSubscribeSpec<Record<string, unknown>, WorktreeList>) => {
      pendingAttempts += 1;
      if (pendingAttempts === 1) {
        invalidateFirst = spec.onInvalidate;
        return Promise.resolve({
          subscriptionId: "sub-p1",
          domain: spec.domain,
          method: spec.method,
          hostGeneration: "gen-1",
          baselineSeq: 1,
          snapshot: { revision: 1, worktrees: [makeWorktreeItem({ setupState: "running" })] },
          isDisposed: () => false,
          dispose: async () => {},
        });
      }
      secondOnDelta = spec.onDelta;
      return new Promise<DomainSubscriptionHandle<WorktreeList>>((resolve) => {
        resolveSecondWatch = resolve;
      });
    },
    call: async () => ({ revision: 1, worktrees: [] }),
  } as unknown as DomainTransport;

  const observedPending: Array<readonly WorktreeItem[]> = [];
  const obs2 = watchProjectWorktrees(pendingTransport, "proj-pending", (rows) => observedPending.push(rows));
  await flushMicrotasks();
  invalidateFirst?.({
    subscriptionId: "sub-p1",
    domain: "worktree",
    method: "domain.worktree.watch",
    hostGeneration: "gen-1",
    reason: "SEQ_GAP",
  });
  await flushMicrotasks();
  expect(pendingAttempts).toBe(2);

  const countBeforeDispose = observedPending.length;
  obs2.dispose();
  resolveSecondWatch?.({
    subscriptionId: "sub-p2",
    domain: "worktree",
    method: "domain.worktree.watch",
    hostGeneration: "gen-1",
    baselineSeq: 2,
    snapshot: { revision: 2, worktrees: [makeWorktreeItem({ setupState: "succeeded" })] },
    isDisposed: () => secondDisposed,
    dispose: async () => {
      secondDisposed = true;
    },
  });
  await flushMicrotasks();
  expect(secondDisposed).toBe(true);
  secondOnDelta?.(
    { revision: 3, worktrees: [makeWorktreeItem({ landedState: "merged" })] },
    {
      subscriptionId: "sub-p2",
      domain: "worktree",
      method: "domain.worktree.watch",
      hostGeneration: "gen-1",
      seq: 3,
      replaceable: false,
      payload: { revision: 3, worktrees: [makeWorktreeItem({ landedState: "merged" })] },
    },
  );
  expect(observedPending.length).toBe(countBeforeDispose);
});
