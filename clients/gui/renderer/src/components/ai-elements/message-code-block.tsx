import { useI18n } from "../../i18n/IntlProvider.js";
import { useIsCodeFenceIncomplete } from "streamdown";
import { mermaid } from "@streamdown/mermaid";
import { memo, useEffect, useId, useMemo, useState, type ComponentProps } from "react";
import { Maximize2 } from "lucide-react";
import { MessageCodeBlock as View } from "@areal/ui/compositions";
import { CodeViewer } from "../ui/code-viewer.js";
import { Button } from "../ui/button.js";
import { turnUiStateStore, usePersistedTurnState } from "../../messages/turnUiStateStore.js";
import { useTurnTranscriptScope } from "../../messages/turnTranscriptContext.js";

const MAX_MERMAID_SVG_CACHE = 64;

type CachedMermaidSvg = {
  svg: string;
  baseId: string;
};

// Streamdown 2.6.0 流式→静态切换会重挂子树；按 (theme, code) 缓存已渲染 SVG，
// 保证重挂首帧同步绘制原尺寸图形，不闪现 loading 占位或 200px 跳动。
const mermaidSvgCache = new Map<string, CachedMermaidSvg>();

function mermaidCacheKey(theme: "light" | "dark", code: string) {
  return `${theme}\0${code}`;
}

function readCachedMermaidSvg(key: string): CachedMermaidSvg | undefined {
  const cached = mermaidSvgCache.get(key);
  if (!cached) return undefined;
  // 刷新 LRU 序位
  mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, cached);
  return cached;
}

function writeCachedMermaidSvg(key: string, entry: CachedMermaidSvg) {
  if (mermaidSvgCache.has(key)) mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, entry);
  while (mermaidSvgCache.size > MAX_MERMAID_SVG_CACHE) {
    const oldest = mermaidSvgCache.keys().next().value;
    if (oldest === undefined) break;
    mermaidSvgCache.delete(oldest);
  }
}

function DiagramError() {
  const { t } = useI18n();
  return <p role="status">{t("content.diagramUnavailable")}</p>;
}

