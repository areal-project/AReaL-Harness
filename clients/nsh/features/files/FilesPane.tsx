import {
  cleanup,
  colorScheme,
  effect,
  Image,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  WebView,
} from "nsh";
import {
  Button as BaseButton,
  Editor,
  ResizablePanel,
  ResizablePanelGroup,
  TextView,
  Tree,
  type EditorRef,
  type TextViewDocument,
  type TreeItem,
} from "nsh/base";
import { MarkdownDocument } from "areal-nsh-native";
import { Icon } from "nsh-icon";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  FolderOpen,
  Maximize2,
  RefreshCw,
  X,
} from "nsh-icon-lucide";
import { Badge, Button, Tooltip } from "nsh-longbridge";
import { statusText, tr } from "../../shared/i18n";
import { iconClassFor, markdownViewStyles } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { encodeBase64Bytes, formatBytes, previewToDataUrl } from "../chat/chatFormat";
import { copyToClipboard } from "../chat/copy";
import { fetchHostWorkspaceMedia } from "../chat/hostMedia";
import { offlineWebView } from "../chat/MermaidProvider";
import { StreamImageModal, type LightboxImage } from "../chat/StreamImageModal";
import { openExternalUrl } from "../surfaces/launch";
import type { Scope } from "../diff/workspace";
import {
  buildPdfPreviewHtml,
  classifyFilePreview,
  normalizeWorkspacePath,
  openWorkspaceFileExternal,
  resolveStreamLink,
  revealWorkspaceFileInFinder,
  type ExternalFileOps,
  type FilePreviewKind,
  type StreamFileTarget,
} from "./fileRouting";
import { buildHtmlPreview } from "./htmlPreview";
import { fileLimit, listFolder, readText } from "./workspace";

const MEDIA_LIMIT = 20 * 1024 * 1024;

export type FilesPaneProps = Scope & {
  close(): void;
  targetFile?: StreamFileTarget | null | (() => StreamFileTarget | null);
  hostMediaLoader?: typeof fetchHostWorkspaceMedia;
  externalFileOps?: ExternalFileOps;
};

type LoadedContent =
  | { kind: "code"; text: string }
  | { kind: "markdown"; text: string; doc: TextViewDocument }
  | { kind: "html"; text: string }
  | { kind: "svg"; text: string; dataUrl: string }
  | { kind: "image"; dataUrl: string; mimeType: string; totalBytes: number }
  | { kind: "pdf"; html: string; totalBytes: number }
  | { kind: "binary"; reason: string };

