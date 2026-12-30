import { statusText, tr } from "../../shared/i18n";
import { Text, View, colorScheme, effect, untracked } from "nsh";
import { Button as BaseButton, DiffView } from "nsh/base";
import { Icon } from "nsh-icon";
import { ChevronDown, ChevronRight, FileDiff, FileText, GitCompareArrows, RefreshCw } from "nsh-icon-lucide";
import { Badge, Button, Spinner } from "nsh-longbridge";
import { calmNoticeColors, iconClassFor } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { changedFileToPatch, estimateDiffViewHeight, type KeyedStore } from "./chatFormat";
import type { LoadState } from "./decisions";
import type { TurnFileSummary } from "./types";
import type { ExistingThreadWorkflow } from "./workflows";

export type TurnFileSummaryCardProps = {
  turnId: string;
  itemId?: string;
  filesEditedHint?: number;
  workflow: ExistingThreadWorkflow;
  summaryCache: KeyedStore<LoadState<TurnFileSummary>>;
  expandedFiles: KeyedStore<boolean>;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenReview?: (turnId: string, path?: string) => void;
};

/**
 * 轮次变更文件汇总卡片：
 * - 经 `workflow.loadDetail(a => a.files(turnId, itemId), publish)` 读取 Host 权威差异（整轮省略 `itemId`）；
 * - `available` 态呈现文件列表、+/- 行数与可展开 `<DiffView>` hunks（Host 仅确认 `changed`，绝不推断新增/删除标签）；
 * - `unavailable` 态显式展示 `notice`，可选差异读取失败保留单行重试入口。
 */