export const DiagramPreview = memo(function DiagramPreview({
  code,
  theme,
}: {
  code: string;
  theme: "light" | "dark";
}) {
  const { t } = useI18n();
  const instanceId = useId();
  const safeInstanceBaseId = useMemo(
    () => `mermaid-preview-${instanceId.replace(/[^a-zA-Z0-9]/g, "")}`,
    [instanceId],
  );
  const key = mermaidCacheKey(theme, code);
  const [rendered, setRendered] = useState<{
    key: string;
    svg?: string;
    failed?: boolean;
  }>(() => {
    const cached = readCachedMermaidSvg(key);
    if (!cached) return { key };
    return {
      key,
      svg: cached.svg.replaceAll(cached.baseId, safeInstanceBaseId),
    };
  });

  useEffect(() => {
    const cached = readCachedMermaidSvg(key);
    if (cached) {
      setRendered({
        key,
        svg: cached.svg.replaceAll(cached.baseId, safeInstanceBaseId),
      });
      return;
    }
    let cancelled = false;
    const render = async () => {
      try {
        const instance = mermaid.getMermaid({
          theme: theme === "dark" ? "dark" : "default",
          securityLevel: "strict",
          flowchart: { htmlLabels: false, useMaxWidth: false },
          themeVariables: { fontSize: "15px" },
          fontFamily: "var(--font-sans)",
        });
        const { svg } = await instance.render(safeInstanceBaseId, code);
        if (cancelled) return;
        writeCachedMermaidSvg(key, { svg, baseId: safeInstanceBaseId });
        setRendered({ key, svg });
      } catch {
        if (!cancelled) setRendered({ key, failed: true });
      }
    };
    void render();
    return () => {
      cancelled = true;
    };
  }, [code, key, safeInstanceBaseId, theme]);

  const activeSvg =
    rendered.key === key
      ? rendered.svg
      : readCachedMermaidSvg(key)?.svg.replaceAll(
          readCachedMermaidSvg(key)!.baseId,
          safeInstanceBaseId,
        );
  const failed = rendered.key === key && rendered.failed;

  if (failed) return <DiagramError />;
  if (!activeSvg) return null;

  return (
    <div data-streamdown="mermaid-block">
      <div aria-hidden="true" />
      <div className="size-full" data-streamdown="mermaid">
        <div
          aria-label={t("content.diagramCanvas")}
          className="flex justify-center"
          dangerouslySetInnerHTML={{ __html: activeSvg }}
          role="img"
        />
      </div>
    </div>
  );
});
export const MessageCodeBlock = memo(function MessageCodeBlock({
  theme = "light",
  readerScope,
  stateKey,
  onExpandDiagram,
  wrap: controlledWrap,
  onWrapChange,
  showSource: controlledShowSource,
  onShowSourceChange,
  eagerHighlight,
  ...props
}: Omit<ComponentProps<typeof View>, "CodeComponent" | "preview" | "previewActions"> & {
  theme?: "light" | "dark";
  readerScope: string;
  /** 可选持久化状态键（由 MessageResponse 按 (viewId, owner, turnId, itemId, offset) 派生）。 */
  stateKey?: string;
  onExpandDiagram: (code: string, trigger: HTMLButtonElement) => void;
}) {
  const { t } = useI18n();
  const scope = useTurnTranscriptScope();
  const store = scope.uiStateStore ?? turnUiStateStore;
  const ownerKey = scope.ownerKey ?? readerScope;
  const persistedKey = stateKey ?? "";
  const [persistedWrap, setPersistedWrap] = usePersistedTurnState<boolean>(
    scope.viewId,
    ownerKey,
    `${persistedKey}:wrap`,
    false,
    store,
  );
  const [persistedShowSource, setPersistedShowSource] = usePersistedTurnState<boolean>(
    scope.viewId,
    ownerKey,
    `${persistedKey}:showSource`,
    false,
    store,
  );
  const usePersisted = Boolean(stateKey);
  const resolvedWrap =
    controlledWrap !== undefined ? controlledWrap : usePersisted ? persistedWrap : undefined;
  const resolvedShowSource =
    controlledShowSource !== undefined
      ? controlledShowSource
      : usePersisted
        ? persistedShowSource
        : undefined;
  const handleWrapChange =
    usePersisted || onWrapChange
      ? (next: boolean) => {
          if (usePersisted && controlledWrap === undefined) setPersistedWrap(next);
          onWrapChange?.(next);
        }
      : undefined;
  const handleShowSourceChange =
    usePersisted || onShowSourceChange
      ? (next: boolean) => {
          if (usePersisted && controlledShowSource === undefined) setPersistedShowSource(next);
          onShowSourceChange?.(next);
        }
      : undefined;
  const incomplete = useIsCodeFenceIncomplete();
  const diagramReady = props.language === "mermaid" && !(props.streaming && incomplete);
  return (
    <View
      {...props}
      wrap={resolvedWrap}
      onWrapChange={handleWrapChange}
      showSource={resolvedShowSource}
      onShowSourceChange={handleShowSourceChange}
      eagerHighlight={eagerHighlight ?? scope.virtualized ?? false}
      CodeComponent={CodeViewer}
      previewLabel={t("content.diagramPreview")}
      sourceLabel={t("content.diagramSource")}
      previewActions={
        <Button
          variant="ghost"
          className="conversation-diagram-expand"
          data-diagram-reader={readerScope}
          onClick={(event) => onExpandDiagram(props.code, event.currentTarget)}
        >
          <Maximize2 size={16} />
          {t("content.expand")}
        </Button>
      }
      preview={diagramReady ? <DiagramPreview code={props.code} theme={theme} /> : undefined}
    />
  );
});
