import "./TurnFileSummary.layout.css";
import { recordItems } from "./data-shapes.js";
import { TitleTooltip } from "@areal/ui";
import { errorText } from "./errors/errorCopy.js";
import { FileChanges } from "./interfaceIcons.js";
import { memo, useEffect, useId, useMemo, useState } from "react";
import { Button } from "./components/ui/button.js";
import type { Data } from "./services.js";
import { useI18n } from "./i18n/IntlProvider.js";
import {
  isStaleTurnResourceError,
  turnResourceCache,
  type TurnResourceKey,
} from "./messages/turnResourceCache.js";
import { turnUiStateStore, usePersistedTurnState } from "./messages/turnUiStateStore.js";
import { objectAuthorityId, useTurnTranscriptScope } from "./messages/turnTranscriptContext.js";

type TurnReviewPayload = {
  totals: Map<string, { additions: number; deletions: number }>;
  unavailable: Map<string, string>;
};

type ReviewState =
  | { kind: "loading"; identity: string }
  | {
      kind: "ready";
      identity: string;
      totals: Map<string, { additions: number; deletions: number }>;
      unavailable: Map<string, string>;
    }
  | { kind: "unavailable"; identity: string; error: string };

/** Successful filesystem receipts identify navigable workspace files. A read
 * receipt can open the current file; it does not identify a write or a Diff.
 * Tool arguments alone and Shell output cannot prove a file result.
 */
function recordVerifiedWorkspaceReceipt(
  result: Data | undefined,
  files: Map<string, { path: string; size: number }>,
) {
  if (
    !result ||
    typeof result !== "object" ||
    typeof result.path !== "string" ||
    !result.path.startsWith("workspace://repo/") ||
    !/^[a-f0-9]{64}$/.test(result.sha256) ||
    !Number.isSafeInteger(result.size) ||
    result.size < 0
  )
    return;
  const path = result.path.slice("workspace://repo/".length);
  if (!path || path.split("/").some((component: string) => component === ".." || component === "."))
    return;
  files.set(path, { path, size: result.size });
}

export function verifiedFileReceipts(items: Data[]): Map<string, { path: string; size: number }> {
  const files = new Map<string, { path: string; size: number }>();
  for (const item of items) {
    if (item.type !== "dynamicToolCall") continue;
    if (item.tool === "edit_files") {
      if (item.status === "inProgress") continue;
      for (const part of recordItems(item.contentItems)) {
        if (!["inputText", "text"].includes(part.type)) continue;
        try {
          const parsed = JSON.parse(part.text);
          for (const entry of recordItems(parsed?.files)) {
            if (entry.status === "APPLIED") {
              recordVerifiedWorkspaceReceipt(entry.receipt?.data, files);
            }
          }
        } catch {
          /* Unsupported tool results remain in the original activity. */
        }
      }
      continue;
    }
    if (
      !["fs_read", "fs_create", "fs_write", "fs_apply_patch", "fs_apply_patches"].includes(
        item.tool,
      ) ||
      item.status !== "completed" ||
      item.success !== true
    )
      continue;
    for (const part of recordItems(item.contentItems)) {
      if (!["inputText", "text"].includes(part.type)) continue;
      try {
        recordVerifiedWorkspaceReceipt(JSON.parse(part.text), files);
      } catch {
        /* Unsupported tool results remain in the original activity. */
      }
    }
  }
  return files;
}

/** Completed resources contain only writes; historical totals still come from
 * the read-only Core turn comparison, never from reads or workspace Git totals.
 */
export function verifiedWrittenFiles(items: Data[]): Map<string, { path: string; size: number }> {
  return verifiedFileReceipts(
    items.filter((item) =>
      ["fs_create", "fs_write", "fs_apply_patch", "fs_apply_patches", "edit_files"].includes(
        item.tool,
      ),
    ),
  );
}

const EMPTY_FILES = new Map<string, { path: string; size: number }>();

