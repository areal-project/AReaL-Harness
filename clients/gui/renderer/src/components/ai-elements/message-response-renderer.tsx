import { TitleTooltip } from "@areal/ui-web";
import { normalizeMessageSingleDollarMath } from "@areal/harness-ui/math-text";
import { MarkdownSurface } from "@areal/harness-ui/compositions";
import "katex/contrib/mhchem";
import "katex/contrib/copy-tex";
/*
 * Derived from ZCode 872ad960 components/ai-elements/message.tsx, in turn derived
 * from vercel/ai-elements. Copyright 2023 Vercel, Inc. Apache-2.0.
 * Adaptation: retain the Streamdown rendering kernel and original typography,
 * static/streaming separation and stable CodeViewer. Core supplies link actions;
 * no ZCode services, subscription, citations catalog or platform stores.
 * See ZCODE-LICENSE and ../../../THIRD-PARTY-NOTICES.md.
 */
import {
  memo,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  defaultRehypePlugins,
  defaultRemarkPlugins,
  defaultUrlTransform,
  type ExtraProps,
} from "streamdown";
import { GlobeIcon } from "lucide-react";
import remarkBreaks from "remark-breaks";
import { useI18n } from "../../i18n/IntlProvider.js";
import { FileReference } from "../../interfaceIcons.js";
import { cjk } from "@streamdown/cjk";
import { createMathPlugin } from "@streamdown/math";
import { mermaid } from "@streamdown/mermaid";
import { cn } from "../lib/utils.js";
import { ControlHintTooltip } from "../../ControlHintTooltip.js";
import { decodeFilePathUriEscapes, joinFilePath, markdownFileLocation } from "../../lib/path.js";
import { Button } from "@areal/ui-web";
import { MessageCodeBlock } from "./message-code-block.js";
import { DiagramReader, type DiagramSelection } from "./diagram-reader.js";
import { Dialog } from "@areal/ui-web";
import { useCodePreferences } from "../../settings/preferences.js";
import { MarkdownBlockquote } from "./markdown-blockquote.js";
import { MarkdownListItem, MarkdownOrderedList, MarkdownUnorderedList } from "./markdown-list.js";
import {
  MarkdownTable,
  MarkdownTableBody,
  MarkdownTableCell,
  MarkdownTableHead,
  MarkdownTableHeader,
  MarkdownTableRow,
} from "./markdown-table.js";
import { STREAMDOWN_CONTROLS } from "./streamdown-controls.js";
import { createIncrementalMarkdownBlockParser } from "./streaming-markdown-blocks.js";
import { parsePluginStableId } from "../../mentions/mentionMarkdown.js";
import { messageResponseSettled } from "../../conversationReadingDom.js";
import { usePinTurnWhile, useTurnTranscriptScope } from "../../messages/turnTranscriptContext.js";
const LINK_SAFETY_DISABLED = { enabled: false } as const;
const AREAL_BLOB_URL_RE = /^areal:\/\/blob\/[A-Za-z0-9_-]+$/;
// Markdown file resources and agent replies often contain bare relative links and
// images; make their URL kind explicit before Streamdown's URL hardening, which
// otherwise renders them as "[blocked]". Resource readers and replies opt in.
function relativeFileLinks() {
  return (tree: { type?: string; url?: string; children?: any[] }) => {
    const visit = (node: typeof tree) => {
      if (node.type === "link" && node.url && /^file:/i.test(node.url)) {
        try {
          const uri = new URL(node.url);
          const path = decodeURIComponent(uri.pathname);
          if (
            uri.protocol === "file:" &&
            (!uri.hostname || uri.hostname === "localhost") &&
            !/%(?:2f|5c)/i.test(uri.pathname) &&
            !path.includes("\0") &&
            /\.html?$/i.test(path)
          )
            node.url = uri.pathname;
        } catch {}
      }
      if (
        (node.type === "link" || node.type === "image") &&
        node.url &&
        !/^(?:[a-z][a-z\d+.-]*:|[/.#])/i.test(node.url)
      )
        node.url = `./${node.url}`;
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}
function pluginReferenceLabels() {
  return (tree: { type?: string; url?: string; value?: string; children?: any[] }) => {
    const visit = (node: typeof tree) => {
      if (node.type === "link" && node.url && parsePluginStableId(node.url)) {
        node.type = "text";
        node.value = node.children?.map((child) => child.value ?? "").join("") ?? "";
        delete node.url;
        delete node.children;
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}
// remarkBreaks 在 br 后附加序列化换行；pre-wrap 会再显示一行，只保留语义上的 br。
function preserveSingleLineBreaks() {
  type Node = { type: string; tagName?: string; value?: string; children?: Node[] };
  return (tree: Node) => {
    const visit = (node: Node) => {
      node.children?.forEach((child, index, siblings) => {
        const next = siblings[index + 1];
        if (child.tagName === "br" && next?.type === "text" && next.value?.startsWith("\n"))
          next.value = next.value.slice(1);
        visit(child);
      });
    };
    visit(tree);
  };
}
type WorkspaceLinkTree = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  data?: Record<string, unknown>;
  children?: WorkspaceLinkTree[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};
type MarkdownSourceNode = {
  type: string;
  identifier?: string;
  position?: WorkspaceLinkTree["position"];
  children?: MarkdownSourceNode[];
};
type TableSourceFile = { value: unknown; data: Record<string, unknown> };
function collectTableMarkdown() {
  return (tree: MarkdownSourceNode, file: TableSourceFile) => {
    const source = String(file.value);
    const tables: MarkdownSourceNode[] = [];
    const definitions = new Map<string, string>();
    const sourceOf = (node: MarkdownSourceNode) => {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return "";
      const indent = start - source.lastIndexOf("\n", start - 1) - 1;
      // 嵌套表格拷出后是独立表格，去掉后续行继承的引用/列表缩进。
      return source
        .slice(start, end)
        .split("\n")
        .map((line, index) =>
          index === 0 ? line : line.slice(Math.min(indent, /^[ \t>]*/.exec(line)![0].length)),
        )
        .join("\n");
    };
    const collect = (node: MarkdownSourceNode) => {
      if (node.type === "table") tables.push(node);
      if (node.type === "definition" && node.identifier && !definitions.has(node.identifier))
        definitions.set(node.identifier, sourceOf(node));
      node.children?.forEach(collect);
    };
    collect(tree);
    file.data.tableSources = new Map(
      tables.map((table) => {
        const references = new Set<string>();
        const visit = (node: MarkdownSourceNode) => {
          if ((node.type === "linkReference" || node.type === "imageReference") && node.identifier)
            references.add(node.identifier);
          node.children?.forEach(visit);
        };
        visit(table);
        const suffix = [...references].flatMap((id) =>
          definitions.has(id) ? [definitions.get(id)!] : [],
        );
        return [table.position!.start.offset!, [sourceOf(table), ...suffix].join("\n\n")];
      }),
    );
  };
}
function preserveTableMarkdown() {
  return (tree: WorkspaceLinkTree, file: TableSourceFile) => {
    const visit = (node: WorkspaceLinkTree) => {
      if (node.tagName === "table") {
        const start = node.position?.start.offset;
        const sources = file.data.tableSources as Map<number, string> | undefined;
        const source = start === undefined ? undefined : sources?.get(start);
        if (source !== undefined) node.data = { ...node.data, tableMarkdown: source };
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}
// Harden rewrites path-relative URLs to their pathname (`./a/b` becomes `/a/b`).
// Keep the authored path for file links and workspace images.
const workspacePathPattern = /^(?:\.\.?\/|\/(?!\/))/;
function preserveWorkspaceFilePaths() {
  return (tree: WorkspaceLinkTree) => {
    const visit = (node: WorkspaceLinkTree) => {
      const url =
        node.tagName === "a"
          ? node.properties?.href
          : node.tagName === "img"
            ? node.properties?.src
            : undefined;
      if (node.type === "element" && typeof url === "string" && workspacePathPattern.test(url))
        node.data = { ...node.data, workspaceFilePath: url };
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}
function isImageContent(node: NonNullable<ExtraProps["node"]>["children"][number]): boolean {
  if (node.type === "text") return !node.value.trim();
  if (node.type !== "element") return false;
  if (node.tagName === "img") return true;
  return (
    ["strong", "em", "span"].includes(node.tagName) &&
    node.children.length > 0 &&
    node.children.every(isImageContent)
  );
}
const plugins = { cjk, math: createMathPlugin({ singleDollarTextMath: true }), mermaid };
export type MessageResponseProps = {
  children: string;
  fileLinks?: boolean;
  // 文档读取器以当前资源地址解析相对链接，再由 Streamdown 规范化路径。
  fileLinkBase?: string;
  fileReferenceRoot?: string;
  preserveLineBreaks?: boolean;
  streaming?: boolean;
  theme?: "light" | "dark";
  onOpenExternalUrl?: (url: string) => void;
  onOpenFileLink?: (path: string, line?: number) => void;
  onRenderImage?: (uri: string, alt: string) => ReactNode;
  /** A paragraph holding only one file link may become a file card; null keeps the link. */
  onRenderFileCard?: (path: string, label: string) => ReactNode;
  diagramScope?: string;
  /** 按 (viewId, owner, turnId, itemId, offset) 派生的持久化作用域，供表格横向滚动与代码块状态复用。 */
  stateScope?: string;
  /** 位于虚拟化消息流窗口内时设为 true，立即激活代码块语法高亮而不依赖 IntersectionObserver。 */
  eagerHighlight?: boolean;
  onExpandDiagram?: (selection: DiagramSelection) => void;
  webPreviews?: boolean;
  className?: string;
};
export const MessageResponse = memo(function MessageResponse({
  children,
  streaming = false,
  theme = "light",
  onOpenExternalUrl,
  onOpenFileLink,
  onRenderImage,
  onRenderFileCard,
  diagramScope,
  stateScope,
  eagerHighlight,
  onExpandDiagram,
  webPreviews = false,
  className,
  fileLinks = false,
  fileLinkBase,
  fileReferenceRoot,
  preserveLineBreaks = false,
}: MessageResponseProps) {
  const { fontSizePx } = useCodePreferences();
  const scope = useTurnTranscriptScope();
  const effectiveStateScope =
    stateScope ?? (diagramScope ? JSON.stringify([scope.viewId, diagramScope]) : undefined);
  const effectiveEagerHighlight = eagerHighlight ?? scope.virtualized ?? false;
  // Snapshot refreshes can replace navigation callbacks. Keep Markdown component
  // types stable so a media read does not remount its own attachment on refresh.
  const callbacks = useRef({
    onOpenExternalUrl,
    onOpenFileLink,
    onRenderImage,
    onRenderFileCard,
    onExpandDiagram,
  });
  callbacks.current = {
    onOpenExternalUrl,
    onOpenFileLink,
    onRenderImage,
    onRenderFileCard,
    onExpandDiagram,
  };
  const streamState = useRef(streaming);
  streamState.current = streaming;
  const instanceScope = useId();
  const readerScope = diagramScope ?? instanceScope;
  const [diagram, setDiagram] = useState<DiagramSelection | null>(null);
  usePinTurnWhile(scope.turnId, "portal", diagram !== null);
  // 阅读器归消息所有，不能随流式/静态解析器切换一起卸载。
  const diagramTriggers = useCallback(
    () =>
      document.querySelectorAll<HTMLButtonElement>(
        `[data-diagram-reader="${CSS.escape(readerScope)}"]`,
      ),
    [readerScope],
  );
  const expandDiagram = useCallback(
    (code: string, trigger: HTMLButtonElement) => {
      const selection = {
        code,
        trigger,
        index: Array.from(diagramTriggers()).indexOf(trigger),
        scope: readerScope,
      };
      if (callbacks.current.onExpandDiagram) callbacks.current.onExpandDiagram(selection);
      else setDiagram(selection);
    },
    [diagramTriggers, readerScope],
  );
  // Preserve the host's authorized media references through sanitization.
  // The caller still validates the exact blob URI and reads it through Core.
  const rehypePlugins = useMemo(
    () => [
      ...Object.entries(defaultRehypePlugins).flatMap(
        ([name, plugin]): (typeof defaultRehypePlugins)[string][] => {
          const before =
            name === "harden" && (fileLinks || fileReferenceRoot || onRenderImage)
              ? [preserveWorkspaceFilePaths]
              : [];
          if (name === "harden" && fileLinkBase && Array.isArray(plugin))
            return [...before, [plugin[0], { ...plugin[1], defaultOrigin: fileLinkBase }]];
          if (name !== "sanitize" || !onRenderImage || !Array.isArray(plugin))
            return [...before, plugin];
          const schema = plugin[1] ?? {};
          return [
            ...before,
            [
              plugin[0],
              {
                ...schema,
                protocols: {
                  ...schema.protocols,
                  src: [...(schema.protocols?.src ?? []), "areal"],
                },
              },
            ],
          ];
        },
      ),
      preserveTableMarkdown,
      ...(preserveLineBreaks ? [preserveSingleLineBreaks] : []),
    ],
    [
      fileLinks,
      Boolean(onRenderImage),
      fileLinkBase,
      Boolean(fileReferenceRoot),
      preserveLineBreaks,
    ],
  );
  const remarkPlugins = useMemo(
    () =>
      preserveLineBreaks
        ? [
            ...Object.values(defaultRemarkPlugins),
            collectTableMarkdown,
            pluginReferenceLabels,
            ...(fileLinks ? [relativeFileLinks] : []),
            remarkBreaks,
          ]
        : fileLinks
          ? [...Object.values(defaultRemarkPlugins), collectTableMarkdown, relativeFileLinks]
          : [...Object.values(defaultRemarkPlugins), collectTableMarkdown],
    [fileLinks, preserveLineBreaks],
  );
  const components = useMemo(
    () => ({
      a: ({
        children,
        href,
        node,
      }: ComponentProps<"a"> & {
        node?: ExtraProps["node"];
      }) => {
        if (node?.children.length && node.children.every(isImageContent))
          return (
            <TitleTooltip title={href}>
              <span>{children}</span>
            </TitleTooltip>
          );
        const data = node?.data;
        const originalPath =
          data && "workspaceFilePath" in data && typeof data.workspaceFilePath === "string"
            ? data.workspaceFilePath
            : undefined;
        const fileReference =
          !!href &&
          !href.startsWith("#") &&
          !/^[\w+.-]+:/.test(href) &&
          (!!callbacks.current.onOpenFileLink || !!fileReferenceRoot);
        const link = (
          <Button
            variant="prose-link"
            size="none"
            type="button"
            title={fileReference ? undefined : href}
            onClick={() => {
              if (/^https?:\/\//i.test(href ?? "")) callbacks.current.onOpenExternalUrl?.(href!);
              else if (href && !/^[\w+.-]+:/.test(href)) {
                const location = markdownFileLocation(originalPath ?? href);
                callbacks.current.onOpenFileLink?.(location.path, location.line);
              }
            }}
          >
            <span
              className={
                fileReference
                  ? "markdown-file-reference"
                  : "inline text-brand underline underline-offset-2"
              }
            >
              {fileReference && (
                <span className="markdown-file-reference-icon">
                  <FileReference aria-hidden="true" />
                </span>
              )}
              <span>{children}</span>
            </span>
          </Button>
        );
        if (!fileReference) return link;
        const path = decodeFilePathUriEscapes(
          originalPath ? originalPath.replace(/^\.\//, "") : href!,
        );
        return (
          <ControlHintTooltip
            title={fileReferenceRoot ? joinFilePath(fileReferenceRoot, path) : path}
          >
            {link}
          </ControlHintTooltip>
        );
      },
      img: function MarkdownImage({ src, alt, node }: ComponentProps<"img"> & ExtraProps) {
        const { t } = useI18n();
        const data = node?.data;
        const workspacePath =
          data && "workspaceFilePath" in data && typeof data.workspaceFilePath === "string"
            ? data.workspaceFilePath
            : undefined;
        return (
          callbacks.current.onRenderImage?.(
            workspacePath
              ? decodeFilePathUriEscapes(workspacePath)
              : typeof src === "string"
                ? src
                : "",
            alt ?? "",
          ) ?? (
            <span className="text-foreground-subtle">
              {t("content.imageFallback", { description: alt || t("content.imageInAttachments") })}
            </span>
          )
        );
      },
      p: function MarkdownParagraph({
        node,
        children,
        ...props
      }: ComponentProps<"p"> & ExtraProps) {
        const { t } = useI18n();
        const link =
          node?.children?.length === 1 &&
          node.children[0].type === "element" &&
          node.children[0].tagName === "a"
            ? node.children[0]
            : undefined;
        let localUrl: URL | undefined;
        try {
          const url = new URL(
            typeof link?.properties.href === "string" ? link.properties.href : "",
          );
          if (
            /^https?:$/.test(url.protocol) &&
            ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
          )
            localUrl = url;
        } catch {}
        const linkData = link?.data;
        const linkPath =
          linkData &&
          "workspaceFilePath" in linkData &&
          typeof linkData.workspaceFilePath === "string"
            ? linkData.workspaceFilePath
            : undefined;
        const fileCard =
          linkPath && callbacks.current.onRenderFileCard
            ? callbacks.current.onRenderFileCard(
                decodeFilePathUriEscapes(linkPath),
                link?.children
                  ?.map((child) => (child.type === "text" ? child.value : ""))
                  .join("") ?? "",
              )
            : null;
        if (fileCard) return <div className="my-2">{fileCard}</div>;
        if (webPreviews && localUrl && callbacks.current.onOpenExternalUrl) {
          const url = localUrl.href;
          const title =
            link?.children?.map((child) => (child.type === "text" ? child.value : "")).join("") ||
            t("content.webPreview");
          return (
            <div
              className="conversation-web-preview"
              role="group"
              aria-label={t("content.webPreview")}
            >
              <GlobeIcon size={24} aria-hidden="true" />
              <span className="conversation-web-preview-info">
                <strong>{title}</strong>
                <small>{url}</small>
              </span>
              <Button
                variant="outline"
                size="none"
                type="button"
                onClick={() => callbacks.current.onOpenExternalUrl?.(url)}
                aria-label={t("content.openWebPage", { title })}
              >
                {t("content.open")}
              </Button>
            </div>
          );
        }
        return node?.children?.some(
          (child) => child.type === "element" && child.tagName === "img",
        ) ? (
          <div className="conversation-inline-media">{children}</div>
        ) : (
          <p {...props}>{children}</p>
        );
      },
      h1: ({ node: _node, className, ...props }: ComponentProps<"h1"> & { node?: unknown }) => (
        <h1 className={cn("mt-6 mb-4 text-ui-xl font-semibold", className)} {...props} />
      ),
      h2: ({ node: _node, className, ...props }: ComponentProps<"h2"> & { node?: unknown }) => (
        <h2 className={cn("mt-6 mb-4 text-ui-lg font-semibold", className)} {...props} />
      ),
      h3: ({ node: _node, className, ...props }: ComponentProps<"h3"> & { node?: unknown }) => (
        <h3 className={cn("mt-6 mb-4 text-ui-base font-semibold", className)} {...props} />
      ),
      h4: ({ node: _node, className, ...props }: ComponentProps<"h4"> & { node?: unknown }) => (
        <h4 className={cn("mt-6 mb-4 text-ui-base font-semibold", className)} {...props} />
      ),
      h5: ({ node: _node, className, ...props }: ComponentProps<"h5"> & { node?: unknown }) => (
        <h5 className={cn("mt-6 mb-4 text-ui-base font-medium", className)} {...props} />
      ),
      h6: ({ node: _node, className, ...props }: ComponentProps<"h6"> & { node?: unknown }) => (
        <h6 className={cn("mt-6 mb-4 text-ui-base font-normal", className)} {...props} />
      ),
      strong: ({
        node: _node,
        className,
        ...props
      }: ComponentProps<"strong"> & {
        node?: unknown;
      }) => <strong className={cn("font-medium", className)} {...props} />,
      code: ({
        children,
        className: codeClassName,
        node,
        ...props
      }: ComponentProps<"code"> & {
        node?: ExtraProps["node"];
      }) => {
        if (!("data-block" in props))
          return (
            <code
              className={cn(
                "rounded-sm bg-markdown-inline-code/65 mx-0.5 px-1 py-0.5 font-mono text-ui-sm",
                codeClassName,
              )}
              {...props}
            >
              {children}
            </code>
          );
        const codeText = String(children ?? "").replace(/\n+$/, "");
        const language = /language-([^\s]+)/.exec(codeClassName ?? "")?.[1] ?? "text";
        const codeOffset = node?.position?.start?.offset;
        const codeStateKey = effectiveStateScope
          ? `${effectiveStateScope}:code:${codeOffset ?? `${language}:${codeText.length}`}`
          : undefined;
        return (
          <MessageCodeBlock
            code={codeText}
            language={language}
            streaming={streamState.current}
            theme={theme}
            fontSizePx={fontSizePx}
            readerScope={readerScope}
            stateKey={codeStateKey}
            eagerHighlight={effectiveEagerHighlight}
            onExpandDiagram={expandDiagram}
          />
        );
      },
      blockquote: MarkdownBlockquote,
      li: MarkdownListItem,
      ol: MarkdownOrderedList,
      ul: MarkdownUnorderedList,
      table: (tableProps: ComponentProps<typeof MarkdownTable>) => (
        <MarkdownTable continuityScope={effectiveStateScope} {...tableProps} />
      ),
      tbody: MarkdownTableBody,
      td: MarkdownTableCell,
      th: MarkdownTableHead,
      thead: MarkdownTableHeader,
      tr: MarkdownTableRow,
    }),
    [
      theme,
      Boolean(onOpenExternalUrl),
      Boolean(onOpenFileLink),
      Boolean(onRenderImage),
      Boolean(onRenderFileCard),
      webPreviews,
      fontSizePx,
      fileReferenceRoot,
      readerScope,
      effectiveStateScope,
      effectiveEagerHighlight,
      expandDiagram,
    ],
  );
  const rootRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    rootRef.current?.dispatchEvent(new Event(messageResponseSettled, { bubbles: true }));
  }, []);
  const hasImageRenderer = Boolean(onRenderImage);
  const urlTransform = useCallback(
    (url: string, key: string, node: Parameters<typeof defaultUrlTransform>[2]) =>
      hasImageRenderer && key === "src" && AREAL_BLOB_URL_RE.test(url)
        ? url
        : defaultUrlTransform(url, key, node),
    [hasImageRenderer],
  );
  const parseMarkdownIntoBlocksFn = useMemo(
    () => (streaming ? createIncrementalMarkdownBlockParser() : undefined),
    [streaming],
  );
  const normalizedMarkdown = useMemo(() => normalizeMessageSingleDollarMath(children), [children]);
  return (
    <>
      <div ref={rootRef} className={className} data-markdown-response-root="true">
        <MarkdownSurface
          streaming={streaming}
          theme={theme}
          components={components}
          parseIncompleteMarkdown={streaming}
          parseMarkdownIntoBlocksFn={parseMarkdownIntoBlocksFn}
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          plugins={plugins}
          controls={STREAMDOWN_CONTROLS}
          linkSafety={LINK_SAFETY_DISABLED}
          urlTransform={urlTransform}
        >
          {normalizedMarkdown}
        </MarkdownSurface>
      </div>
      {diagram !== null && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setDiagram(null);
          }}
        >
          <DiagramReader
            code={diagram.code}
            theme={theme}
            returnFocus={() =>
              diagram.trigger.isConnected
                ? diagram.trigger
                : (diagramTriggers()[diagram.index] ?? false)
            }
          />
        </Dialog>
      )}
    </>
  );
});
export { DiffViewer } from "@areal/harness-ui";
