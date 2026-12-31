import { signal } from "nsh";
import {
  currentCheckout, landingTarget, receiptState, type LossPrompt,
} from "../../../client-ts/src/worktree/index.ts";
import type { RemoteCommandResult } from "../../../client-ts/generated/host-protocol";
import {
  WORKTREE_DOMAIN as domain, WORKTREE_METHODS as methods,
  type WorktreeAllocate, type WorktreeDiff, type WorktreeDiffParams, type WorktreeEmpty,
  type WorktreeItem, type WorktreeKey, type WorktreeLand, type WorktreeList,
  type WorktreeOptions, type WorktreeRelease, type WorktreeResult,
} from "../../generated/domains/worktree";
import type { DomainSubscriptionHandle, DomainTransport } from "../../shared/domainTransport";

const project = (projectId: string) => ({ kind: "project", projectId } as const);

export function worktreeOptions(transport: DomainTransport, projectId: string) {
  return transport.call<WorktreeEmpty, WorktreeOptions>({
    kind: "query", domain, method: methods.options.method, scope: project(projectId), params: {},
  });
}

export async function allocate(
  transport: DomainTransport, projectId: string, commandId: string, params?: WorktreeAllocate,
): Promise<RemoteCommandResult> {
  const scope = project(projectId);
  const method = methods.allocate.method;
  let result: WorktreeResult | undefined;
  if (params) {
    result = await transport.mutate<WorktreeAllocate, WorktreeResult>({ domain, method, scope, commandId, params });
  } else {
    const response = await transport.receipt<WorktreeResult>({
      scope, commandId, expectedDomain: domain, expectedMethod: method,
    });
    const state = receiptState(commandId, undefined, response);
    if (state === "rejected") return {
      method: "session.create", commandId, submissionUnknown: false, admissionState: "rejected", target: { requestId: commandId },
    };
    if (state === "accepted") result = response.result;
  }
  if (!result?.threadId || !result.executionProjectId) throw Error("UNCONFIRMED");
  // The composer owns the draft handoff. Only the Host owns Turn 1, including
  // when the creation result represents a queued first message.
  return {
    method: "session.create", commandId, submissionUnknown: false, admissionState: "accepted",
    threadId: result.threadId, target: { requestId: commandId },
    receipt: { result },
  };
}

type Change =
  | { name: "land"; params: WorktreeLand }
  | { name: "retrySetup"; params: WorktreeKey }
  | { name: "release"; params: WorktreeRelease };