export const TurnFileSummary = memo(
  function TurnFileSummary({
    nativeActions = true,
    turn,
    readTurnReview,
    onFile,
    onReview,
  }: {
    nativeActions?: boolean;
    turn: Data;
    readTurnReview: (turnId: string) => Promise<Data>;
    onFile: (path: string) => void;
    onReview: (turnId: string) => void;
  }) {
    const { t } = useI18n();
    const scope = useTurnTranscriptScope();
    const store = scope.uiStateStore ?? turnUiStateStore;
    const ownerKey = scope.ownerKey ?? "turn-file-summary";
    // 进行中轮次绝不渲染文件汇总，跳过对全轮写工具回执的 JSON.parse 与 JSON.stringify。
    const files =
      turn.status === "completed" ? verifiedWrittenFiles(turn.items ?? []) : EMPTY_FILES;
    const identity =
      turn.status === "completed" && files.size > 0
        ? JSON.stringify([turn.id, turn.status, [...files.values()]])
        : "";
    const [expanded, setExpanded] = usePersistedTurnState<boolean>(
      scope.viewId,
      ownerKey,
      `turn-file-summary:${turn.id}:expanded`,
      false,
      store,
    );
    const filesId = useId();
    const connectionId = scope.connectionId ?? objectAuthorityId(readTurnReview);
    const reviewCacheKey = useMemo<TurnResourceKey | undefined>(
      () =>
        nativeActions && identity
          ? {
              connectionId,
              sourceThreadId:
                typeof turn.historySource?.threadId === "string"
                  ? turn.historySource.threadId
                  : (scope.ownerKey ?? ""),
              resourceKind: "turn-review",
              generation: scope.generation ?? "",
              turnId: String(turn.id ?? ""),
              itemId: "",
              identitySig: identity,
            }
          : undefined,
      [
        nativeActions,
        identity,
        connectionId,
        turn.historySource?.threadId,
        scope.ownerKey,
        scope.generation,
        turn.id,
      ],
    );
    const readCachedReview = (): ReviewState | undefined => {
      if (!reviewCacheKey || !identity) return undefined;
      const cached = turnResourceCache.get<TurnReviewPayload>(reviewCacheKey);
      if (!cached) return undefined;
      if (cached.status === "ready") {
        return {
          kind: "ready",
          identity,
          totals: cached.value.totals,
          unavailable: cached.value.unavailable,
        };
      }
      return { kind: "unavailable", identity, error: cached.errorMessage };
    };
    const [review, setReview] = useState<ReviewState | undefined>(readCachedReview);
    useEffect(() => {
      if (!nativeActions || turn.status !== "completed" || !files.size || !reviewCacheKey) return;
      const cached = readCachedReview();
      if (cached) {
        setReview(cached);
        return;
      }
      let active = true;
      setReview({ kind: "loading", identity });
      void turnResourceCache
        .fetch<TurnReviewPayload>(
          reviewCacheKey,
          async () => {
            const result = await readTurnReview(turn.id);
            if (result.turnId !== turn.id || !Array.isArray(result.files))
              throw Error("本轮文件比较结果不完整");
            const totals = new Map<string, { additions: number; deletions: number }>();
            for (const file of result.files) {
              if (
                typeof file.path !== "string" ||
                !Number.isSafeInteger(file.additions) ||
                file.additions < 0 ||
                !Number.isSafeInteger(file.deletions) ||
                file.deletions < 0
              )
                throw Error("本轮文件行数无法验证");
              totals.set(file.path, { additions: file.additions, deletions: file.deletions });
            }
            return {
              totals,
              unavailable: new Map(
                (result.unavailableFiles ?? []).map((file: { path: string; reason: string }) => [
                  file.path,
                  file.reason,
                ]),
              ),
            };
          },
          { formatError: (cause) => errorText(t, cause) },
        )
        .then((payload) => {
          if (active) {
            setReview({
              kind: "ready",
              identity,
              totals: payload.totals,
              unavailable: payload.unavailable,
            });
          }
        })
        .catch((cause) => {
          if (active && !isStaleTurnResourceError(cause)) {
            setReview({
              kind: "unavailable",
              identity,
              error: errorText(t, cause),
            });
          }
        });
      return () => {
        active = false;
      };
    }, [
      identity,
      nativeActions,
      readTurnReview,
      reviewCacheKey,
      t,
      turn.id,
      turn.status,
      files.size,
    ]);
    if (turn.status !== "completed" || !files.size) return null;
    const current: ReviewState =
      review?.identity === identity ? review : { kind: "loading", identity };
    const entries = [...files.values()];
    const counts = current.kind === "ready" ? current.totals : undefined;
    const unavailable = current.kind === "ready" ? current.unavailable : undefined;
    const partial = entries.some((file) => unavailable?.has(file.path));
    const totals =
      counts &&
      entries.some((file) => !unavailable?.has(file.path)) &&
      entries.reduce(
        (sum, file) => {
          const count = counts.get(file.path);
          return {
            additions: sum.additions + (count?.additions ?? 0),
            deletions: sum.deletions + (count?.deletions ?? 0),
          };
        },
        { additions: 0, deletions: 0 },
      );
    return (
      <div className="turn-file-summary" data-testid="turn-file-summary">
        <div className="turn-file-summary-header">
          <span className="turn-file-summary-badge" aria-hidden="true">
            <FileChanges />
          </span>
          <div className="turn-file-summary-heading">
            <strong>{files.size} 个文件已更改</strong>
            {totals && (
              <span
                className="turn-file-summary-totals"
                aria-label={
                  partial
                    ? t("chat.files.partialTotals", totals)
                    : `合计新增 ${totals.additions} 行，删除 ${totals.deletions} 行`
                }
              >
                <span className="added">+{totals.additions}</span>
                <span className="deleted">-{totals.deletions}</span>
              </span>
            )}
            {partial && (
              <span className="turn-file-summary-meta" role="status">
                {t(totals ? "chat.files.partial" : "chat.files.unavailable")}
              </span>
            )}
            {nativeActions && current.kind !== "ready" && (
              <TitleTooltip title={current.kind === "unavailable" ? current.error : undefined}>
                <span className="turn-file-summary-meta" role="status">
                  {current.kind === "loading" ? "统计中" : "行数不可用"}
                </span>
              </TitleTooltip>
            )}
          </div>
          {nativeActions && (
            <Button
              size="sm"
              variant="outline"
              className="ml-auto shrink-0"
              onClick={() => onReview(turn.id)}
            >
              查看变更
            </Button>
          )}
        </div>
        <div
          id={filesId}
          className="turn-file-summary-files"
          role="region"
          aria-label="本轮文件"
          data-expanded={expanded}
        >
          {(expanded ? entries : entries.slice(0, 5)).map((file) => {
            // A verified comparison omits unchanged paths. Only that successful
            // result permits zero; pending or rejected reads never do.
            const totals =
              counts && !unavailable?.has(file.path)
                ? (counts.get(file.path) ?? { additions: 0, deletions: 0 })
                : undefined;
            const nameStart = file.path.lastIndexOf("/") + 1;
            return !nativeActions ? (
              <span key={file.path} className="turn-file-summary-title">
                {file.path}
              </span>
            ) : (
              <Button
                key={file.path}
                variant="ghost"
                aria-label={`打开 ${file.path}`}
                onClick={() => onFile(file.path)}
                title={file.path}
              >
                <span className="turn-file-summary-title">
                  <span className="turn-file-summary-directory">
                    {file.path.slice(0, nameStart)}
                  </span>
                  <span className="turn-file-summary-filename">{file.path.slice(nameStart)}</span>
                </span>
                {totals ? (
                  <span
                    className="turn-file-summary-stats"
                    aria-label={`新增 ${totals.additions} 行，删除 ${totals.deletions} 行`}
                  >
                    <span className="added">+{totals.additions}</span>
                    <span className="deleted">-{totals.deletions}</span>
                  </span>
                ) : (
                  <TitleTooltip
                    title={
                      unavailable?.get(file.path) ??
                      (current.kind === "unavailable" ? current.error : undefined)
                    }
                  >
                    <span className="turn-file-summary-meta">
                      {current.kind === "loading" ? "统计中" : t("chat.files.unavailable")}
                    </span>
                  </TitleTooltip>
                )}
              </Button>
            );
          })}
        </div>
        {entries.length > 5 && (
          <Button
            type="button"
            variant="ghost-subtle"
            size="sm"
            className="self-start mx-[var(--spacing-inline)] mb-[calc(var(--spacing-inline)/2)]"
            aria-expanded={expanded}
            aria-controls={filesId}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? "收起文件" : `展开剩余 ${entries.length - 5} 个文件`}
          </Button>
        )}
      </div>
    );
  },
  (prev, next) => {
    if (prev.turn.status !== "completed" && next.turn.status !== "completed") {
      return prev.turn.id === next.turn.id && prev.nativeActions === next.nativeActions;
    }
    return (
      prev.nativeActions === next.nativeActions &&
      prev.turn === next.turn &&
      prev.readTurnReview === next.readTurnReview &&
      prev.onFile === next.onFile &&
      prev.onReview === next.onReview
    );
  },
);
