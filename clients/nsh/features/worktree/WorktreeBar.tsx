import { Text, View, effect, untracked } from "nsh";
import { Button, Input, ScrollArea, Switch } from "nsh-longbridge";
import { discardDecision, landingActions, landingStatusKey, setupGate } from "../../../client-ts/src/worktree/index.ts";
import { tr } from "../../shared/i18n";
import type { Workbench } from "./model";

export function WorktreeBanner(props: { model: () => Workbench | undefined; onContinue: () => void }) {
  return <View>{() => {
    const model = props.model();
    const tree = model?.tree();
    if (!model || !tree) return null;
    const gate = setupGate(tree);
    if (gate === "ready") return null;
    return <View testID="worktree.banner" class="gap-2 p-3 bg-muted rounded-lg">
      <Text class="text-sm font-medium text-foreground">{tree.branchName}</Text>
      {gate === "archived" ? <View class="gap-2">
        <Text class="text-xs text-muted-foreground">{tr("This worktree was removed. History is read-only.")}</Text>
        <Button size="sm" testID="worktree.continue" onPress={props.onContinue}>{tr("Continue in new conversation")}</Button>
      </View> : gate === "failed" ? <View class="gap-2">
        <Text class="text-xs text-destructive">{tr("Setup failed. Your message is still queued.")}</Text>
        {tree.setupOutputTail ? <ScrollArea class="max-h-24">
          <Text class="text-xs text-muted-foreground">{tree.setupOutputTail}</Text>
        </ScrollArea> : null}
        {model.unresolved() ? <ReceiptButton model={model} /> :
          <Button size="sm" testID="worktree.retry" disabled={model.pending()}
            onPress={() => void model.mutate({ name: "retrySetup", params: { worktreeId: tree.worktreeId } })}>
            {tr("Retry setup")}
          </Button>}
      </View> : <Text class="text-xs text-muted-foreground">{gate === "running"
        ? tr("Running setup. Your message is queued.") : gate === "queued"
          ? tr("Waiting for the first message receipt.") : tr("Worktree unavailable")}</Text>}
    </View>;
  }}</View>;
}

function ReceiptButton(props: { model: Workbench }) {
  return <Button size="sm" variant="outline" testID="worktree.receipt" disabled={props.model.pending()}
    onPress={() => void props.model.recover()}>{tr("Check original receipt")}</Button>;
}

export function LandingBar(props: { model: Workbench }) {
  const m = props.model;
  effect(() => {
    const id = m.tree()?.worktreeId;
    if (id) untracked(() => void m.precheck());
  });
  return <View>{() => {
    const tree = m.tree();
    if (!tree || tree.lifecycleState !== "active") return null;
    const { worktreeId } = tree;
    const diff = m.diff();
    const busy = m.pending() || !!m.unresolved();
    const actions = landingActions(tree, diff, busy);
    const loss = m.loss();
    const decision = discardDecision(tree, loss);
    const land = (strategy: string) => {
      if (diff) void m.mutate({ name: "land", params: {
        worktreeId, strategy, targetBranch: m.branch(), expectedOid: diff.headCommit,
      } });
    };
    const statusKey = landingStatusKey(tree, m.status(), diff);
    const text = statusKey === "push_rejected" ? tr("Push failed. Check the remote and target branch.")
      : statusKey === "blocked" ? tr("Worktree unavailable")
      : statusKey === "merged_local" ? tr("Merged")
      : statusKey === "pushed_branch" ? tr("Pushed")
      : statusKey === "discarded" ? tr("Archived")
      : statusKey === "dirty" ? tr("Commit your changes before landing.")
      : statusKey === "conflict" ? tr("Merge conflict. Resolve it before merging.")
      : statusKey === "self_branch" ? tr("Ready to push")
      : statusKey === "ready" ? tr("Ready to merge")
      : statusKey === "unavailable" ? tr("Local merge unavailable. Check the target branch.") : tr("Check target branch");
    return <View testID="worktree.landing" class="gap-2 p-3 border-b border-border">
      <Text class="text-sm font-medium text-foreground">{tree.branchName}</Text>
      <View class="flex-row items-center gap-2">
        <View class="flex-1"><Input size="sm" testID="worktree.target" value={m.branch()} disabled={busy}
          placeholder={tr("Target branch")} onChange={e => { m.branch.set(e.value); m.diff.set(undefined); m.status.set(""); }} /></View>
        <Button size="xs" variant="outline" disabled={busy} testID="worktree.precheck"
          onPress={() => void m.precheck()}>{tr("Check")}</Button>
      </View>
      <Text testID="worktree.precheckStatus" class="text-xs text-muted-foreground">{text}</Text>
      {m.unresolved() ? <ReceiptButton model={m} /> : decision === "ask" ? (
        <View class="flex-row flex-wrap gap-2">
          <Button size="xs" testID="worktree.merge" disabled={!actions.merge} onPress={() => land("merge_local")}>{tr("Merge locally")}</Button>
          <Button size="xs" testID="worktree.push" variant="outline" disabled={!actions.push} onPress={() => land("push_branch")}>{tr("Push branch")}</Button>
          <Button size="xs" testID="worktree.discard" variant="ghost" disabled={!actions.discard}
            onPress={() => m.loss.set({ worktreeId, paths: [], confirmed: false })}>{tr("Discard")}</Button>
        </View>
      ) : <View class="gap-2">
        <Text class="text-xs text-foreground">{loss?.paths.length
          ? tr("These files cannot be saved. Back them up before discarding.") : tr("Discard this worktree and keep its history?")}</Text>
        {loss?.paths.length ? <View class="gap-1">
          <ScrollArea class="max-h-24"><Text class="text-xs text-destructive">{loss.paths.join("\n")}</Text></ScrollArea>
          <View class="flex-row items-center gap-2">
            <Switch testID="worktree.permanent" checked={loss.confirmed} disabled={busy}
              onChange={e => m.loss.set({ ...loss, confirmed: e.checked })} />
            <Text class="text-xs text-foreground">{tr("Permanently discard these files")}</Text>
          </View>
        </View> : null}
        <View class="flex-row gap-2">
          <Button size="xs" variant="ghost" disabled={busy} onPress={() => m.loss.set(undefined)}>{tr("Cancel")}</Button>
          <Button size="xs" testID="worktree.confirm" disabled={!actions.discard || decision === "blocked"}
            onPress={() => void m.mutate({ name: "release", params: { worktreeId, confirmPermanentLoss: decision === "permanent" } })}>
            {tr("Confirm discard")}
          </Button>
        </View>
      </View>}
    </View>;
  }}</View>;
}
