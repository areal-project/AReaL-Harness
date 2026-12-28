import { statusText, tr } from "../../shared/i18n";
import { Scroll, Text, View, cleanup, colorScheme, signal } from "nsh";
import { Button as BaseButton, DiffView } from "nsh/base";
import { Icon } from "nsh-icon";
import { FileText, GitCompareArrows, RefreshCw, TriangleAlert, X } from "nsh-icon-lucide";
import {
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Tooltip,
} from "nsh-longbridge";

import { TITLE_BAR_HEIGHT, iconClassFor, navSelectedFill } from "../../ui-kit/design";
import { elevationLadder, hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { ShellProjectRow, Target } from "../sidebar/index";

type FileChange = {
  path: string;
  binary?: boolean;
  additions: number;
  deletions: number;
  hunks: Array<{
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: Array<{ kind: "add" | "del" | "context" | "meta"; text: string }>;
  }>;
};
type Review = {
  token: string;
  files: FileChange[];
  truncated?: boolean;
  turnId?: string;
  notice?: string;
  stale?: boolean;
};
export type Scope = {
  host: { request?<T>(method: string, params?: Record<string, unknown>): Promise<T> };
  target: Target;
  project: ShellProjectRow;
};

export async function readReview(
  scope: Scope,
  mode: "summary" | "detail" | { turnId: string },
): Promise<Review> {
  const { host, project, target } = scope;
  if (!host.request || project.projectId !== target.projectId) throw Error("Review unavailable");
  const request = {
    projectId: project.alias?.projectId ?? target.projectId,
    threadId: target.threadId,
    ...(typeof mode === "string"
      ? { operation: "review", scope: "unstaged", summaryOnly: mode === "summary" }
      : { operation: "turnReview", turnId: mode.turnId }),
  };
  const review = await host.request<Review>("desktop.command", {
    ...target,
    sourceId: project.alias?.sourceId,
    serviceGeneration: project.serviceGeneration,
    command: "workspace",
    request,
  });
  if (
    !Array.isArray(review.files) ||
    review.stale ||
    (typeof mode !== "string" && review.turnId !== mode.turnId)
  )
    throw Error("Stale review");
  return review;
}

export function filePatch(summary: Review, detail: Review, path: string) {
  if (
    !summary.token ||
    detail.stale ||
    summary.token !== detail.token ||
    summary.turnId !== detail.turnId ||
    !summary.files.some((f) => f.path === path)
  )
    throw Error("Stale review");
  const file = detail.files.find((f) => f.path === path);
  if (!file) throw Error("Stale review");
  if (file.binary || !file.hunks.length) return "";
  const prefix = { add: "+", del: "-", context: " ", meta: "\\" };
  // 文件名只作标题，不能让换行或特殊路径改变补丁结构。
  return (
    [
      "--- a/file",
      "+++ b/file",
      ...file.hunks.flatMap((h) => [
        "@@ -" + h.oldStart + "," + h.oldLines + " +" + h.newStart + "," + h.newLines + " @@",
        ...h.lines.map((l) => prefix[l.kind] + l.text),
      ]),
    ].join("\n") + "\n"
  );
}

export function ReviewPane(props: Scope & { turns: string[]; close: () => void }) {
  const data = signal<Review | null>(null);
  const loading = signal(true);
  const errorText = signal("");
  const status = signal("");
  const patch = signal("");
  const selected = signal("");
  const activeTurnId = signal<string | undefined>(undefined);
  let epoch = 0;
  cleanup(() => {
    epoch++;
  });

  async function load(turnId?: string) {
    const id = ++epoch;
    activeTurnId.set(turnId);
    loading.set(true);
    errorText.set("");
    data.set(null);
    patch.set("");
    selected.set("");
    status.set("Loading changes…");
    try {
      const review = await readReview(props, turnId ? { turnId } : "detail");
      if (id !== epoch) return;
      data.set(review);
      loading.set(false);
      const first = review.files[0];
      if (first) { selected.set(first.path); patch.set(first.binary ? "" : filePatch(review, review, first.path)); }
      status.set(first?.binary ? "Binary file · no text diff" : review.truncated ? "Truncated diff" : review.notice || (first ? "" : "No changes"));
    } catch {
      if (id === epoch) {
        loading.set(false);
        errorText.set("Review unavailable or stale. Refresh to retry.");
        status.set("Review unavailable or stale. Refresh to retry.");
      }
    }
  }

  async function show(file: FileChange) {
    const summary = data();
    if (!summary) return;
    const id = ++epoch;
    patch.set("");
    selected.set(file.path);
    if (file.binary) {
      status.set("Binary file · no text diff");
      return;
    }
    status.set("Loading patch…");
    try {
      const detail = summary.turnId ? summary : await readReview(props, "detail");
      if (id !== epoch) return;
      const text = filePatch(summary, detail, file.path);
      patch.set(text);
      status.set(detail.truncated ? "Truncated diff" : text ? "" : "No text hunks");
    } catch {
      if (id === epoch) status.set("Stale or unavailable diff. Refresh changes.");
    }
  }

  void load();

  const totalAdditions = () =>
    (data()?.files ?? []).reduce((sum, f) => sum + (f.binary ? 0 : f.additions), 0);
  const totalDeletions = () =>
    (data()?.files ?? []).reduce((sum, f) => sum + (f.binary ? 0 : f.deletions), 0);

  return (
    <View
      testID="review.pane"
      style={{
        flex: 1,
        backgroundColor: surfacePalette(colorScheme()).bg,
      }}
    >
      {/* 与主工作区 46pt TitleBar 齐平的 Inspector 顶栏 */}
      <View
        testID="inspector.header"
        style={{
          height: TITLE_BAR_HEIGHT,
          paddingLeft: 12,
          paddingRight: 8,
          borderBottomWidth: hairlineTokens(colorScheme()).width,
          borderColor: hairlineTokens(colorScheme()).resting,
          backgroundColor: elevationLadder(colorScheme()).L1,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        }}
      >
        <Icon icon={GitCompareArrows} size={15} class={iconClassFor(colorScheme(), "muted")} />
        <Text
          style={{
            flex: 1,
            color: surfacePalette(colorScheme()).text,
            fontSize: 13.5,
            fontWeight: "600",
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {tr("Changes")}
        </Text>
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          testID="review.refresh"
          accessibilityLabel={tr("Refresh changes")}
          tooltip={<Tooltip>{tr("Refresh changes")}</Tooltip>}
          onPress={() => void load(activeTurnId())}
        >
          <Icon icon={RefreshCw} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          testID="review.close"
          accessibilityLabel={tr("Close changes")}
          tooltip={<Tooltip>{tr("Close")}</Tooltip>}
          onPress={props.close}
        >
          <Icon icon={X} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
      </View>

      {/* 紧凑范围与统计工具条（对齐 Electron GitPane review-toolbar） */}
      <View
        testID="review.toolbar"
        style={{
          paddingLeft: 10,
          paddingRight: 10,
          paddingTop: 6,
          paddingBottom: 6,
          borderBottomWidth: 1,
          borderColor: surfacePalette(colorScheme()).border,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        }}
      >
        <Scroll horizontal style={{ flex: 1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <BaseButton
              testID="review.scope.unstaged"
              accessibilityLabel={tr("Unstaged changes")}
              accessibilityState={{ selected: !activeTurnId() }}
              onPress={() => void load()}
              style={{
                paddingLeft: 8,
                paddingRight: 8,
                paddingTop: 4,
                paddingBottom: 4,
                borderRadius: 999,
                backgroundColor:
                  !activeTurnId() ? navSelectedFill(colorScheme()) : "transparent",
              }}
            >
              <Text
                style={{
                  fontSize: tokens.typography.meta,
                  fontWeight: !activeTurnId() ? "500" : "400",
                  color: !activeTurnId()
                    ? surfacePalette(colorScheme()).text
                    : surfacePalette(colorScheme()).muted,
                }}
              >
                {tr("Unstaged")}
              </Text>
            </BaseButton>
            {() =>
              props.turns.map((id, i) => {
                const activeTurn = data()?.turnId === id || activeTurnId() === id;
                const turnLabel = tr("Turn {0}", props.turns.length - i);
                return (
                  <BaseButton
                    testID={`review.scope.turn.${id}`}
                    accessibilityLabel={turnLabel}
                    accessibilityState={{ selected: activeTurn }}
                    onPress={() => void load(id)}
                    style={{
                      paddingLeft: 8,
                      paddingRight: 8,
                      paddingTop: 4,
                      paddingBottom: 4,
                      borderRadius: 999,
                      backgroundColor: activeTurn ? navSelectedFill(colorScheme()) : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: tokens.typography.meta,
                        fontWeight: activeTurn ? "500" : "400",
                        color: activeTurn
                          ? surfacePalette(colorScheme()).text
                          : surfacePalette(colorScheme()).muted,
                      }}
                    >
                      {turnLabel}
                    </Text>
                  </BaseButton>
                );
              })
            }
          </View>
        </Scroll>
        {() => {
          const files = data()?.files ?? [];
          if (loading() || errorText() || files.length === 0) return null;
          const palette = surfacePalette(colorScheme());
          return (
            <View
              testID="review.stats"
              style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                {files.length === 1 ? tr("1 file") : tr("{0} files", files.length)}
              </Text>
              <Text
                style={{
                  fontSize: tokens.typography.micro,
                  fontWeight: "500",
                  color: palette.successText,
                }}
              >
                {`+${totalAdditions()}`}
              </Text>
              <Text
                style={{
                  fontSize: tokens.typography.micro,
                  fontWeight: "500",
                  color: palette.warningText,
                }}
              >
                {`−${totalDeletions()}`}
              </Text>
            </View>
          );
        }}
      </View>

      {/* 主体：区分加载、错误不可读、空变更与文件列表+差异视口 */}
      {() => {
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const review = data();

        if (errorText()) {
          return (
            <View
              testID="review.unavailable"
              style={{
                flex: 1,
                alignItems: "center",
                justifyContent: "center",
                padding: tokens.spacing.xl,
              }}
            >
              <View style={{ width: "100%", maxWidth: 300 }}>
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Icon icon={TriangleAlert} size={18} class={iconClassFor(scheme, "muted")} />
                    </EmptyMedia>
                    <EmptyTitle>{tr("Changes unavailable")}</EmptyTitle>
                    <EmptyDescription>{statusText(errorText())}</EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <View style={{ flexDirection: "row", justifyContent: "center" }}>
                      <Button
                        variant="outline"
                        size="xs"
                        onPress={() => void load(activeTurnId())}
                      >
                        {tr("Refresh")}
                      </Button>
                    </View>
                  </EmptyContent>
                </Empty>
              </View>
            </View>
          );
        }

        if (!loading() && review && review.files.length === 0) {
          return (
            <View
              testID="review.empty"
              style={{
                flex: 1,
                alignItems: "center",
                justifyContent: "center",
                padding: tokens.spacing.xl,
              }}
            >
              <View style={{ width: "100%", maxWidth: 300 }}>
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Icon
                        icon={GitCompareArrows}
                        size={18}
                        class={iconClassFor(scheme, "muted")}
                      />
                    </EmptyMedia>
                    <EmptyTitle>{tr("No changes")}</EmptyTitle>
                    <EmptyDescription>
                      {statusText(review.notice || "") || tr("Modified files in this workspace will appear here.")}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </View>
            </View>
          );
        }

        return (
          <View style={{ flex: 1 }}>
            {review?.files.length ? (
              <Scroll
                style={{
                  maxHeight: 168,
                  borderBottomWidth: 1,
                  borderColor: palette.border,
                }}
              >
                <View style={{ padding: 6, gap: 2 }}>
                  {review.files.map((f) => {
                    const isSelected = selected() === f.path;
                    const rowLabel =
                      f.path + (f.binary ? tr(" · Binary") : " +" + f.additions + " −" + f.deletions);
                    return (
                      <BaseButton
                        testID={`review.file.${encodeURIComponent(f.path)}`}
                        role="button"
                        accessibilityLabel={rowLabel}
                        accessibilityState={{ selected: isSelected }}
                        onPress={() => void show(f)}
                        style={{
                          maxWidth: 252,
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 6,
                          paddingLeft: 8,
                          paddingRight: 8,
                          paddingTop: 6,
                          paddingBottom: 6,
                          borderRadius: 8,
                          backgroundColor: isSelected ? navSelectedFill(scheme) : "transparent",
                        }}
                      >
                        <Icon icon={FileText} size={13} class={iconClassFor(scheme, "muted")} />
                        <Text
                          style={{
                            flex: 1,
                            fontSize: tokens.typography.meta,
                            fontWeight: isSelected ? "500" : "400",
                            color: palette.text,
                            numberOfLines: 1,
                            textOverflow: "ellipsis",
                          }}
                        >
                          {rowLabel}
                        </Text>
                      </BaseButton>
                    );
                  })}
                </View>
              </Scroll>
            ) : null}

            {selected() || review?.truncated || status() ? (
              <View
                style={{
                  paddingLeft: 12,
                  paddingRight: 12,
                  paddingTop: 6,
                  paddingBottom: 6,
                  borderBottomWidth: patch() ? 1 : 0,
                  borderColor: palette.border,
                  backgroundColor: palette.surface,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <Text
                  accessibilityLiveRegion="polite"
                  style={{
                    flex: 1,
                    fontSize: tokens.typography.micro,
                    color: palette.muted,
                    numberOfLines: 1,
                    textOverflow: "ellipsis",
                  }}
                >
                  {(review?.truncated ? tr("Truncated · ") : "") + (status() ? statusText(status()) : selected())}
                </Text>
                {review?.turnId && patch() ? (
                  <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                    {tr("Read only")}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {patch() ? (
              <DiffView
                testID="review.patch"
                accessibilityLabel={tr("Read only · {0}", selected())}
                style={{ flex: 1 }}
                fontSize={tokens.typography.meta}
                layout="unified"
                patch={patch()}
              />
            ) : !loading() && review && review.files.length > 0 && !selected() ? (
              <View
                style={{
                  flex: 1,
                  alignItems: "center",
                  justifyContent: "center",
                  padding: tokens.spacing.lg,
                }}
              >
                <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                  {tr("Select a file to inspect its diff.")}
                </Text>
              </View>
            ) : null}
          </View>
        );
      }}
    </View>
  );
}
