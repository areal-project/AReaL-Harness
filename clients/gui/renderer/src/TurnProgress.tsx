import { Button, DisclosureRoot, DisclosurePanel } from "@areal/ui-web";
import { readingDisclosure, rememberDisclosure } from "./conversationReading.js";
import { messageResponseSettled } from "./conversationReadingDom.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIcon } from "./ActivityIcon.js";
import { TurnElapsed } from "./TurnElapsed.js";
import type { Data } from "./services.js";
import { turnUiStateStore } from "./messages/turnUiStateStore.js";
import {
  parseReadingKeyTuple,
  usePendingDisclosureReveal,
  useTurnRevealStore,
  useTurnTranscriptScope,
} from "./messages/turnTranscriptContext.js";

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

/** 过程组因回合完成而自动收起前派发的事件名；冒泡到消息列表。 */
export const progressAutoCollapse = "areal:progress-auto-collapse";

/** 折叠态下冻结已挂载过程面板的子树重渲染，避免隐藏面板在高频流式增量下重复执行 Markdown 解析与 DOM 对账；展开时立即同步最新内容。 */
export const TurnProgressPanelBody = memo(
  function TurnProgressPanelBody({ children }: { expanded: boolean; children: ReactNode }) {
    return <>{children}</>;
  },
  (prev, next) => !prev.expanded && !next.expanded,
);

/** Local disclosure only. The parent supplies ordered content; children mount on
 * first expansion and stay mounted so collapsing never resets command details. */