export function workbench(transport: DomainTransport, projectId: string, execution: string, thread: string) {
  const scope = project(projectId);
  const tree = signal<WorktreeItem | undefined>(undefined);
  const diff = signal<WorktreeDiff | undefined>(undefined);
  const branch = signal("");
  const status = signal("");
  const pending = signal(false);
  const loss = signal<LossPrompt | undefined>(undefined);
  const unresolved = signal<{ change: Change; commandId: string } | undefined>(undefined);
  let active = true;
  let revision = -1;
  let request = 0;
  let sub: DomainSubscriptionHandle<WorktreeList> | undefined;
  function accept(next: WorktreeList) {
    if (!active || next.revision < revision) return;
    revision = next.revision;
    const item = currentCheckout(next.worktrees, execution, thread);
    tree.set(item);
    if (item && !branch()) branch.set(landingTarget(item.baseRef, ""));
  }
  async function refresh() {
    const next = await transport.call<WorktreeEmpty, WorktreeList>({
      kind: "query", domain, method: methods.list.method, scope, params: {},
    });
    accept(next);
  }
  async function connect() {
    try {
      const watch = await transport.watch<WorktreeEmpty, WorktreeList>({
        domain, method: methods.watch.method, scope, params: {},
        onDelta: next => {
          accept(next);
          if (next.worktrees.some(item => item.setupState === "failed")) void refresh().catch(() => {});
        },
        onInvalidate: () => { if (active) status.set("offline"); },
      });
      if (!active) return void watch.dispose();
      sub = watch;
      accept(watch.snapshot);
    } catch {
      if (active) await refresh().catch(() => status.set("offline"));
    }
  }
  async function precheck() {
    const item = tree();
    if (!item || item.lifecycleState !== "active") return;
    const visit = ++request;
    diff.set(undefined);
    try {
      if (!branch()) {
        const options = await worktreeOptions(transport, projectId);
        if (visit !== request || !active) return;
        branch.set(options.defaultBranch);
      }
      const targetBranch = branch();
      const result = await transport.call<WorktreeDiffParams, WorktreeDiff>({
        kind: "query", domain, scope, method: methods.diff.method,
        params: { worktreeId: item.worktreeId, targetBranch },
      });
      if (visit === request && active && targetBranch === branch()) diff.set(result);
    } catch {
      if (active && visit === request) status.set("offline");
    }
  }
  function settled(result: WorktreeResult) {
    if (!active || result.worktreeId !== tree()?.worktreeId) return;
    loss.set(result.status === "confirmation_required"
      ? { worktreeId: result.worktreeId, paths: result.unsnapshottable, confirmed: false } : undefined);
    status.set(result.status);
    void refresh().catch(() => status.set("offline"));
  }
  async function recover() {
    const original = unresolved();
    if (!original || pending()) return;
    const { change, commandId } = original;
    pending.set(true);
    try {
      const response = await transport.receipt<WorktreeResult>({
        scope, commandId, expectedDomain: domain, expectedMethod: methods[change.name].method,
        expectedTarget: "worktree:" + change.params.worktreeId,
      });
      const state = receiptState(commandId, change.params.worktreeId, response);
      if (!active || state === "check") return;
      unresolved.set(undefined);
      if (state === "accepted" && response.result) settled(response.result);
      else status.set("blocked");
    } catch {
      // Keep the same command binding until the Host can resolve it.
    } finally { pending.set(false); }
  }
  async function mutate(change: Change) {
    if (pending() || unresolved() || !active || tree()?.worktreeId !== change.params.worktreeId) return;
    const commandId = crypto.randomUUID();
    pending.set(true);
    try {
      settled(await transport.mutate<Change["params"], WorktreeResult>({
        domain, scope, commandId, method: methods[change.name].method, params: change.params,
      }));
    } catch (e) {
      const failure = e as { notDispatched?: boolean; submissionUnknown?: boolean };
      if (failure?.notDispatched || failure?.submissionUnknown === false) status.set("blocked");
      else unresolved.set({ change, commandId });
    } finally { pending.set(false); }
  }
  void connect();
  return { tree, diff, branch, loss, status, pending, unresolved, mutate, recover, precheck,
    dispose() { active = false; request++; void sub?.dispose(); } };
}
export type Workbench = ReturnType<typeof workbench>;

export function watchProjectWorktrees(
  transport: DomainTransport,
  projectId: string,
  onChange: (worktrees: readonly WorktreeItem[]) => void,
) {
  const scope = project(projectId);
  let active = true;
  let revision = -1;
  let sub: DomainSubscriptionHandle<WorktreeList> | undefined;
  function accept(next: WorktreeList) {
    if (!active || next.revision < revision) return;
    revision = next.revision;
    onChange(next.worktrees);
  }
  async function refresh() {
    const next = await transport.call<WorktreeEmpty, WorktreeList>({
      kind: "query", domain, method: methods.list.method, scope, params: {},
    });
    accept(next);
  }
  async function connect() {
    try {
      const watch = await transport.watch<WorktreeEmpty, WorktreeList>({
        domain, method: methods.watch.method, scope, params: {},
        onDelta: next => {
          accept(next);
          if (next.worktrees.some(item => item.setupState === "failed")) void refresh().catch(() => {});
        },
        onInvalidate: () => { if (active) void refresh().catch(() => {}); },
      });
      if (!active) return void watch.dispose();
      sub = watch;
      accept(watch.snapshot);
    } catch {
      if (active) await refresh().catch(() => {});
    }
  }
  void connect();
  return {
    dispose() {
      active = false;
      void sub?.dispose();
    },
  };
}
