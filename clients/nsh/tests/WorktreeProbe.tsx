import { mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh-longbridge";
import { WorktreeStarter } from "../features/chat/composer/draft";
import { WorktreeStarterTrigger } from "../features/chat/WorktreeStarterPopover";
import type { ShellHostAdapter } from "../features/chat/types";
import { workbench } from "../features/worktree/model";
import { LandingBar, WorktreeBanner } from "../features/worktree/WorktreeBar";
import { OverviewPanel } from "../features/overview/OverviewPanel";
import type { DomainTransport } from "../shared/domainTransport";
import type { WorktreeItem } from "../generated/domains/worktree";

let failDiff = false;
let diffHeadCommit = "oid";
let diffDirty = false;
let diffPrecheck = "ready";
const item: WorktreeItem = {
  worktreeId: "opaque", executionProjectId: "child", threadId: "t", branchName: "wt-0123456789ab",
  baseRef: "refs/heads/main", baseCommit: "base", setupState: "failed", setupOutputTail: "setup error",
  lifecycleState: "active", queued: true, landedState: "unlanded", landedSourceHead: null, continuedFrom: null,
};
const ready = Promise.all([
  Storage.getItem("landedState"),
  Storage.getItem("failDiff"),
  Storage.getItem("landedSourceHead"),
  Storage.getItem("diffHeadCommit"),
  Storage.getItem("diffDirty"),
  Storage.getItem("diffPrecheck"),
]).then(
  ([landed, fail, sourceHead, headCommit, dirty, precheck]) => {
    if (landed && landed !== "unlanded") {
      Object.assign(item, {
        setupState: "succeeded",
        setupOutputTail: null,
        queued: false,
        landedState: landed,
        landedSourceHead: sourceHead || null,
      });
    }
    failDiff = fail === "1";
    if (headCommit) diffHeadCommit = headCommit;
    diffDirty = dirty === "1";
    if (precheck) diffPrecheck = precheck;
  },
);
const log = signal("");
const transport = {
  getConnectionState: () => ({ domainsV1Negotiated: true }),
  watch: async () => {
    await ready;
    return { snapshot: { revision: 1, worktrees: [{ ...item }] }, dispose: async () => {} };
  },
  call: async ({ method, params }: { method: string; params: Record<string, unknown> }) => {
    await ready;
    if (method === "domain.worktree.options") return { defaultBranch: "main", branches: ["main", "other"], environments: [] };
    if (method === "domain.worktree.list") return { revision: 2, worktrees: [{ ...item }] };
    if (failDiff) throw Error("diff unavailable");
    return {
      headCommit: diffHeadCommit,
      dirty: diffDirty,
      precheck: params.targetBranch === item.branchName ? "self_branch" : diffPrecheck,
    };
  },
  mutate: async ({ method, params }: { method: string; params: Record<string, unknown> }) => {
    log.set(method + " " + JSON.stringify(params));
    if (params.strategy === "push_branch") {
      return { worktreeId: item.worktreeId, status: "push_rejected", unsnapshottable: [] };
    }
    if (method === "domain.worktree.retrySetup") Object.assign(item, { setupState: "succeeded", queued: false });
    if (method === "domain.worktree.release" && !params.confirmPermanentLoss) {
      return { worktreeId: item.worktreeId, status: "confirmation_required", unsnapshottable: ["large.bin"] };
    }
    if (params.confirmPermanentLoss) Object.assign(item, { lifecycleState: "removed" });
    return { worktreeId: item.worktreeId, status: "ready", unsnapshottable: [] };
  },
} as unknown as DomainTransport;
const empty = { visible: false, items: [], allItems: [], totalCount: 0, hasMore: false, attentionCount: 0, runningCount: 0 };
const noop = () => {};
mount(() => {
  const m = workbench(transport, "project", "child", "t");
  const starter = new WorktreeStarter({ domainTransport: transport } as ShellHostAdapter,
    { projectId: "project", serviceGeneration: "generation" }, "/project");
  const tick = signal(0);
  void starter.load().then(() => { starter.choose(starter.defaultBranch); tick.set(1); });
  return <View class="flex-1">
    <WorktreeStarterTrigger tree={starter} tick={tick} open={() => false} onToggle={noop} />
    <WorktreeBanner model={() => m} onContinue={() => log.set("continue")} />
    <LandingBar model={m} />
    <Text testID="log">{log()}</Text>
    <Button testID="check.conflict" onPress={() => { const d = m.diff(); if (d) m.diff.set({ ...d, precheck: "conflict" }); }}>Conflict</Button>
    <OverviewPanel presentation={() => "gutter"} worktree={() => ({ branchLabel: m.tree()?.branchName ?? "" })}
      diffSummary={() => ({ additions: 0, deletions: 0, changedFiles: 0, changedTurns: 0 })}
      terminalTabCount={() => 0} terminalRunningCount={() => 0} terminalDisabled={() => false}
      browserTabCount={() => 0} browserDisabled={() => false} sideDisabled={() => false} pluginsDisabled={() => false}
      scheduledSection={() => empty} backgroundSection={() => empty}
      onOpenChanges={noop} onOpenFiles={noop} onOpenTerminal={noop} onOpenBrowser={noop} onOpenSide={noop}
      onOpenPlugins={noop} onOpenSwarm={noop} onInspectSchedule={noop} onOpenAllSchedules={noop}
      onClose={noop} onDismissOverlay={noop} />
  </View>;
});
