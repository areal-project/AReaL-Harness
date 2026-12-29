import { nonGitFolder } from "../../../client-ts/src/composer-session/index.ts";
import { statusText, tr, uiLocale } from "../../shared/i18n";
import { Overlay, Text, View, colorScheme, signal, type ViewRef } from "nsh";
import { Icon } from "nsh-icon";
import {
  Check,
  ChevronDown,
  GitBranch,
  GitFork,
  RefreshCw,
  Search,
  Settings,
  X,
} from "nsh-icon-lucide";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  Input,
  ScrollArea,
  Separator,
  Spinner,
  Switch,
} from "nsh-longbridge";
import { calmNoticeColors, iconClassFor } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { WorktreeStarter } from "./composer/draft";
import { worktreePhaseMeta } from "./composer/uiHelpers";

export function WorktreeStarterTrigger(props: {
  tree: WorktreeStarter;
  tick: () => number;
  open: () => boolean;
  disabled?: () => boolean;
  onToggle: () => void;
}) {
  return (
    <View style={{ alignSelf: "flex-start" }}>
      {() => {
        void props.tick();
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const sel = props.tree.selection;
        const rec = props.tree.record;
        const label = sel ? tr("Worktree · {0}", sel.ref || "HEAD") : tr("Worktree");
        const phase = rec ? worktreePhaseMeta(rec.state) : null;
        return (
          <Button
            variant={props.open() || sel ? "secondary" : "ghost"}
            size="xs"
            testID="draft.worktreeTrigger"
            disabled={Boolean(props.disabled?.())}
            accessibilityLabel={tr("Worktree settings · {0}", label)}
            onPress={props.onToggle}
            labelStyle={{ fontSize: tokens.typography.meta, color: palette.text }}
          >
            <Icon icon={GitFork} size={13} class={iconClassFor(scheme, sel ? "default" : "muted")} />
            {label}
            {phase ? (
              <Badge variant={phase.variant} testID="draft.worktreeTrigger.phase">
                {phase.label}
              </Badge>
            ) : null}
            <Icon icon={ChevronDown} size={12} class={iconClassFor(scheme, "muted")} />
          </Button>
        );
      }}
    </View>
  );
}

/**
 * 新建对话 WorktreeStarter 弹层：
 * - 接入 Stage A `tree.load / branches / choose / progress / cancel / fallback`；
 * - 仅未建成且无未决写才允许 `fallback()` 回原目录。
 */
export type WorktreeStarterPanelActions = {
  onReload: () => void;
  onChoose: (ref?: string, environmentId?: string, branch?: string) => void;
  onDisableWorktree: () => void;
  onRefreshProgress: () => void;
  onCancelWorktree: () => void;
  onCheckCancel?: () => void;
  onFallback: () => void;
  onConfigureEnvironments?: () => void;
  onClose: () => void;
};

export type WorktreeStarterPanelState = {
  open: boolean;
  loading: boolean;
  error: string;
  canFallback: boolean;
  canCancel: boolean;
  hasPendingCancel?: boolean;
  busy?: boolean;
};