export function FilesPane(props: FilesPaneProps) {
  const palette = () => surfacePalette(colorScheme());
  const items = signal<TreeItem[]>([]);
  const expanded = signal<string[]>([]);
  const selected = signal("");
  const path = signal("");
  const content = signal<LoadedContent | null>(null);
  const viewMode = signal<"preview" | "source">("preview");
  const focusedLine = signal<number | undefined>(undefined);
  const pendingJumpLine = signal<number | undefined>(undefined);
  const message = signal("");
  const copied = signal("");
  const actionStatus = signal("");
  const treeError = signal("");
  const truncated = signal(false);
  const pending = signal(0);
  const lightbox = signal<LightboxImage | null>(null);
  const folders = new Map<string, TreeItem[]>();
  const sizes = new Map<string, number>();
  const loading = new Set<string>();
  let editorRef: EditorRef | undefined;
  let generation = 0;
  const selection = props.externalFileOps?.selection ?? { id: 0 };
  let mediaRead: AbortController | undefined;
  let disposed = false;
  let lastTargetRequestId = -1;

  cleanup(() => {
    generation++;
    disposed = true;
    mediaRead?.abort();
  });

  const readTargetFile = (): StreamFileTarget | null | undefined =>
    typeof props.targetFile === "function" ? props.targetFile() : props.targetFile;

  function children(parent: string): TreeItem[] {
    return (folders.get(parent) ?? []).map((item) =>
      item.expandable ? { ...item, children: children(item.id) } : item,
    );
  }

  async function load(folder: string) {
    if (loading.has(folder) || folders.has(folder)) return;
    const current = generation;
    loading.add(folder);
    pending.set(loading.size);
    try {
      const result = await listFolder(props, folder);
      if (current !== generation) return;
      treeError.set("");
      if (result.truncated) truncated.set(true);
      folders.set(
        folder,
        result.entries.map((entry) => {
          const id = folder ? folder + "/" + entry.name : entry.name;
          if (!entry.dir) sizes.set(id, entry.size);
          return { id, label: entry.name, expandable: entry.dir };
        }),
      );
      items.set(children(""));
    } catch {
      if (current === generation) {
        treeError.set(tr("Could not list {0}. Refresh to retry.", folder || "/"));
      }
    } finally {
      if (current === generation) {
        loading.delete(folder);
        pending.set(loading.size);
      }
    }
  }

  function applyEditorLineJump(line: number | undefined) {
    if (!line || !editorRef) return;
    editorRef.goToLine(Math.max(0, line - 1));
    pendingJumpLine.set(undefined);
  }

  async function openFile(id: string, line?: number, allowUnknownSize = false, current = ++selection.id) {
    if (disposed || current !== selection.id) return;
    mediaRead?.abort();
    selected.set(id);
    const size = sizes.get(id);
    if (size === undefined && !allowUnknownSize) return;
    path.set(id);
    copied.set("");
    actionStatus.set("");
    content.set(null);
    focusedLine.set(line);
    pendingJumpLine.set(line);

    const previewKind: FilePreviewKind = classifyFilePreview(id);
    const mediaLoader = props.hostMediaLoader ?? fetchHostWorkspaceMedia;
    const mediaProjectId = props.project.alias?.projectId ?? props.target.projectId;

    if (previewKind === "external") {
      message.set("");
      content.set({ kind: "binary", reason: tr("Cannot display binary data") });
      return;
    }

    if (previewKind === "image" || previewKind === "pdf") {
      if (size !== undefined && size > MEDIA_LIMIT) {
        return message.set(tr("File exceeds 20 MiB"));
      }
      message.set(tr("Loading…"));
      try {
        mediaRead = new AbortController();
        const preview = await mediaLoader({
          signal: mediaRead.signal,
          projectId: mediaProjectId,
          threadId: props.target.threadId,
          path: id,
          operation: previewKind === "pdf" ? "readPdf" : "readImage",
        });
        if (disposed || current !== selection.id) return;
        const dataUrl = previewToDataUrl(preview);
        if (previewKind === "pdf") {
          content.set({
            kind: "pdf",
            html: buildPdfPreviewHtml(dataUrl, id.split("/").pop() || "PDF"),
            totalBytes: preview.totalBytes,
          });
        } else {
          content.set({
            kind: "image",
            dataUrl,
            mimeType: preview.mimeType,
            totalBytes: preview.totalBytes,
          });
        }
        message.set("");
      } catch {
        if (!disposed && current === selection.id) {
          message.set(
            previewKind === "pdf"
              ? tr("Could not load PDF preview. Use Open or Reveal in Finder instead.")
              : tr("Could not load image preview. Use Open or Reveal in Finder instead."),
          );
        }
      }
      return;
    }

    if (size !== undefined && size > fileLimit) return message.set(tr("File exceeds 2 MiB"));
    message.set(tr("Loading…"));
    try {
      const text = await readText(props, id);
      if (disposed || current !== selection.id) return;
      if (text.includes("\0")) {
        message.set("");
        content.set({ kind: "binary", reason: tr("Cannot display binary data") });
        return;
      }
      if (previewKind === "markdown") {
        viewMode.set(line ? "source" : "preview");
        const doc = new MarkdownDocument().update(text);
        content.set({ kind: "markdown", text, doc });
      } else if (previewKind === "html") {
        viewMode.set(line ? "source" : "preview");
        content.set({ kind: "html", text });
      } else if (previewKind === "svg") {
        viewMode.set(line ? "source" : "preview");
        const encoded = encodeBase64Bytes(new TextEncoder().encode(text));
        content.set({
          kind: "svg",
          text,
          dataUrl: `data:image/svg+xml;base64,${encoded}`,
        });
      } else {
        viewMode.set("source");
        content.set({ kind: "code", text });
      }
      message.set("");
    } catch {
      if (!disposed && current === selection.id) {
        message.set(
          tr("Could not read this file. Check that it is accessible UTF-8 text up to 2 MiB."),
        );
      }
    }
  }

  async function revealAndOpenTarget(target: StreamFileTarget) {
    const seq = props.externalFileOps?.selection && target.requestId ? target.requestId : ++selection.id;
    if (disposed || seq !== selection.id) return;
    mediaRead?.abort();
    const normalized = normalizeWorkspacePath(target.path, props.project.workspace);
    if (!normalized.ok) {
      message.set(tr("Blocked path: {0}", normalized.reason));
      return;
    }
    const relPath = normalized.path;
    const currentGen = generation;
    const parts = relPath.split("/");
    const ancestors: string[] = [];
    for (let i = 0; i < parts.length - 1; i++) {
      ancestors.push(parts.slice(0, i + 1).join("/"));
    }

    // 逐级展开父目录，保证树节点与目标文件同步可见。
    await load("");
    for (const folder of ancestors) {
      if (seq !== selection.id || currentGen !== generation) return;
      await load(folder);
    }
    if (seq !== selection.id || currentGen !== generation) return;
    if (ancestors.length > 0) {
      const merged = Array.from(new Set([...expanded(), ...ancestors]));
      expanded.set(merged);
    }
    await openFile(relPath, target.line, true, seq);
  }

  async function handleRevealInFinder() {
    const currentPath = path();
    if (!currentPath) return;
    const current = selection.id;
    const result = await revealWorkspaceFileInFinder(
      currentPath,
      props.project.workspace,
      props.externalFileOps,
    );
    if (disposed || current !== selection.id || (!result.ok && result.cancelled)) return;
    actionStatus.set(result.ok ? tr("Revealed in Finder") : statusText(result.reason));
  }

  async function handleOpenExternal() {
    const currentPath = path();
    if (!currentPath) return;
    const current = selection.id;
    const result = await openWorkspaceFileExternal(
      currentPath,
      props.project.workspace,
      props.externalFileOps,
    );
    if (disposed || current !== selection.id || (!result.ok && result.cancelled)) return;
    actionStatus.set(result.ok ? result.revealed ? tr("Revealed in Finder") : tr("Opened externally") : statusText(result.reason));
  }

  function refresh() {
    generation++;
    selection.id++;
    mediaRead?.abort();
    loading.clear();
    folders.clear();
    sizes.clear();
    expanded.set([]);
    selected.set("");
    items.set([]);
    path.set("");
    content.set(null);
    focusedLine.set(undefined);
    pendingJumpLine.set(undefined);
    message.set("");
    actionStatus.set("");
    treeError.set("");
    truncated.set(false);
    void load("");
  }

  effect(() => {
    const target = readTargetFile();
    if (!target || target.requestId === lastTargetRequestId) return;
    lastTargetRequestId = target.requestId;
    untracked(() => {
      void revealAndOpenTarget(target);
    });
  });

  effect(() => {
    const line = pendingJumpLine();
    const loaded = content();
    const mode = viewMode();
    if (!line || !loaded) return;
    const showingEditor =
      loaded.kind === "code" ||
      ((loaded.kind === "markdown" || loaded.kind === "html" || loaded.kind === "svg") &&
        mode === "source");
    if (showingEditor && editorRef) {
      untracked(() => applyEditorLineJump(line));
    }
  });

  void Promise.resolve().then(() => {
    if (!generation && lastTargetRequestId < 0) void load("");
  });

  const hasToggleMode = () => {
    const loaded = content();
    return loaded?.kind === "markdown" || loaded?.kind === "html" || loaded?.kind === "svg";
  };

  return (
    <View testID="files.pane" class="flex-1 min-w-0 bg-background">
      <View class="flex-row items-center px-2.5 h-9 gap-1.5 border-b border-border">
        <Text class="flex-1 text-sm font-semibold text-foreground">{tr("Files")}</Text>
        <Button
          variant="ghost"
          iconOnly
          size="xs"
          testID="files.refresh"
          onPress={refresh}
          accessibilityLabel={tr("Refresh")}
          tooltip={<Tooltip>{tr("Refresh")}</Tooltip>}
        >
          <Icon icon={RefreshCw} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
        <Button
          variant="ghost"
          iconOnly
          size="xs"
          testID="files.close"
          onPress={props.close}
          accessibilityLabel={tr("Close files")}
          tooltip={<Tooltip>{tr("Close files")}</Tooltip>}
        >
          <Icon icon={X} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
      </View>
      <ResizablePanelGroup
        axis="vertical"
        class="flex-1 min-h-0"
        handleAccessibilityLabel={tr("Files")}
        handleClass="h-px bg-border"
      >
        <ResizablePanel size={240} minSize={80}>
          <Tree
            testID="files.tree"
            accessibilityLabel={tr("Files")}
            reveal
            class="flex-1"
            items={items()}
            expanded={expanded()}
            selected={selected()}
            onExpandedChange={(e) => expanded.set(e.expanded)}
            onExpand={(e) => void load(e.id)}
            onSelectedChange={(e) => void openFile(e.selected)}
            onAction={(e) => {
              if (path() !== e.id || message()) void openFile(e.id);
            }}
            itemClass="hover:bg-muted selected:bg-muted focus-visible:border-foreground focus-visible:border"
            renderItem={(entry) => (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  height: 26,
                  paddingLeft: 10 + entry.depth * 14,
                  gap: 5,
                }}
              >
                <Icon
                  icon={
                    entry.folder
                      ? expanded().includes(entry.id)
                        ? ChevronDown
                        : ChevronRight
                      : FileText
                  }
                  size={13}
                  class={iconClassFor(colorScheme(), "muted")}
                />
                <Text
                  style={{
                    flex: 1,
                    color: palette().text,
                    fontSize: tokens.typography.meta,
                    numberOfLines: 1,
                  }}
                >
                  {entry.label}
                </Text>
              </View>
            )}
          />
          {() => {
            const info =
              treeError() ||
              (pending()
                ? tr("Loading…")
                : !items().length ||
                    (expanded().includes(selected()) && folders.get(selected())?.length === 0)
                  ? tr("Empty folder")
                  : truncated()
                    ? tr("Showing up to 1,000 entries per folder")
                    : "");
            return info ? (
              <Text role="status" class="text-xs text-muted-foreground p-2">
                {info}
              </Text>
            ) : null;
          }}
        </ResizablePanel>
        <ResizablePanel minSize={120}>
          <View class="flex-row items-center px-2.5 h-9 gap-1.5 border-b border-border bg-surface">
            <Text
              testID="files.currentPath"
              class="flex-1 text-xs text-muted-foreground truncate"
            >
              {path() || tr("Select a file")}
            </Text>
            {() => {
              const line = focusedLine();
              return line ? (
                <Badge variant="outline" testID="files.targetLine">
                  {`L${line}`}
                </Badge>
              ) : null;
            }}
            {() =>
              hasToggleMode() ? (
                <View class="flex-row items-center gap-0.5">
                  <Button
                    size="xs"
                    variant={viewMode() === "preview" ? "secondary" : "ghost"}
                    selected={viewMode() === "preview"}
                    testID="files.mode.preview"
                    onPress={() => viewMode.set("preview")}
                  >
                    {tr("Preview")}
                  </Button>
                  <Button
                    size="xs"
                    variant={viewMode() === "source" ? "secondary" : "ghost"}
                    selected={viewMode() === "source"}
                    testID="files.mode.source"
                    onPress={() => viewMode.set("source")}
                  >
                    {tr("Source")}
                  </Button>
                </View>
              ) : null
            }
            {() =>
              path() ? (
                <View class="flex-row items-center gap-0.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    testID="files.copy"
                    onPress={async () => {
                      const current = selection.id;
                      const result = await copyToClipboard(path());
                      if (!disposed && current === selection.id) copied.set(statusText(result.label));
                    }}
                  >
                    {copied() || tr("Copy path")}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    testID="files.reveal"
                    accessibilityLabel={tr("Reveal in Finder")}
                    tooltip={<Tooltip>{tr("Reveal in Finder")}</Tooltip>}
                    onPress={() => void handleRevealInFinder()}
                  >
                    <Icon icon={FolderOpen} size={13} class={iconClassFor(colorScheme(), "muted")} />
                    {tr("Reveal")}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    testID="files.openExternal"
                    accessibilityLabel={tr("Open in default app")}
                    tooltip={<Tooltip>{tr("Open in default app")}</Tooltip>}
                    onPress={() => void handleOpenExternal()}
                  >
                    <Icon icon={ExternalLink} size={13} class={iconClassFor(colorScheme(), "muted")} />
                    {tr("Open")}
                  </Button>
                </View>
              ) : null
            }
          </View>
          {() =>
            actionStatus() ? (
              <Text
                testID="files.actionStatus"
                role="status"
                class="text-xs text-muted-foreground px-2.5 py-1 border-b border-border bg-surface"
              >
                {actionStatus()}
              </Text>
            ) : null
          }
          {() => {
            const loaded = content();
            const mode = viewMode();
            const scheme = colorScheme();

            if (!loaded) {
              return message() ? (
                <Text
                  testID={message() === tr("Loading…") ? "files.loading" : "files.error"}
                  role="status"
                  class="text-xs text-muted-foreground p-2.5"
                >
                  {message()}
                </Text>
              ) : null;
            }

            if (loaded.kind === "binary") {
              return (
                <View
                  testID="files.binary"
                  class="flex-1 items-center justify-center p-4 gap-3"
                >
                  <Text role="status" class="text-xs text-muted-foreground">
                    {loaded.reason}
                  </Text>
                  <View class="flex-row items-center gap-2">
                    <Button
                      size="xs"
                      variant="outline"
                      testID="files.binary.reveal"
                      onPress={() => void handleRevealInFinder()}
                    >
                      <Icon icon={FolderOpen} size={13} class={iconClassFor(scheme, "default")} />
                      {tr("Reveal in Finder")}
                    </Button>
                    <Button
                      size="xs"
                      variant="secondary"
                      testID="files.binary.open"
                      onPress={() => void handleOpenExternal()}
                    >
                      <Icon icon={ExternalLink} size={13} class={iconClassFor(scheme, "default")} />
                      {tr("Open")}
                    </Button>
                  </View>
                </View>
              );
            }

            if (loaded.kind === "image" || (loaded.kind === "svg" && mode === "preview")) {
              const title = path().split("/").pop() || path();
              const meta =
                loaded.kind === "image"
                  ? `${loaded.mimeType} · ${formatBytes(loaded.totalBytes)}`
                  : "image/svg+xml";
              const openFullscreen = () =>
                lightbox.set({
                  src: loaded.dataUrl,
                  title,
                  meta,
                });
              return (
                <View class="flex-1 items-center justify-center p-3 gap-2">
                  <BaseButton
                    testID="files.image.fullscreen"
                    accessibilityLabel={tr("Open fullscreen image")}
                    class="flex-1 w-full items-center justify-center rounded-md border border-border bg-card p-2 hover:bg-muted"
                    onPress={openFullscreen}
                  >
                    <Image
                      testID="files.image"
                      accessibilityLabel={title}
                      src={loaded.dataUrl}
                      class="w-full h-full object-contain"
                      fadeDuration={0}
                    />
                  </BaseButton>
                  <View class="flex-row items-center justify-between w-full px-1">
                    <Text class="text-xs text-muted-foreground">{meta}</Text>
                    <Button size="xs" variant="ghost" onPress={openFullscreen}>
                      <Icon icon={Maximize2} size={12} class={iconClassFor(scheme, "muted")} />
                      {tr("Fullscreen")}
                    </Button>
                  </View>
                </View>
              );
            }

            if (loaded.kind === "pdf") {
              return (
                <WebView
                  {...offlineWebView}
                  zoomable
                  testID="files.pdf"
                  class="flex-1"
                  html={loaded.html}
                />
              );
            }

            if (loaded.kind === "html" && mode === "preview") {
              return (
                <WebView
                  {...offlineWebView}
                  testID="files.html"
                  class="flex-1"
                  javaScriptEnabled={false}
                  html={buildHtmlPreview(loaded.text)}
                />
              );
            }

            if (loaded.kind === "markdown" && mode === "preview") {
              return (
                <Scroll class="flex-1">
                  <View class="p-3">
                    <TextView
                      testID="files.markdown"
                      document={loaded.doc}
                      selectable
                      links="report"
                      class="w-full"
                      styles={markdownViewStyles(scheme)}
                      onLinkPress={(event) => {
                        const resolved = resolveStreamLink(event.url, props.project.workspace);
                        if (resolved.kind === "http") {
                          void openExternalUrl(resolved.url);
                        } else if (resolved.kind === "workspaceFile") {
                          void revealAndOpenTarget({
                            path: resolved.path,
                            line: resolved.line,
                            requestId: 0,
                          });
                        }
                      }}
                    />
                  </View>
                </Scroll>
              );
            }

            const editorText =
              loaded.kind === "code" ||
              loaded.kind === "markdown" ||
              loaded.kind === "html" ||
              loaded.kind === "svg"
                ? loaded.text
                : "";
            return (
              <Editor
                ref={(node) => {
                  editorRef = node;
                  const jumpLine = untracked(pendingJumpLine);
                  if (jumpLine) applyEditorLineJump(jumpLine);
                }}
                testID="files.editor"
                accessibilityLabel={tr("Read only · {0}", path())}
                class="flex-1"
                defaultValue={editorText}
                language={path().split("/").pop()}
                readOnly
                lineNumbers
                softWrap
                highlighting
              />
            );
          }}
        </ResizablePanel>
      </ResizablePanelGroup>
      {() => {
        const currentImage = lightbox();
        return currentImage ? (
          <StreamImageModal image={currentImage} close={() => lightbox.set(null)} />
        ) : null;
      }}
    </View>
  );
}
