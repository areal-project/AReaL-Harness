import { statusText, tr } from "../../shared/i18n";
import { Scroll, Storage, Text, View, cleanup, colorScheme, effect, signal, untracked } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "nsh-icon";
import {
  Check,
  ChevronDown,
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

import { TITLE_BAR_HEIGHT, iconClassFor, navSelectedFill } from "../../ui-kit/design";
import { FloatingPopover } from "../../ui-kit/SurfacePrimitives";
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
  summarizeReviewFiles,
  writeGit,
  type TreeScope,
  type Scope,
  type Review,
  type ReviewFileStats,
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
export { filePatch, readReview, summarizeReviewFiles, type ReviewFileStats } from "./workspace";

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

export type ReviewTurnSummary = {
  id: string;
  number?: number;
  prompt?: string;
  fileCount?: number;
  additions?: number;
  deletions?: number;
  hasChanges?: boolean;
};

type TurnProbeStats = ReviewFileStats;

type TurnProbeState =
  | { kind: "ready"; stats: TurnProbeStats }
  | { kind: "error"; message: string };

const TURN_PROBE_BATCH = 20;
const TURN_PROBE_AUTO_LIMIT = 100;

function normalizeTurnEntry(entry: string | ReviewTurnSummary, fallbackNumber: number): ReviewTurnSummary {
  if (typeof entry === "string") {
    return { id: entry, number: fallbackNumber };
  }
  return {
    ...entry,
    number: entry.number ?? fallbackNumber,
  };
}

export function ReviewPane(
  props: Scope & {
    turns: readonly (string | ReviewTurnSummary)[];
    close: () => void;
    targetReview?: StreamReviewTarget | null | (() => StreamReviewTarget | null);
    onSendComments?: (batch: ReviewBatch) => boolean;
    /** 当前会话是否已完成 Host 订阅；未就绪前不派发 workspace review，避免切换/分叉瞬间误报 Changes unavailable。 */
    threadReady?: () => boolean;
    /** 当工作区 diff（非单 Turn 回顾）刷新完成时，将真实文件统计同步回宿主（如 Overview）。 */
    onWorkspaceSummary?: (stats: ReviewFileStats) => void;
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
  const scopeMenuOpen = signal(false);
  const turnProbes = signal<Record<string, TurnProbeState>>({});
  const probingIds = signal<Record<string, true>>({});
  let autoProbedThisOpen = 0;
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

  async function load(
    turnId?: string,
    confirmation = "",
    preferredPath?: string,
    autoFallbackToTurn = false,
  ) {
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
      if (id !== epoch || disposed) return;
      if (
        !turnId &&
        autoFallbackToTurn &&
        tree() === "unstaged" &&
        review.files.length === 0 &&
        props.turns.length > 0
      ) {
        props.onWorkspaceSummary?.(summarizeReviewFiles(review.files));
        const normalized = props.turns
          .map((entry, i) => normalizeTurnEntry(entry, props.turns.length - i))
          .filter((t) => t.hasChanges !== false);
        const knownNonEmpty = normalized.find(
          (t) => typeof t.fileCount === "number" && t.fileCount > 0,
        );
        const candidates = knownNonEmpty
          ? [knownNonEmpty]
          : normalized.filter((t) => typeof t.fileCount !== "number").slice(0, 5);
        for (const candidate of candidates) {
          if (id !== epoch || disposed) return;
          try {
            const turnReview = await readReview(props, { turnId: candidate.id }, tree());
            if (id !== epoch || disposed) return;
            const turnStats = summarizeReviewFiles(turnReview.files);
            turnProbes.set({ ...turnProbes(), [candidate.id]: { kind: "ready", stats: turnStats } });
            if (turnReview.files.length > 0) {
              activeTurnId.set(candidate.id);
              data.set(turnReview);
              draft.set(readReviewComments(key()));
              loading.set(false);
              const first = preferredPath
                ? matchReviewFile(
                    turnReview.files,
                    preferredPath,
                    turnReview.root ?? props.project.workspace,
                  )
                : turnReview.files[0];
              if (preferredPath && !first) {
                status.set(tr("File unavailable in this review"));
                return;
              }
              if (first) {
                selected.set(first.path);
                patch.set(first.binary ? "" : filePatch(turnReview, turnReview, first.path));
              }
              status.set(
                first?.binary
                  ? "Binary file · no text diff"
                  : turnReview.truncated
                    ? "Truncated diff"
                    : turnReview.notice || (first ? "" : "No changes"),
              );
              return;
            }
          } catch (cause) {
            if (id !== epoch || disposed) return;
            const message = cause instanceof Error ? cause.message : String(cause);
            turnProbes.set({ ...turnProbes(), [candidate.id]: { kind: "error", message } });
          }
        }
        if (id !== epoch || disposed) return;
      }
      data.set(review);
      const stats = summarizeReviewFiles(review.files);
      if (turnId) {
        turnProbes.set({ ...turnProbes(), [turnId]: { kind: "ready", stats } });
      } else {
        props.onWorkspaceSummary?.(stats);
      }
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
        void load(undefined, "", undefined, true);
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

  function probeTurnsForDropdown() {
    if (!props.host.request || disposed) return;
    const normalized = props.turns.map((entry, i) =>
      normalizeTurnEntry(entry, props.turns.length - i),
    );
    const cached = turnProbes();
    const inFlight = probingIds();
    const candidates = normalized
      .filter(
        (t) =>
          t.hasChanges !== false &&
          typeof t.fileCount !== "number" &&
          !Object.hasOwn(cached, t.id) &&
          !Object.hasOwn(inFlight, t.id),
      )
      .slice(0, TURN_PROBE_BATCH);
    if (candidates.length === 0) return;

    autoProbedThisOpen += candidates.length;
    const nextInFlight = { ...inFlight };
    for (const candidate of candidates) nextInFlight[candidate.id] = true;
    probingIds.set(nextInFlight);

    let remainingInBatch = candidates.length;
    const finishOne = (turnId: string) => {
      if (disposed) return;
      const currentInFlight = { ...probingIds() };
      delete currentInFlight[turnId];
      probingIds.set(currentInFlight);
      remainingInBatch -= 1;
      if (
        remainingInBatch === 0 &&
        scopeMenuOpen() &&
        autoProbedThisOpen < TURN_PROBE_AUTO_LIMIT
      ) {
        probeTurnsForDropdown();
      }
    };

    for (const candidate of candidates) {
      void readReview(props, { turnId: candidate.id }, tree())
        .then((review) => {
          if (disposed) return;
          const stats = summarizeReviewFiles(review.files);
          turnProbes.set({ ...turnProbes(), [candidate.id]: { kind: "ready", stats } });
        })
        .catch((cause) => {
          if (disposed) return;
          const message = cause instanceof Error ? cause.message : String(cause);
          turnProbes.set({ ...turnProbes(), [candidate.id]: { kind: "error", message } });
        })
        .finally(() => {
          finishOne(candidate.id);
        });
    }
  }

  function retryFailedTurnProbes() {
    const current = turnProbes();
    const next: Record<string, TurnProbeState> = {};
    let hadError = false;
    for (const [id, state] of Object.entries(current)) {
      if (state.kind === "error") {
        hadError = true;
      } else {
        next[id] = state;
      }
    }
    if (!hadError) return;
    turnProbes.set(next);
    autoProbedThisOpen = 0;
    probeTurnsForDropdown();
  }

  function probeMoreTurns() {
    autoProbedThisOpen = 0;
    probeTurnsForDropdown();
  }

  function handleScopeMenuOpenChange(event: { open: boolean }) {
    scopeMenuOpen.set(event.open);
    if (event.open) {
      autoProbedThisOpen = 0;
      probeTurnsForDropdown();
    }
  }

  function workingTreeCount(scopeValue: TreeScope): number | undefined {
    const state = git();
    if (state) {
      if (scopeValue === "unstaged") return state.unstaged.length;
      if (scopeValue === "staged") return state.staged.length;
      return new Set([...state.unstaged, ...state.staged]).size;
    }
    if (!activeTurnId() && tree() === scopeValue && !loading() && !errorText()) {
      return data()?.files.length;
    }
    return undefined;
  }

  function scopeLabel(scopeValue: TreeScope): string {
    return scopeValue === "unstaged"
      ? tr("Unstaged")
      : scopeValue === "staged"
        ? tr("Staged")
        : tr("Uncommitted");
  }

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

      {/* 单行统一范围选择器工具条（Option 3A：对齐 Electron GitPane） */}
      <View
        testID="review.toolbar"
        class="flex-row items-center justify-between gap-2 px-2.5 py-1.5 border-b border-border"
      >
        {() => {
          const scheme = colorScheme();
          const palette = surfacePalette(scheme);
          const currentTurnId = activeTurnId();
          const currentTree = tree();
          const probes = turnProbes();
          const normalizedTurns = props.turns.map((entry, i) =>
            normalizeTurnEntry(entry, props.turns.length - i),
          );
          const activeTurnEntry = currentTurnId
            ? normalizedTurns.find((t) => t.id === currentTurnId)
            : undefined;
          const activeProbe = currentTurnId ? probes[currentTurnId] : undefined;
          const activeTurnStats = currentTurnId
            ? data()?.turnId === currentTurnId
              ? summarizeReviewFiles(data()?.files ?? [])
              : typeof activeTurnEntry?.fileCount === "number"
                ? {
                    fileCount: activeTurnEntry.fileCount,
                    additions: activeTurnEntry.additions ?? 0,
                    deletions: activeTurnEntry.deletions ?? 0,
                  }
                : activeProbe?.kind === "ready"
                  ? activeProbe.stats
                  : undefined
            : undefined;

          const activeWorkingCount = workingTreeCount(currentTree);
          const triggerText = currentTurnId
            ? activeTurnEntry?.number !== undefined
              ? activeTurnStats && activeTurnStats.fileCount > 0
                ? tr(
                    "Turn {0} · {1}",
                    activeTurnEntry.number,
                    activeTurnStats.fileCount === 1
                      ? tr("1 file")
                      : tr("{0} files", activeTurnStats.fileCount),
                  )
                : tr("Turn {0}", activeTurnEntry.number)
              : currentTurnId
            : typeof activeWorkingCount === "number" && activeWorkingCount > 0
              ? `${scopeLabel(currentTree)} (${activeWorkingCount})`
              : scopeLabel(currentTree);

          const visibleTurns = normalizedTurns.filter((t) => {
            if (t.hasChanges === false) return false;
            if (typeof t.fileCount === "number") return t.fileCount > 0;
            const probed = probes[t.id];
            return probed?.kind === "ready" && probed.stats.fileCount > 0;
          });
          const failedTurns = normalizedTurns.filter(
            (t) =>
              t.hasChanges !== false &&
              typeof t.fileCount !== "number" &&
              probes[t.id]?.kind === "error",
          );
          const unprobedTurns = normalizedTurns.filter(
            (t) =>
              t.hasChanges !== false &&
              typeof t.fileCount !== "number" &&
              !Object.hasOwn(probes, t.id),
          );
          const isProbing = Object.keys(probingIds()).length > 0;
          const canProbeMore = Boolean(props.host.request) && !isProbing && unprobedTurns.length > 0;

          const files = data()?.files ?? [];
          const showStats = !loading() && !errorText() && files.length > 0;

          return (
            <>
              <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                <FloatingPopover
                  open={scopeMenuOpen()}
                  onOpenChange={handleScopeMenuOpenChange}
                  placement="bottom"
                  align="start"
                  class="w-72 p-1.5"
                  trigger={
                    <Button
                      variant="outline"
                      size="xs"
                      testID="review.scope.trigger"
                      disabled={busy()}
                      accessibilityLabel={tr("Change scope")}
                    >
                      <Text class="text-xs font-medium text-foreground truncate">
                        {triggerText}
                      </Text>
                      <Icon
                        icon={ChevronDown}
                        size={12}
                        class={iconClassFor(scheme, "muted")}
                      />
                    </Button>
                  }
                >
                  <Scroll testID="review.scope.menu" class="max-h-72">
                    <View class="gap-0.5">
                      <Text class="px-2 pt-1 pb-0.5 text-[11px] font-semibold text-muted-foreground">
                        {tr("Working Tree")}
                      </Text>
                      {(["unstaged", "staged", "uncommitted"] as const).map((value) => {
                        const isSelected = !currentTurnId && currentTree === value;
                        const count = workingTreeCount(value);
                        const label = scopeLabel(value);
                        return (
                          <BaseButton
                            testID={"review.scope." + value}
                            disabled={busy()}
                            accessibilityLabel={
                              value === "unstaged" ? tr("Unstaged changes") : label
                            }
                            accessibilityState={{ selected: isSelected }}
                            class={
                              isSelected
                                ? "w-full flex-row items-center justify-between gap-2 rounded-md px-2 py-1.5 bg-accent"
                                : "w-full flex-row items-center justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-muted/60"
                            }
                            onPress={() => {
                              scopeMenuOpen.set(false);
                              tree.set(value);
                              void load();
                            }}
                          >
                            <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                              <View class="w-3.5 items-center justify-center">
                                {isSelected ? (
                                  <Icon
                                    icon={Check}
                                    size={12}
                                    class={iconClassFor(scheme, "default")}
                                  />
                                ) : null}
                              </View>
                              <Text class="text-xs font-medium text-foreground truncate">
                                {label}
                              </Text>
                            </View>
                            {typeof count === "number" ? (
                              <Text class="text-[11px] text-muted-foreground">
                                {count === 1 ? tr("1 file") : tr("{0} files", count)}
                              </Text>
                            ) : null}
                          </BaseButton>
                        );
                      })}

                      <View class="my-1 border-b border-border" />

                      <Text class="px-2 pt-1 pb-0.5 text-[11px] font-semibold text-muted-foreground">
                        {tr("Turns with changes")}
                      </Text>
                      {visibleTurns.length === 0 ? (
                        isProbing ? (
                          <Text
                            testID="review.scope.probing"
                            class="px-2 py-1.5 text-xs text-muted-foreground"
                          >
                            {tr("Checking turns…")}
                          </Text>
                        ) : failedTurns.length === 0 && !canProbeMore ? (
                          <Text
                            testID="review.scope.noTurns"
                            class="px-2 py-1.5 text-xs text-muted-foreground"
                          >
                            {tr("No turns with recorded changes")}
                          </Text>
                        ) : null
                      ) : (
                        visibleTurns.map((turn) => {
                          const isSelected =
                            data()?.turnId === turn.id || currentTurnId === turn.id;
                          const turnLabel = tr("Turn {0}", turn.number ?? 1);
                          const probed = probes[turn.id];
                          const stats =
                            typeof turn.fileCount === "number"
                              ? {
                                  fileCount: turn.fileCount,
                                  additions: turn.additions ?? 0,
                                  deletions: turn.deletions ?? 0,
                                }
                              : probed?.kind === "ready"
                                ? probed.stats
                                : undefined;
                          return (
                            <BaseButton
                              testID={`review.scope.turn.${turn.id}`}
                              disabled={busy()}
                              accessibilityLabel={turnLabel}
                              accessibilityState={{ selected: isSelected }}
                              class={
                                isSelected
                                  ? "w-full rounded-md px-2 py-1.5 bg-accent gap-0.5"
                                  : "w-full rounded-md px-2 py-1.5 hover:bg-muted/60 gap-0.5"
                              }
                              onPress={() => {
                                scopeMenuOpen.set(false);
                                void load(turn.id);
                              }}
                            >
                              <View class="w-full flex-row items-center justify-between gap-2">
                                <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                                  <View class="w-3.5 items-center justify-center">
                                    {isSelected ? (
                                      <Icon
                                        icon={Check}
                                        size={12}
                                        class={iconClassFor(scheme, "default")}
                                      />
                                    ) : null}
                                  </View>
                                  <Text class="text-xs font-medium text-foreground truncate">
                                    {turnLabel}
                                  </Text>
                                </View>
                                {stats ? (
                                  <View class="flex-row items-center gap-1 shrink-0">
                                    <Text class="text-[11px] text-muted-foreground">
                                      {stats.fileCount === 1
                                        ? tr("1 file")
                                        : tr("{0} files", stats.fileCount)}
                                    </Text>
                                    {stats.additions > 0 || stats.deletions > 0 ? (
                                      <>
                                        <Text
                                          style={{
                                            fontSize: tokens.typography.micro,
                                            fontWeight: "500",
                                            color: palette.successText,
                                          }}
                                        >
                                          {`+${stats.additions}`}
                                        </Text>
                                        <Text
                                          style={{
                                            fontSize: tokens.typography.micro,
                                            fontWeight: "500",
                                            color: palette.warningText,
                                          }}
                                        >
                                          {`−${stats.deletions}`}
                                        </Text>
                                      </>
                                    ) : null}
                                  </View>
                                ) : null}
                              </View>
                              {turn.prompt ? (
                                <Text class="pl-5 text-[11px] text-muted-foreground truncate">
                                  {turn.prompt}
                                </Text>
                              ) : null}
                            </BaseButton>
                          );
                        })
                      )}
                      {isProbing && visibleTurns.length > 0 ? (
                        <Text
                          testID="review.scope.probing"
                          class="px-2 py-1 text-[11px] text-muted-foreground"
                        >
                          {tr("Checking older turns…")}
                        </Text>
                      ) : null}
                      {failedTurns.length > 0 ? (
                        <View
                          testID="review.scope.probeError"
                          class="mt-1 flex-row items-center justify-between gap-2 rounded-md bg-muted/60 px-2 py-1.5"
                        >
                          <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                            <Icon
                              icon={TriangleAlert}
                              size={12}
                              class={iconClassFor(scheme, "muted")}
                            />
                            <Text class="text-[11px] text-muted-foreground truncate">
                              {failedTurns.length === 1
                                ? tr("Could not check 1 turn.")
                                : tr("Could not check {0} turns.", failedTurns.length)}
                            </Text>
                          </View>
                          <Button
                            variant="ghost"
                            size="xs"
                            testID="review.scope.retryProbes"
                            disabled={isProbing}
                            onPress={retryFailedTurnProbes}
                          >
                            {tr("Retry")}
                          </Button>
                        </View>
                      ) : null}
                      {canProbeMore ? (
                        <Button
                          variant="ghost"
                          size="xs"
                          testID="review.scope.probeMore"
                          class="w-full justify-start"
                          onPress={probeMoreTurns}
                        >
                          {tr("Check older turns ({0})", unprobedTurns.length)}
                        </Button>
                      ) : null}
                    </View>
                  </Scroll>
                </FloatingPopover>

                {currentTurnId ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    testID="review.scope.backToUnstaged"
                    disabled={busy()}
                    onPress={() => {
                      tree.set("unstaged");
                      void load();
                    }}
                  >
                    {tr("Back to Unstaged")}
                  </Button>
                ) : null}
              </View>

              {showStats ? (
                <View
                  testID="review.stats"
                  class="flex-row justify-end items-center gap-1.5 shrink-0"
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
              ) : null}
            </>
          );
        }}
      </View>

      {() => {
        const state = git();
        if (!state || activeTurnId()) return null;
        const hasWorkingTreeChanges =
          state.unstaged.length > 0 ||
          state.staged.length > 0 ||
          (data()?.files.length ?? 0) > 0;
        if (!hasWorkingTreeChanges) return null;
        return (
          <GitActions
            state={state}
            busy={busy()}
            message={message()}
            setMessage={(v) => message.set(v)}
            run={(action) => void run(action)}
          />
        );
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
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <Text
                  accessibilityLiveRegion="polite"
                  class="flex-1 min-w-0 text-[11px] text-muted-foreground"
                >
                  {(review?.truncated ? tr("Truncated · ") : "") +
                    (status() ? statusText(status()) : selected())}
                </Text>
                {review?.turnId && patch() ? (
                  <Text class="shrink-0 text-[11px] text-muted-foreground">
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
