import { statusText, tr } from "../../shared/i18n";
import { Scroll, Storage, Text, View, cleanup, colorScheme, effect, signal, untracked } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "nsh-icon";
import {
  FileText,
  GitCompareArrows,
  RefreshCw,
  TriangleAlert,
  X,
  Rows3,
  Columns3,
} from "nsh-icon-lucide";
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

import { EDGE_FADE, TITLE_BAR_HEIGHT, iconClassFor, navSelectedFill } from "../../ui-kit/design";
import {
  elevationLadder,
  hairlineTokens,
  surfacePalette,
  tokens,
} from "../../ui-kit/desktopTokens";
import {
  filePatch,
  readReview,
  readGitState,
  writeGit,
  type TreeScope,
  type Scope,
  type Review,
  type GitWrite,
  type GitState,
  type FileChange,
} from "./workspace";
import { GitActions } from "./GitActions";
import { CommentedPatch, createEditor } from "./CommentedPatch";
import {
  observeReviewComments,
  readReviewComments,
  reviewCommentKey,
  attachedReviewComments,
  type ReviewCommentDraft,
  type ReviewBatch,
} from "./reviewComments";
import { normalizeWorkspacePath, type StreamReviewTarget } from "../files/fileRouting";
export { filePatch, readReview } from "./workspace";

export function matchReviewFile<T extends { path: string }>(files: T[], path: string, root?: string) {
  const target = normalizeWorkspacePath(path, root);
  if (!target.ok) return undefined;
  const suffix: T[] = [];
  for (const file of files) {
    const candidate = normalizeWorkspacePath(file.path, root);
    if (!candidate.ok) continue;
    if (candidate.path === target.path) return file;
    if (candidate.path.endsWith("/" + target.path)) suffix.push(file);
  }
  return suffix.length === 1 ? suffix[0] : undefined;
}