export function TurnProgress({
  settled,
  summaryAvailable,
  children,
  label,
  turn,
  turnId,
  connected = false,
  awaiting = false,
  readingKey,
  compactionCount = 0,
}: {
  settled: boolean;
  summaryAvailable: boolean;
  children: ReactNode;
  label?: string;
  turn?: Data;
  turnId?: string;
  connected?: boolean;
  awaiting?: boolean;
  readingKey?: string;
  compactionCount?: number;
}) {
  const { t } = useI18n();
  const scope = useTurnTranscriptScope();
  const store = scope.uiStateStore ?? turnUiStateStore;
  const parsed = parseReadingKeyTuple(readingKey);
  const resolvedTurnId =
    turnId ??
    (typeof turn?.id === "string" ? turn.id : undefined) ??
    parsed.turnId ??
    scope.turnId ??
    "";
  const ownerKey =
    scope.ownerKey ??
    parsed.ownerKey ??
    (readingKey
      ? `turn-progress:${readingKey}`
      : resolvedTurnId
        ? `turn-progress:${resolvedTurnId}`
        : "");
  const entryKey = readingKey
    ? `turn-progress:${readingKey}`
    : resolvedTurnId
      ? `turn-progress:${resolvedTurnId}`
      : "";
  const revealStore = useTurnRevealStore(ownerKey || undefined);
  const reveal = usePendingDisclosureReveal({
    revealStore,
    turnId: resolvedTurnId,
    handledKey: `turn-progress-reveal:${entryKey || resolvedTurnId}`,
    viewId: scope.viewId,
    ownerKey,
    uiStateStore: store,
  });

  const persistedChoice =
    ownerKey && entryKey && store.hasEntry(scope.viewId, ownerKey, entryKey)
      ? store.getEntry<boolean>(scope.viewId, ownerKey, entryKey)
      : readingKey
        ? readingDisclosure(readingKey)
        : undefined;

  const [open, setOpen] = useState(() => (reveal.pending ? true : (persistedChoice ?? !settled)));
  const [autoCollapsed, setAutoCollapsed] = useState(false);
  const manual = useRef(reveal.pending || persistedChoice !== undefined);
  const prevSettled = useRef(settled);
  const effectiveOpen = open || reveal.pending;

  const toggle = () => {
    const next = !effectiveOpen;
    manual.current = true;
    setAutoCollapsed(false);
    if (readingKey) rememberDisclosure(readingKey, next);
    if (ownerKey && entryKey) store.setEntry(scope.viewId, ownerKey, entryKey, next);
    setOpen(next);
  };
  const id = useId();
  const expanded = !summaryAvailable || effectiveOpen;
  const [hasExpanded, setHasExpanded] = useState(expanded);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!reveal.pending) return;
    reveal.markHandled();
    manual.current = true;
    setAutoCollapsed(false);
    if (readingKey) rememberDisclosure(readingKey, true);
    if (ownerKey && entryKey) store.setEntry(scope.viewId, ownerKey, entryKey, true);
    setOpen(true);
    setHasExpanded(true);
  }, [reveal.pending, reveal.version, readingKey, ownerKey, entryKey, scope.viewId, store]);

  useIsomorphicLayoutEffect(() => {
    const wasSettled = prevSettled.current;
    prevSettled.current = settled;
    if (manual.current) return;
    if (settled) {
      // 完成时自动收起前在绘制前同步通知阅读宿主（此时子项仍展开可测量），由其决定是否以本标题为锚；
      // 同时标记自动瞬时收起，避免多帧高度过渡动画造成阅读锚点逐帧漂移（S-4）。
      if (!wasSettled) {
        root.current?.dispatchEvent(new CustomEvent(progressAutoCollapse, { bubbles: true }));
      }
      setAutoCollapsed(true);
      setOpen(false);
    } else {
      setAutoCollapsed(false);
      setOpen(true);
    }
  }, [settled]);
  useEffect(() => {
    if (expanded) setHasExpanded(true);
  }, [expanded]);
  useIsomorphicLayoutEffect(() => {
    // setOpen(false) 是局部状态提交，父级 Messages 的 layoutAfterCommit 不会再跑一次；
    // 自动收起后的真实高度（含 sticky 标题脱黏位移）落到 DOM 后，通知阅读宿主在绘制前微任务完成最终对账。
    if (autoCollapsed && !expanded) {
      root.current?.dispatchEvent(new Event(messageResponseSettled, { bubbles: true }));
    }
  }, [autoCollapsed, expanded]);
  const baseHeadingLabel = label ?? t("chat.progress.defaultLabel");
  const headingLabel =
    compactionCount > 0 && !expanded
      ? `${baseHeadingLabel} · ${t("chat.progress.compactionCount", { count: compactionCount })}`
      : baseHeadingLabel;
  return (
    <DisclosureRoot ref={root} open={expanded} render={<div className="turn-progress" />}>
      {summaryAvailable &&
        (turn ? (
          <TurnElapsed
            turn={turn}
            connected={connected}
            awaiting={awaiting}
            compactionCount={compactionCount}
            disclosure={{
              expanded,
              controls: id,
              onToggle: toggle,
            }}
          />
        ) : (
          <div className="turn-progress-heading">
            <div className="turn-progress-label">
              <Button
                variant="ghost-subtle"
                size="none"
                type="button"
                aria-label={t("chat.progress.accessibleLabel", {
                  label: headingLabel,
                })}
                aria-expanded={expanded}
                aria-controls={id}
                onClick={toggle}
              >
                <span>{headingLabel}</span>
                <ActivityIcon kind="chevron" size={14} className={expanded ? "open" : ""} />
              </Button>
            </div>
            <div className="turn-progress-divider" />
          </div>
        ))}
      <DisclosurePanel
        keepMounted
        id={id}
        data-auto-collapse={autoCollapsed ? "true" : undefined}
        render={
          <div
            className={
              autoCollapsed ? "turn-progress-body" : "turn-progress-body conversation-disclosure"
            }
          />
        }
      >
        {expanded || hasExpanded ? (
          <TurnProgressPanelBody expanded={expanded}>{children}</TurnProgressPanelBody>
        ) : null}
      </DisclosurePanel>
    </DisclosureRoot>
  );
}