export function TurnFileSummaryCard(props: TurnFileSummaryCardProps) {
  const cacheKey = () => `${props.turnId}:${props.itemId ?? ""}`;
  const fileToggleKey = (path: string) => `${props.turnId}:${props.itemId ?? ""}:${path}`;

  const loadSummary = () => {
    const key = cacheKey();
    if (props.summaryCache.peek(key)?.kind === "loading") return;
    void props.workflow.loadDetail(
      (actions) => actions.files(props.turnId, props.itemId),
      (state) => props.summaryCache.set(key, state),
    );
  };

  effect(() => {
    const key = cacheKey();
    untracked(() => {
      if (!props.summaryCache.peek(key) && props.workflow.actions()) {
        queueMicrotask(() => {
          if (!props.summaryCache.peek(key) && props.workflow.actions()) {
            loadSummary();
          }
        });
      }
    });
  });

  return (
    <View testID={`turn.files.${props.turnId}`} style={{ width: "100%" }}>
      {() => {
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const notice = calmNoticeColors(scheme);
        const state = props.summaryCache.get(cacheKey());

        if (!state || state.kind === "loading") {
          return (
            <View
              testID={`turn.files.loading.${props.turnId}`}
              style={{
                borderRadius: tokens.radius.md,
                borderWidth: 1,
                borderColor: palette.border,
                backgroundColor: palette.surface,
                padding: tokens.spacing.sm,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: tokens.spacing.xs,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Spinner size="xs" />
                <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                  {props.filesEditedHint
                    ? tr("Loading {0} changed file{1}…", props.filesEditedHint, props.filesEditedHint === 1 ? "" : "s")
                    : tr("Loading changed files…")}
                </Text>
              </View>
              {!state ? (
                <Button variant="outline" size="xs" onPress={loadSummary}>
                  {tr("Load summary")}
                </Button>
              ) : null}
            </View>
          );
        }

        if (state.kind === "error") {
          return (
            <View testID={`turn.files.error.${props.turnId}`} role="status"
              style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon icon={FileDiff} size={14} class={iconClassFor(scheme, "muted")} />
              <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                {tr("Changed files")}
              </Text>
              <Button variant="ghost" size="xs" onPress={loadSummary}
                accessibilityLabel={tr("Changed files unavailable · {0}", statusText(state.code))}>
                <Icon icon={RefreshCw} size={12} class={iconClassFor(scheme, "muted")} />
                {tr("Retry")}
              </Button>
            </View>
          );
        }

        const summary = state.value;
        if (summary.state === "unavailable") {
          return (
            <View
              testID={`turn.files.unavailable.${props.turnId}`}
              role="status"
              style={{
                borderRadius: tokens.radius.md,
                borderWidth: 1,
                borderColor: notice.border,
                backgroundColor: notice.bg,
                padding: tokens.spacing.sm,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: tokens.spacing.sm,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                <Icon icon={FileDiff} size={14} class={iconClassFor(scheme, "muted")} />
                <Text style={{ flex: 1, fontSize: tokens.typography.meta, color: notice.text }}>
                  {statusText(summary.notice || "") || tr("File change summary is unavailable for this turn.")}
                </Text>
              </View>
              <Button variant="ghost" size="xs" onPress={loadSummary}>
                <Icon icon={RefreshCw} size={12} class={iconClassFor(scheme, "muted")} />
                {tr("Refresh")}
              </Button>
            </View>
          );
        }

        const totalAdditions = summary.files.reduce((sum, file) => sum + file.additions, 0);
        const totalDeletions = summary.files.reduce((sum, file) => sum + file.deletions, 0);

        return (
          <View
            testID={`turn.files.available.${props.turnId}`}
            style={{
              borderRadius: tokens.radius.md,
              borderWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.surface,
              overflow: "hidden",
            }}
          >
            {/* 顶部汇总头 */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingLeft: tokens.spacing.sm,
                paddingRight: tokens.spacing.sm,
                paddingTop: 8,
                paddingBottom: 8,
                borderBottomWidth: summary.files.length > 0 ? 1 : 0,
                borderColor: palette.border,
                gap: tokens.spacing.xs,
                flexWrap: "wrap",
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                <Icon icon={FileDiff} size={14} class={iconClassFor(scheme, "default")} />
                <Text style={{ fontSize: tokens.typography.meta, fontWeight: "600", color: palette.text }}>
                  {summary.files.length === 1
                    ? tr("1 file changed")
                    : tr("{0} files changed", summary.files.length)}
                </Text>
                <Text style={{ fontSize: tokens.typography.meta, fontWeight: "500", color: palette.successText }}>
                  {`+${totalAdditions}`}
                </Text>
                <Text style={{ fontSize: tokens.typography.meta, fontWeight: "500", color: palette.warningText }}>
                  {`−${totalDeletions}`}
                </Text>
                {summary.partial ? <Badge variant="warning">{tr("Partial")}</Badge> : null}
              </View>
              <View class="flex-row items-center gap-1">
                {props.onOpenReview ? (
                  <Button
                    variant="outline"
                    size="xs"
                    testID={`turn.files.review.${props.turnId}`}
                    onPress={() => props.onOpenReview?.(props.turnId)}
                  >
                    <Icon icon={GitCompareArrows} size={12} class={iconClassFor(scheme, "default")} />
                    {tr("View in Changes")}
                  </Button>
                ) : null}
                <Button variant="ghost" size="xs" onPress={loadSummary} accessibilityLabel={tr("Refresh changed files")}>
                  <Icon icon={RefreshCw} size={12} class={iconClassFor(scheme, "muted")} />
                  {tr("Refresh")}
                </Button>
              </View>
            </View>

            {summary.notice ? (
              <View
                style={{
                  paddingLeft: tokens.spacing.sm,
                  paddingRight: tokens.spacing.sm,
                  paddingTop: 5,
                  paddingBottom: 5,
                  borderBottomWidth: summary.files.length > 0 ? 1 : 0,
                  borderColor: palette.border,
                  backgroundColor: notice.bg,
                }}
              >
                <Text style={{ fontSize: tokens.typography.micro, color: notice.text }}>
                  {statusText(summary.notice)}
                </Text>
              </View>
            ) : null}

            {/* 逐文件清单 + 可展开内联 DiffView */}
            {summary.files.length === 0 ? (
              <View style={{ padding: tokens.spacing.sm }}>
                <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                  {tr("No changed files recorded for this turn.")}
                </Text>
              </View>
            ) : (
              <View>
                {summary.files.map((file, idx) => {
                  const toggleKey = fileToggleKey(file.path);
                  const expanded = Boolean(props.expandedFiles.get(toggleKey));
                  const patch = expanded ? changedFileToPatch(file) : "";
                  return (
                    <View
                      style={{
                        borderTopWidth: idx > 0 ? 1 : 0,
                        borderColor: palette.border,
                      }}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          paddingLeft: tokens.spacing.sm,
                          paddingRight: tokens.spacing.xs,
                          paddingTop: 6,
                          paddingBottom: 6,
                          gap: tokens.spacing.xs,
                        }}
                      >
                        {props.onOpenFile ? (
                          <BaseButton
                            testID={`turn.file.open.${props.turnId}.${idx}`}
                            accessibilityLabel={tr("Open {0} in Files", file.path)}
                            class="flex-1 flex-row items-center gap-1.5 rounded px-1 py-0.5 hover:bg-muted focus-visible:border focus-visible:border-ring"
                            onPress={() => props.onOpenFile?.(file.path)}
                          >
                            <Icon icon={FileText} size={13} class={iconClassFor(scheme, "muted")} />
                            <Text class="flex-1 text-xs text-foreground truncate">
                              {file.path}
                            </Text>
                          </BaseButton>
                        ) : (
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                            <Icon icon={FileText} size={13} class={iconClassFor(scheme, "muted")} />
                            <Text
                              style={{
                                flex: 1,
                                fontSize: tokens.typography.meta,
                                color: palette.text,
                                numberOfLines: 1,
                                textOverflow: "ellipsis",
                              }}
                            >
                              {file.path}
                            </Text>
                          </View>
                        )}
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          {/* Host 协议仅确认 status="changed"，严格展示 changed，禁止推断新增或删除。 */}
                          <Badge variant="outline">{file.status}</Badge>
                          <Text
                            style={{
                              fontSize: tokens.typography.micro,
                              fontWeight: "500",
                              color: palette.successText,
                            }}
                          >
                            {`+${file.additions}`}
                          </Text>
                          <Text
                            style={{
                              fontSize: tokens.typography.micro,
                              fontWeight: "500",
                              color: palette.warningText,
                            }}
                          >
                            {`−${file.deletions}`}
                          </Text>
                          {props.onOpenReview ? (
                            <Button
                              variant="ghost"
                              size="xs"
                              testID={`turn.file.review.${props.turnId}.${idx}`}
                              onPress={() => props.onOpenReview?.(props.turnId, file.path)}
                            >
                              {tr("Review")}
                            </Button>
                          ) : null}
                          <Button
                            variant="ghost"
                            size="xs"
                            expandable
                            expanded={expanded}
                            testID={`turn.file.toggle.${props.turnId}.${idx}`}
                            onPress={() => props.expandedFiles.set(toggleKey, !expanded)}
                          >
                            <Icon
                              icon={expanded ? ChevronDown : ChevronRight}
                              size={13}
                              class={iconClassFor(scheme, "muted")}
                            />
                            {expanded ? tr("Hide diff") : tr("Diff")}
                          </Button>
                        </View>
                      </View>
                      {expanded ? (
                        patch ? (
                          <View
                            style={{
                              borderTopWidth: 1,
                              borderColor: palette.border,
                              backgroundColor: palette.bg,
                            }}
                          >
                            <DiffView
                              testID={`turn.file.diff.${props.turnId}.${idx}`}
                              accessibilityLabel={tr("Diff for {0}", file.path)}
                              layout="unified"
                              fontSize={tokens.typography.meta}
                              patch={patch}
                              style={{ height: estimateDiffViewHeight(patch, 260) }}
                            />
                          </View>
                        ) : (
                          <View
                            style={{
                              borderTopWidth: 1,
                              borderColor: palette.border,
                              padding: tokens.spacing.sm,
                            }}
                          >
                            <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                              {tr("No text hunks available for this file.")}
                            </Text>
                          </View>
                        )
                      ) : null}
                    </View>
                  );
                })}
              </View>
            )}
          </View>
        );
      }}
    </View>
  );
}