export function WorktreeStarterPanel(props: {
  tree: WorktreeStarter;
  tick: () => number;
  anchor?: () => ViewRef | undefined;
  onDismiss?: (reason: "outside-press" | "escape-key") => void;
  state: () => WorktreeStarterPanelState;
  actions: WorktreeStarterPanelActions;
}) {
  const branchQuery = signal("");
  const customBranch = signal(props.tree.selection?.branch ?? "");
  const confirmingCancel = signal(false);

  return (
    <View>
      {() => {
        const panel = props.state();
        if (!panel.open) return null;
        void props.tick();
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const nonGit = props.tree.options && nonGitFolder(props.tree.options);
        const options = nonGit ? undefined : props.tree.options;
        const selection = props.tree.selection;
        const record = props.tree.record;
        const enabled = Boolean(selection);
        const loading = panel.loading;
        const err = panel.error;
        const locked = Boolean(panel.busy) || Boolean(props.tree.requestId) || Boolean(panel.hasPendingCancel);
        const rawBranches = options ? props.tree.branches(branchQuery()) : [];
        const filteredBranches =
          !branchQuery().trim() || "head".includes(branchQuery().trim().toLowerCase())
            ? ["HEAD", ...rawBranches.filter((b) => b !== "HEAD")]
            : rawBranches;
        const environments = options?.environments ?? [];
        const selectedRef = selection?.ref ?? "HEAD";
        const selectedEnvId = selection?.mode === "worktree" ? selection.environmentId : undefined;
        const phase = record ? worktreePhaseMeta(record.state) : null;

        const content = (
          <Card
            testID="draft.worktreePopover"
            style={{
              backgroundColor: palette.surfaceElevated,
              borderColor: palette.borderStrong,
              borderWidth: 1,
              borderRadius: tokens.radius.md,
            }}
          >
            <CardContent style={{ padding: tokens.spacing.sm, gap: tokens.spacing.sm }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Icon icon={GitFork} size={14} class={iconClassFor(scheme, "default")} />
                  <Text
                    style={{
                      fontSize: tokens.typography.meta,
                      fontWeight: "600",
                      color: palette.text,
                    }}
                  >
                    {tr("Local Worktree")}
                  </Text>
                  {loading ? <Spinner size="sm" /> : null}
                </View>
                <Button
                  variant="ghost"
                  size="xs"
                  iconOnly
                  testID="draft.worktreePopover.close"
                  accessibilityLabel={tr("Close worktree starter")}
                  onPress={props.actions.onClose}
                >
                  <Icon icon={X} size={13} class={iconClassFor(scheme, "muted")} />
                </Button>
              </View>

              {err ? (
                <Alert variant="destructive" testID="draft.worktreeError">
                  <AlertTitle>{tr("Worktree operation failed")}</AlertTitle>
                  <AlertDescription>{statusText(err)}</AlertDescription>
                  <AlertAction>
                    <Button variant="outline" size="xs" onPress={props.actions.onReload}>
                      {tr("Retry")}
                    </Button>
                  </AlertAction>
                </Alert>
              ) : null}

              {nonGit ? (
                <Text testID="draft.worktreeNonGit" class="text-sm text-muted-foreground">
                  {uiLocale() === "zh-CN" ? "此文件夹不是 Git 仓库，无法创建工作树。" : "This folder is not a Git repository. Worktrees are unavailable."}
                </Text>
              ) : <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: tokens.spacing.sm,
                }}
              >
                <View style={{ flex: 1, gap: 2 }}>
                  <Text
                    style={{
                      fontSize: tokens.typography.meta,
                      fontWeight: "500",
                      color: palette.text,
                    }}
                  >
                    {tr("Work in a new worktree")}
                  </Text>
                  <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                    {tr("Isolate changes on a new branch before starting the conversation.")}
                  </Text>
                </View>
                <Switch
                  testID="draft.worktreeSwitch"
                  checked={enabled}
                  disabled={locked || loading || !options}
                  onChange={(e) => {
                    if (e.checked) {
                      props.actions.onChoose(selectedRef, selectedEnvId, customBranch().trim());
                    } else {
                      props.actions.onDisableWorktree();
                    }
                  }}
                />
              </View>}

              {/* 分支搜索与选择 */}
              {options ? (
                <View style={{ gap: 6 }}>
                  <Separator />
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Icon icon={GitBranch} size={13} class={iconClassFor(scheme, "muted")} />
                    <Text
                      style={{
                        fontSize: tokens.typography.micro,
                        fontWeight: "600",
                        color: palette.muted,
                      }}
                    >
                      {tr("Start branch")}
                    </Text>
                    <Badge variant="outline" testID="draft.worktreeSelectedBranch">
                      {selectedRef}
                    </Badge>
                  </View>

                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Icon icon={Search} size={12} class={iconClassFor(scheme, "muted")} />
                    <View style={{ flex: 1 }}>
                      <Input
                        testID="draft.worktreeBranchSearch"
                        size="sm"
                        placeholder={tr("Search branches…")}
                        disabled={locked}
                        value={branchQuery()}
                        onChange={(e) => branchQuery.set(e.value)}
                      />
                    </View>
                  </View>

                  <ScrollArea style={{ maxHeight: 132 }}>
                    <View style={{ gap: 2 }}>
                      {filteredBranches.length === 0 ? (
                        <Text
                          style={{
                            fontSize: tokens.typography.micro,
                            color: palette.muted,
                            padding: 6,
                          }}
                        >
                          {tr("No matching branches.")}
                        </Text>
                      ) : (
                        filteredBranches.map((branch) => {
                          const isSelected = enabled && selectedRef === branch;
                          return (
                            <Button
                              variant={isSelected ? "secondary" : "ghost"}
                              size="xs"
                              testID={`draft.worktreeBranch.${branch}`}
                              disabled={locked}
                              onPress={() =>
                                props.actions.onChoose(branch, selectedEnvId, customBranch().trim())
                              }
                              style={{ width: "100%", justifyContent: "space-between" }}
                            >
                              <Text
                                style={{
                                  fontSize: tokens.typography.meta,
                                  fontWeight: isSelected ? "600" : "400",
                                  color: palette.text,
                                }}
                              >
                                {branch}
                              </Text>
                              {isSelected ? (
                                <Icon
                                  icon={Check}
                                  size={12}
                                  class={iconClassFor(scheme, "default")}
                                />
                              ) : null}
                            </Button>
                          );
                        })
                      )}
                    </View>
                  </ScrollArea>

                  {/* 可选新分支名 */}
                  {enabled ? (
                    <Input
                      testID="draft.worktreeBranchName"
                      size="sm"
                      placeholder={tr("Optional branch name (prefix: {0})", options.settings.branchPrefix || "areal")}
                      disabled={locked}
                      value={customBranch()}
                      onChange={(e) => {
                        customBranch.set(e.value);
                        if (!locked) props.actions.onChoose(selectedRef, selectedEnvId, e.value.trim());
                      }}
                    />
                  ) : null}

                  {/* Environment 选择 */}
                  <Separator />
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Icon icon={Settings} size={13} class={iconClassFor(scheme, "muted")} />
                      <Text
                        style={{
                          fontSize: tokens.typography.micro,
                          fontWeight: "600",
                          color: palette.muted,
                        }}
                      >
                        {tr("Environment")}
                      </Text>
                    </View>
                    {props.actions.onConfigureEnvironments ? (
                      <Button
                        variant="ghost"
                        size="xs"
                        testID="draft.worktreeConfigureEnv"
                        onPress={props.actions.onConfigureEnvironments}
                      >
                        {uiLocale() === "zh-CN" ? "配置环境" : "Configure environments"}
                      </Button>
                    ) : null}
                  </View>

                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                    <Button
                      variant={enabled && !selectedEnvId ? "default" : "outline"}
                      size="xs"
                      testID="draft.worktreeEnv.none"
                      disabled={locked}
                      onPress={() => props.actions.onChoose(selectedRef, undefined, customBranch().trim())}
                    >
                      {enabled && !selectedEnvId ? (
                        <Icon icon={Check} size={11} class={iconClassFor(scheme, "inverted")} />
                      ) : null}
                      {tr("None")}
                    </Button>
                    {environments.map((env) => {
                      const activeEnv = enabled && selectedEnvId === env.id;
                      return (
                        <Button
                          variant={activeEnv ? "default" : "outline"}
                          size="xs"
                          testID={`draft.worktreeEnv.${env.id}`}
                          disabled={locked}
                          onPress={() => props.actions.onChoose(selectedRef, env.id, customBranch().trim())}
                        >
                          {activeEnv ? (
                            <Icon icon={Check} size={11} class={iconClassFor(scheme, "inverted")} />
                          ) : null}
                          {env.name}
                        </Button>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              {/* 创建进度 / 取消 / 核对取消 / 回退原目录 */}
              {props.tree.requestId || record || panel.hasPendingCancel ? (
                <View
                  testID="draft.worktreeStatus"
                  style={{
                    gap: 6,
                    padding: 8,
                    borderRadius: tokens.radius.sm,
                    borderWidth: 1,
                    borderColor: calmNoticeColors(scheme).border,
                    backgroundColor: calmNoticeColors(scheme).bg,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text
                        style={{
                          fontSize: tokens.typography.meta,
                          fontWeight: "600",
                          color: palette.text,
                        }}
                      >
                        {tr("Worktree status")}
                      </Text>
                      {phase ? (
                        <Badge variant={phase.variant} testID="draft.worktreeStatus.badge">
                          {phase.label}
                        </Badge>
                      ) : (
                        <Badge variant="info" testID="draft.worktreeStatus.badge">
                          {tr("Creating")}
                        </Badge>
                      )}
                    </View>
                    {props.tree.requestId ? (
                      <Button
                        variant="outline"
                        size="xs"
                        testID="draft.worktreeProgress"
                        onPress={props.actions.onRefreshProgress}
                      >
                        <Icon icon={RefreshCw} size={11} class={iconClassFor(scheme, "default")} />
                        {tr("Refresh")}
                      </Button>
                    ) : null}
                  </View>

                  {record?.path ? (
                    <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                      {tr("Path: {0}", record.path)}
                    </Text>
                  ) : null}

                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {panel.hasPendingCancel && props.actions.onCheckCancel ? (
                      <Button
                        variant="outline"
                        size="xs"
                        testID="draft.worktreeCheckCancel"
                        onPress={props.actions.onCheckCancel}
                      >
                        {tr("Check cancellation")}
                      </Button>
                    ) : null}

                    {panel.canCancel && !confirmingCancel() ? (
                      <Button
                        variant="outline"
                        size="xs"
                        testID="draft.worktreeCancel"
                        onPress={() => confirmingCancel.set(true)}
                      >
                        {tr("Cancel creation")}
                      </Button>
                    ) : null}

                    {panel.canCancel && confirmingCancel() ? (
                      <View style={{ gap: 4, width: "100%" }}>
                        <Text style={{ fontSize: tokens.typography.micro, color: palette.warningText }}>
                          {tr("Cancelling stops setup, though a partially created worktree folder may remain on disk.")}
                        </Text>
                        <View style={{ flexDirection: "row", gap: 6 }}>
                          <Button
                            variant="destructive"
                            size="xs"
                            testID="draft.worktreeCancel.confirm"
                            onPress={() => {
                              confirmingCancel.set(false);
                              props.actions.onCancelWorktree();
                            }}
                          >
                            {tr("Confirm cancel")}
                          </Button>
                          <Button
                            variant="ghost"
                            size="xs"
                            onPress={() => confirmingCancel.set(false)}
                          >
                            {tr("Keep waiting")}
                          </Button>
                        </View>
                      </View>
                    ) : null}

                    {panel.canFallback ? (
                      <Button
                        variant="secondary"
                        size="xs"
                        testID="draft.worktreeFallback"
                        onPress={props.actions.onFallback}
                      >
                        {tr("Fallback to project folder")}
                      </Button>
                    ) : null}
                  </View>
                </View>
              ) : null}
            </CardContent>
          </Card>
        );
        const anchor = props.anchor?.();
        if (!anchor) return props.anchor ? null : content;
        return (
          <Overlay anchor={anchor} placement="top" align="end" offset={40} margin={12}
            onPressOutside={() => props.onDismiss?.("outside-press")}
            onCancel={() => props.onDismiss?.("escape-key")}>
            <View class="w-[384px]">{content}</View>
          </Overlay>
        );
      }}
    </View>
  );
}