export function ReviewPane(
  props: Scope & {
    turns: string[];
    close: () => void;
    targetReview?: StreamReviewTarget | null | (() => StreamReviewTarget | null);
    onSendComments?: (batch: ReviewBatch) => boolean;
    /** 当前会话是否已完成 Host 订阅；未就绪前不派发 workspace review，避免切换/分叉瞬间误报 Changes unavailable。 */
    threadReady?: () => boolean;
  },
) {
  const tree = signal<TreeScope>("unstaged");
  const width = signal(0);
  const preferred = signal<"split" | "unified">("unified");
  const effective = () => (width() >= 680 ? preferred() : "unified");
  const layoutKey = "areal:nsh:diff-layout";
  const warning = signal("");
  let chosen = false;
  void Storage.getItem(layoutKey).then(
    (v) => {
      if (!chosen && (v === "unified" || v === "split")) preferred.set(v);
    },
    () => warning.set(tr("Could not load diff layout")),
  );
  function layout(value: "split" | "unified") {
    chosen = true;
    preferred.set(value);
    void Storage.setItem(layoutKey, value).catch(() =>
      warning.set(tr("Could not save diff layout")),
    );
  }
  const git = signal<GitState | null>(null);
  const busy = signal(false);
  const receipt = signal("");
  const message = signal("");
  const draft = signal<ReviewCommentDraft>({ comments: [] });
  const key = () => reviewCommentKey(props.project.projectId, props.target.threadId, data()?.token);
  // 编辑器属于文件和审查版本，布局切换会销毁原生注释节点。
  const editors = new Map<string, ReturnType<typeof createEditor>>();
  function editor() {
    const id = JSON.stringify([key(), selected()]);
    let current = editors.get(id);
    if (!current) {
      current = createEditor();
      editors.set(id, current);
    }
    return current;
  }
  function send() {
    const comments = attachedReviewComments(draft());
    if (!comments.length || draft().submission) return;
    if (!props.onSendComments?.({ key: key(), comments })) warning.set(tr("Composer unavailable"));
    else warning.set("");
  }
  let disposed = false;
  async function run(action: GitWrite) {
    const state = git(),
      review = data();
    if (!state || !review || busy()) return;
    const current = () => !disposed && review === data() && state === git();
    busy.set(true);
    warning.set("");
    receipt.set("");
    try {
      const applied = await writeGit(props, state, review, tree(), action, current);
      if (!current()) return;
      if (action.operation === "gitCommit") message.set("");
      const confirmation =
        action.operation === "gitPush"
          ? tr("Pushed {0} to {1}/{2}", state.head.slice(0, 8), action.remote, action.targetBranch)
          : action.operation === "gitCommit"
            ? tr("Committed {0}", applied.head?.slice(0, 8))
            : action.operation === "gitStage"
              ? tr("Staged all changes")
              : tr("Unstaged all changes");
      await load(undefined, confirmation);
    } catch (cause) {
      if (!current()) return;
      git.set(null);
      warning.set(
        tr(
          "{0} · Refresh and verify Git status before retrying.",
          cause instanceof Error ? cause.message : String(cause),
        ),
      );
    } finally {
      busy.set(false);
    }
  }
  const data = signal<Review | null>(null);
  const loading = signal(true);
  const errorText = signal("");
  const status = signal("");
  const patch = signal("");
  const selected = signal("");
  const activeTurnId = signal<string | undefined>(undefined);
  let epoch = 0;
  cleanup(
    observeReviewComments((id, value) => {
      if (id === key()) draft.set(value);
    }),
  );
  cleanup(() => {
    disposed = true;
    epoch++;
  });

  const readTargetReview = (): StreamReviewTarget | null | undefined =>
    typeof props.targetReview === "function" ? props.targetReview() : props.targetReview;
  const isThreadReady = () => (props.threadReady ? props.threadReady() : true);
  let lastTargetRequestId = -1;
  let startedLoad = false;

  async function load(turnId?: string, confirmation = "", preferredPath?: string) {
    receipt.set(confirmation);
    const id = ++epoch;
    git.set(null);
    draft.set({ comments: [] });
    warning.set("");
    activeTurnId.set(turnId);
    loading.set(true);
    errorText.set("");
    data.set(null);
    patch.set("");
    selected.set("");
    status.set("Loading changes…");
    try {
      const review = await readReview(props, turnId ? { turnId } : "detail", tree());
      if (id !== epoch) return;
      data.set(review);
      draft.set(readReviewComments(key()));
      if (!turnId && props.project.alias && review.git !== false && props.host.command) {
        void readGitState(props).then(
          (state) => {
            if (!disposed && data() === review) git.set(state);
          },
          (cause) => {
            if (!disposed && data() === review)
              warning.set(cause instanceof Error ? cause.message : String(cause));
          },
        );
      }
      loading.set(false);
      const first = preferredPath
        ? matchReviewFile(review.files, preferredPath, review.root ?? props.project.workspace)
        : review.files[0];
      if (preferredPath && !first) {
        status.set(tr("File unavailable in this review"));
        return;
      }
      if (first) {
        selected.set(first.path);
        patch.set(first.binary ? "" : filePatch(review, review, first.path));
      }
      status.set(
        first?.binary
          ? "Binary file · no text diff"
          : review.truncated
            ? "Truncated diff"
            : review.notice || (first ? "" : "No changes"),
      );
    } catch {
      if (id === epoch) {
        if (!isThreadReady()) {
          startedLoad = false;
          return;
        }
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
      const detail = summary.turnId ? summary : await readReview(props, "detail", tree());
      if (id !== epoch) return;
      const text = filePatch(summary, detail, file.path);
      patch.set(text);
      status.set(detail.truncated ? "Truncated diff" : text ? "" : "No text hunks");
    } catch {
      if (id === epoch) status.set("Stale or unavailable diff. Refresh changes.");
    }
  }

  effect(() => {
    if (!isThreadReady()) return;
    untracked(() => {
      if (startedLoad) return;
      startedLoad = true;
      const pending = readTargetReview();
      if (pending) {
        lastTargetRequestId = pending.requestId;
        void load(pending.turnId, "", pending.path);
      } else {
        void load();
      }
    });
  });

  effect(() => {
    const next = readTargetReview();
    if (!next || next.requestId === lastTargetRequestId) return;
    if (!untracked(isThreadReady)) return;
    startedLoad = true;
    lastTargetRequestId = next.requestId;
    untracked(() => {
      void load(next.turnId, "", next.path);
    });
  });

  const totalAdditions = () =>
    (data()?.files ?? []).reduce((sum, f) => sum + (f.binary ? 0 : f.additions), 0);
  const totalDeletions = () =>
    (data()?.files ?? []).reduce((sum, f) => sum + (f.binary ? 0 : f.deletions), 0);

  return (
    <View
      testID="review.pane"
      onLayout={(e) => width.set(e.bounds.size.width)}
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
        {(["unified", "split"] as const).map((value) => {
          const label = value === "split" ? tr("Split diff") : tr("Unified diff");
          return (
            <Button
              size="xs"
              variant={effective() === value ? "secondary" : "ghost"}
              iconOnly
              testID={"review.layout." + value}
              accessibilityLabel={label}
              accessibilityState={{ selected: effective() === value }}
              tooltip={
                <Tooltip>
                  {value === "split" && width() < 680
                    ? tr("Widen Changes to 680 pt for split view")
                    : label}
                </Tooltip>
              }
              disabled={value === "split" && width() < 680}
              onPress={() => layout(value)}
            >
              <Icon
                icon={value === "split" ? Columns3 : Rows3}
                size={14}
                class={iconClassFor(colorScheme(), "muted")}
              />
            </Button>
          );
        })}
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          testID="review.refresh"
          disabled={busy()}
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
          gap: 4,
        }}
      >
        <Scroll horizontal fadingEdgeLength={EDGE_FADE} class="h-7">
          <View class="flex-row items-center gap-1">
            {(["unstaged", "staged", "uncommitted"] as const).map((value) => {
              const label =
                value === "unstaged"
                  ? tr("Unstaged")
                  : value === "staged"
                    ? tr("Staged")
                    : tr("Uncommitted");
              return (
                <Button
                  size="xs"
                  testID={"review.scope." + value}
                  disabled={busy()}
                  variant={tree() === value && !activeTurnId() ? "secondary" : "ghost"}
                  accessibilityLabel={value === "unstaged" ? tr("Unstaged changes") : label}
                  accessibilityState={{ selected: tree() === value && !activeTurnId() }}
                  onPress={() => {
                    tree.set(value);
                    void load();
                  }}
                >
                  {label}
                </Button>
              );
            })}
          </View>
        </Scroll>
        <View class="flex-row items-center gap-1">
          <Scroll horizontal fadingEdgeLength={EDGE_FADE} style={{ flex: 1, height: props.turns.length ? 28 : 0 }}>
            <View class="flex-row items-center gap-1">
              {() =>
                props.turns.map((id, i) => {
                  const activeTurn = data()?.turnId === id || activeTurnId() === id;
                  const turnLabel = tr("Turn {0}", props.turns.length - i);
                  return (
                    <BaseButton
                      testID={`review.scope.turn.${id}`}
                      accessibilityLabel={turnLabel}
                      accessibilityState={{ selected: activeTurn }}
                      disabled={busy()}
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
                class="flex-row justify-end pr-1.5 items-center gap-1.5"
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
      </View>

      {() => {
        const state = git();
        return state ? (
          <GitActions
            state={state}
            busy={busy()}
            message={message()}
            setMessage={(v) => message.set(v)}
            run={(action) => void run(action)}
          />
        ) : null;
      }}
      {receipt() ? (
        <Text
          testID="review.git.receipt"
          style={{
            fontSize: tokens.typography.meta,
            color: surfacePalette(colorScheme()).successText,
            padding: 6,
          }}
        >
          {receipt()}
        </Text>
      ) : null}
      {warning() ? (
        <Text
          testID="review.warning"
          style={{
            fontSize: tokens.typography.meta,
            color: surfacePalette(colorScheme()).warningText,
            padding: 6,
          }}
        >
          {warning()}
        </Text>
      ) : null}
      {draft().comments.length ? (
        <View style={{ padding: 6, flexDirection: "row", gap: 4, alignItems: "center" }}>
          <Button
            size="xs"
            testID="review.comment.send"
            disabled={!!draft().submission}
            onPress={send}
          >
            {tr("Send comments")} ({draft().comments.length})
          </Button>
          {draft().submission ? (
            <Text
              style={{
                flex: 1,
                color: surfacePalette(colorScheme()).muted,
                fontSize: tokens.typography.micro,
              }}
            >
              {tr("Check the pending submission in the composer.")}
            </Text>
          ) : null}
        </View>
      ) : null}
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
                      <Button variant="outline" size="xs" onPress={() => void load(activeTurnId())}>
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
                      {statusText(review.notice || "") ||
                        tr("Modified files in this workspace will appear here.")}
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
                <View role="listbox" accessibilityLabel={tr("Changes")} style={{ padding: 6, gap: 2 }}>
                  {review.files.map((f) => {
                    const isSelected = selected() === f.path;
                    const rowLabel =
                      f.path +
                      (f.binary ? tr(" · Binary") : " +" + f.additions + " −" + f.deletions);
                    return (
                      <BaseButton
                        testID={`review.file.${encodeURIComponent(f.path)}`}
                        role="option"
                        accessibilityLabel={rowLabel}
                        accessibilityState={{ selected: isSelected }}
                        onPress={() => void show(f)}
                        style={{
                          width: "100%",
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

            {review?.turnId || review?.truncated || status() ? (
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
                  {(review?.truncated ? tr("Truncated · ") : "") +
                    (status() ? statusText(status()) : selected())}
                </Text>
                {review?.turnId && patch() ? (
                  <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                    {tr("Read only")}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {patch() && review ? (
              <CommentedPatch
                patch={patch()}
                path={selected()}
                layout={effective()}
                draftKey={key()}
                editor={editor()}
                version={{
                  root: review.root ?? props.project.workspace ?? "",
                  scope: review.turnId ? "turn" : tree(),
                  ref: review.turnId ?? "",
                  token: review.token,
                  head: review.head ?? "",
                  base: review.base ?? "",
                }}
                comments={draft().comments}
                report={(v) => warning.set(v)}
                send={send}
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
