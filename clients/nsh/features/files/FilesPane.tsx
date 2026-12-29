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
  type TreeRef,
} from "nsh/base";
import { MarkdownDocument } from "areal-nsh-native";
import { Icon } from "nsh-icon";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Copy,
  ExternalLink,
  FileDiff,
  FileText,
  Folder,
  FolderOpen,
  Maximize2,
  RefreshCw,
  Search,
  X,
} from "nsh-icon-lucide";
import { Badge, Button, Input, Tooltip } from "nsh-longbridge";
import { statusText, tr } from "../../shared/i18n";
import { iconClassFor, markdownViewStyles } from "../../ui-kit/design";
import { encodeBase64Bytes, formatBytes, previewToDataUrl } from "../chat/chatFormat";
import { copyToClipboard } from "../chat/copy";
import { fetchHostWorkspaceMedia } from "../chat/hostMedia";
import { offlineWebView } from "../chat/MermaidProvider";
import { StreamImageModal, type LightboxImage } from "../chat/StreamImageModal";
import { openExternalUrl } from "../surfaces/launch";
import type { Scope } from "../diff/workspace";
import {
  buildChangedTreeItems,
  buildGitStatusIndex,
  buildSearchTreeItems,
  classifyFileIcon,
  depthIndentClass,
  emptyGitStatusIndex,
  filesTr,
  gitFolderDotClass,
  gitStatusBadgeClass,
  isHiddenPath,
  sortAndFilterEntries,
  type GitStatusIndex,
} from "./explorerModel";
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
import {
  fileLimit,
  listFolder,
  readText,
  readWorkspaceStatus,
  searchWorkspace,
  type SearchEntry,
  type WorkspaceEntry,
} from "./workspace";

const MEDIA_LIMIT = 20 * 1024 * 1024;
const SEARCH_DEBOUNCE_MS = 150;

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

  // Explorer 治理状态：默认隐藏点文件、支持搜索过滤与 Git 变更过滤。
  const showHidden = signal(false);
  const changedOnly = signal(false);
  const gitAvailable = signal(false);
  const gitStatus = signal<GitStatusIndex>(emptyGitStatusIndex());
  const gitStatusError = signal("");
  const searchQuery = signal("");
  const searchResults = signal<SearchEntry[]>([]);
  const searchTruncated = signal(false);
  const searching = signal(false);
  const searchError = signal("");

  const rawFolders = new Map<string, WorkspaceEntry[]>();
  const dirSet = new Set<string>();
  const searchDirSet = new Set<string>();
  const sizes = new Map<string, number>();
  const loading = new Set<string>();
  let editorRef: EditorRef | undefined;
  let treeRef: TreeRef | undefined;
  let generation = 0;
  let searchSeq = 0;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  const selection = props.externalFileOps?.selection ?? { id: 0 };
  let mediaRead: AbortController | undefined;
  let disposed = false;
  let lastTargetRequestId = -1;

  cleanup(() => {
    generation++;
    searchSeq++;
    disposed = true;
    if (searchTimer !== undefined) clearTimeout(searchTimer);
    mediaRead?.abort();
  });

  const readTargetFile = (): StreamFileTarget | null | undefined =>
    typeof props.targetFile === "function" ? props.targetFile() : props.targetFile;

  const isSearching = () => searchQuery().trim().length > 0;

  function buildFolderChildren(parent: string, includeHidden: boolean): TreeItem[] {
    const sorted = sortAndFilterEntries(rawFolders.get(parent) ?? [], includeHidden);
    return sorted.map((entry) => {
      const id = parent ? parent + "/" + entry.name : entry.name;
      return entry.dir
        ? { id, label: entry.name, expandable: true, children: buildFolderChildren(id, includeHidden) }
        : { id, label: entry.name, expandable: false };
    });
  }

  function rebuildVisibleTree(autoExpandChanged = false) {
    const includeHidden = showHidden();
    const onlyChanged = changedOnly() && gitAvailable();
    if (isSearching()) {
      items.set(buildSearchTreeItems(searchResults(), includeHidden, onlyChanged, gitStatus()));
      return;
    }
    if (onlyChanged) {
      const built = buildChangedTreeItems(gitStatus().entries, includeHidden);
      items.set(built.items);
      if (autoExpandChanged) expanded.set(built.folderIds);
      return;
    }
    items.set(buildFolderChildren("", includeHidden));
  }

  async function loadGitStatus(currentGen = generation) {
    try {
      const status = await readWorkspaceStatus(props);
      if (disposed || currentGen !== generation) return;
      gitStatusError.set("");
      if (!status.available) {
        gitAvailable.set(false);
        gitStatus.set(emptyGitStatusIndex());
        if (changedOnly()) {
          changedOnly.set(false);
          rebuildVisibleTree();
        }
        return;
      }
      gitAvailable.set(true);
      gitStatus.set(buildGitStatusIndex(status.entries));
      if (changedOnly() || isSearching()) rebuildVisibleTree(changedOnly());
    } catch {
      if (disposed || currentGen !== generation) return;
      gitAvailable.set(false);
      gitStatus.set(emptyGitStatusIndex());
      if (changedOnly()) changedOnly.set(false);
      gitStatusError.set(filesTr("Git status unavailable"));
      rebuildVisibleTree();
    }
  }

  async function load(folder: string) {
    if (loading.has(folder) || rawFolders.has(folder)) return;
    const current = generation;
    loading.add(folder);
    pending.set(loading.size);
    try {
      const result = await listFolder(props, folder);
      if (disposed || current !== generation) return;
      treeError.set("");
      if (result.truncated) truncated.set(true);
      rawFolders.set(folder, result.entries);
      for (const entry of result.entries) {
        const id = folder ? folder + "/" + entry.name : entry.name;
        if (entry.dir) dirSet.add(id);
        else sizes.set(id, entry.size);
      }
      if (!isSearching() && !(changedOnly() && gitAvailable())) {
        items.set(buildFolderChildren("", showHidden()));
      }
    } catch {
      if (!disposed && current === generation) {
        treeError.set(tr("Could not list {0}. Refresh to retry.", folder || "/"));
      }
    } finally {
      if (!disposed && current === generation) {
        loading.delete(folder);
        pending.set(loading.size);
      }
    }
  }

  async function executeSearch(raw: string, seq: number, currentGen: number) {
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
      const result = await searchWorkspace(props, trimmed);
      if (disposed || seq !== searchSeq || currentGen !== generation) return;
      searchDirSet.clear();
      for (const entry of result.entries) {
        if (entry.dir) searchDirSet.add(entry.path);
      }
      searchError.set("");
      searchResults.set(result.entries);
      searchTruncated.set(result.truncated);
      searching.set(false);
      rebuildVisibleTree();
    } catch {
      if (disposed || seq !== searchSeq || currentGen !== generation) return;
      searchResults.set([]);
      searchTruncated.set(false);
      searching.set(false);
      searchError.set(filesTr("Could not search files. Try again."));
      items.set([]);
    }
  }

  function handleSearchChange(nextValue: string, immediate = false) {
    searchQuery.set(nextValue);
    if (searchTimer !== undefined) {
      clearTimeout(searchTimer);
      searchTimer = undefined;
    }
    const seq = ++searchSeq;
    const currentGen = generation;
    const trimmed = nextValue.trim();
    if (!trimmed) {
      searchDirSet.clear();
      searchResults.set([]);
      searchTruncated.set(false);
      searchError.set("");
      searching.set(false);
      rebuildVisibleTree();
      return;
    }
    searchError.set("");
    searching.set(true);
    if (immediate) {
      void executeSearch(trimmed, seq, currentGen);
      return;
    }
    searchTimer = setTimeout(() => {
      searchTimer = undefined;
      void executeSearch(trimmed, seq, currentGen);
    }, SEARCH_DEBOUNCE_MS);
  }

  function applyEditorLineJump(line: number | undefined) {
    if (!line || !editorRef) return;
    editorRef.goToLine(Math.max(0, line - 1));
    pendingJumpLine.set(undefined);
  }

  async function openFile(
    id: string,
    line?: number,
    allowUnknownSize = false,
    current = ++selection.id,
  ) {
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

  async function expandFolderPath(folderPath: string) {
    const currentGen = generation;
    const parts = folderPath.split("/");
    const chain: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      chain.push(parts.slice(0, i + 1).join("/"));
    }
    await load("");
    for (const dir of chain) {
      if (disposed || currentGen !== generation) return;
      await load(dir);
    }
    if (disposed || currentGen !== generation) return;
    expanded.set(Array.from(new Set([...expanded(), ...chain])));
    selected.set(folderPath);
    treeRef?.revealItem(folderPath);
  }

  function handleTreeSelection(id: string) {
    if (!id) return;
    if (isSearching()) {
      if (searchDirSet.has(id)) {
        handleSearchChange("");
        void expandFolderPath(id);
        return;
      }
      void openFile(id, undefined, true);
      return;
    }
    if (changedOnly() && gitAvailable()) {
      if (gitStatus().folderStatus.has(id) && !gitStatus().fileStatus.has(id)) {
        selected.set(id);
        return;
      }
      void openFile(id, undefined, true);
      return;
    }
    if (dirSet.has(id)) {
      selected.set(id);
      return;
    }
    void openFile(id);
  }

  async function revealAndOpenTarget(target: StreamFileTarget) {
    const seq =
      props.externalFileOps?.selection && target.requestId ? target.requestId : ++selection.id;
    if (disposed || seq !== selection.id) return;
    mediaRead?.abort();
    const normalized = normalizeWorkspacePath(target.path, props.project.workspace);
    if (!normalized.ok) {
      message.set(tr("Blocked path: {0}", normalized.reason));
      return;
    }
    const relPath = normalized.path;
    const currentGen = generation;

    // 从对话流定位文件时，确保隐藏/过滤状态不会遮挡目标节点。
    if (isSearching()) handleSearchChange("");
    if (isHiddenPath(relPath) && !showHidden()) showHidden.set(true);
    if (changedOnly() && !gitStatus().fileStatus.has(relPath)) changedOnly.set(false);

    const parts = relPath.split("/");
    const ancestors: string[] = [];
    for (let i = 0; i < parts.length - 1; i++) {
      ancestors.push(parts.slice(0, i + 1).join("/"));
    }

    await load("");
    for (const folder of ancestors) {
      if (disposed || seq !== selection.id || currentGen !== generation) return;
      await load(folder);
    }
    if (disposed || seq !== selection.id || currentGen !== generation) return;
    rebuildVisibleTree();
    if (ancestors.length > 0) {
      expanded.set(Array.from(new Set([...expanded(), ...ancestors])));
    }
    await openFile(relPath, target.line, true, seq);
    if (!disposed && seq === selection.id) treeRef?.revealItem(relPath);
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
    actionStatus.set(
      result.ok
        ? result.revealed
          ? tr("Revealed in Finder")
          : tr("Opened externally")
        : statusText(result.reason),
    );
  }

  function toggleHidden() {
    showHidden.set(!showHidden());
    rebuildVisibleTree(changedOnly());
  }

  function toggleChangedOnly() {
    if (!gitAvailable()) return;
    const next = !changedOnly();
    changedOnly.set(next);
    rebuildVisibleTree(next);
  }

  function collapseAll() {
    expanded.set([]);
  }

  function refresh() {
    generation++;
    selection.id++;
    searchSeq++;
    if (searchTimer !== undefined) {
      clearTimeout(searchTimer);
      searchTimer = undefined;
    }
    mediaRead?.abort();
    loading.clear();
    rawFolders.clear();
    dirSet.clear();
    searchDirSet.clear();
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
    gitStatusError.set("");
    searchError.set("");
    searchResults.set([]);
    searchTruncated.set(false);
    searching.set(false);
    truncated.set(false);
    const activeQuery = searchQuery().trim();
    void load("");
    void loadGitStatus(generation);
    if (activeQuery) {
      searching.set(true);
      void executeSearch(activeQuery, ++searchSeq, generation);
    }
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
    if (!disposed) void loadGitStatus(generation);
  });

  const hasToggleMode = () => {
    const loaded = content();
    return loaded?.kind === "markdown" || loaded?.kind === "html" || loaded?.kind === "svg";
  };

  return (
    <View testID="files.pane" class="flex-1 min-w-0 min-h-0 bg-background">
      <View class="flex-row items-center px-2.5 h-9 gap-1.5 border-b border-border bg-sidebar">
        <Text class="flex-1 text-sm font-semibold text-foreground">{tr("Files")}</Text>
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
        testID="files.split"
        axis="horizontal"
        class="flex-1 min-h-0 min-w-0"
        handleAccessibilityLabel={filesTr("Resize file explorer")}
        handleClass="w-px bg-border group-hover:bg-ring group-active:bg-ring"
      >
        <ResizablePanel
          testID="files.explorerPanel"
          size={230}
          minSize={180}
          maxSize={340}
          class="min-w-0 min-h-0 bg-sidebar"
        >
          <View class="px-2 py-1.5 gap-1.5 border-b border-border">
            <View class="flex-row items-center gap-1">
              <View class="flex-1 min-w-0 flex-row items-center gap-1 rounded-sm border border-input bg-background px-1.5">
                <Icon icon={Search} size={12} class={iconClassFor(colorScheme(), "muted")} />
                <Input
                  testID="files.search"
                  size="xs"
                  variant="unstyled"
                  role="search"
                  class="flex-1 min-w-0 text-xs text-foreground"
                  value={searchQuery()}
                  placeholder={filesTr("Filter files…")}
                  accessibilityLabel={filesTr("Filter workspace files")}
                  onChange={(e) => handleSearchChange(e.value)}
                  onSubmit={(e) => handleSearchChange(e.value, true)}
                />
                {() =>
                  searchQuery() ? (
                    <Button
                      variant="ghost"
                      iconOnly
                      size="xs"
                      testID="files.search.clear"
                      accessibilityLabel={filesTr("Clear file filter")}
                      onPress={() => handleSearchChange("")}
                    >
                      <Icon icon={X} size={11} class={iconClassFor(colorScheme(), "muted")} />
                    </Button>
                  ) : null
                }
              </View>
            </View>

            <View class="flex-row items-center justify-between gap-1">
              <View class="flex-row items-center gap-0.5">
                {() =>
                  gitAvailable() ? (
                    <Button
                      size="xs"
                      variant={changedOnly() ? "secondary" : "ghost"}
                      selected={changedOnly()}
                      testID="files.filter.changed"
                      accessibilityLabel={filesTr("Show changed files only")}
                      tooltip={<Tooltip>{filesTr("Show changed files only")}</Tooltip>}
                      onPress={toggleChangedOnly}
                    >
                      <Icon icon={FileDiff} size={12} class={iconClassFor(colorScheme(), "muted")} />
                      {filesTr("Changed")}
                    </Button>
                  ) : null
                }
                <Button
                  size="xs"
                  variant={showHidden() ? "secondary" : "ghost"}
                  selected={showHidden()}
                  labelClass="font-mono"
                  testID="files.filter.hidden"
                  accessibilityLabel={
                    showHidden()
                      ? filesTr("Hide hidden dotfiles")
                      : filesTr("Show hidden dotfiles")
                  }
                  tooltip={
                    <Tooltip>
                      {showHidden()
                        ? filesTr("Hide hidden dotfiles")
                        : filesTr("Show hidden dotfiles")}
                    </Tooltip>
                  }
                  onPress={toggleHidden}
                >
                  .*
                </Button>
              </View>
              <View class="flex-row items-center gap-0.5">
                <Button
                  variant="ghost"
                  iconOnly
                  size="xs"
                  testID="files.collapseAll"
                  disabled={expanded().length === 0 || isSearching()}
                  accessibilityLabel={filesTr("Collapse all folders")}
                  tooltip={<Tooltip>{filesTr("Collapse all folders")}</Tooltip>}
                  onPress={collapseAll}
                >
                  <Icon
                    icon={ChevronsDownUp}
                    size={13}
                    class={iconClassFor(colorScheme(), "muted")}
                  />
                </Button>
                <Button
                  variant="ghost"
                  iconOnly
                  size="xs"
                  testID="files.refresh"
                  onPress={refresh}
                  accessibilityLabel={tr("Refresh")}
                  tooltip={<Tooltip>{tr("Refresh")}</Tooltip>}
                >
                  <Icon icon={RefreshCw} size={13} class={iconClassFor(colorScheme(), "muted")} />
                </Button>
              </View>
            </View>
          </View>

          <Tree
            ref={(node) => {
              treeRef = node;
            }}
            testID="files.tree"
            accessibilityLabel={tr("Files")}
            reveal
            class="flex-1 min-h-0"
            listClass="py-1"
            items={items()}
            expanded={expanded()}
            selected={selected()}
            onExpandedChange={(e) => expanded.set(e.expanded)}
            onExpand={(e) => {
              if (!isSearching() && !(changedOnly() && gitAvailable())) void load(e.id);
            }}
            onSelectedChange={(e) => handleTreeSelection(e.selected)}
            onAction={(e) => {
              if (path() !== e.id || message()) handleTreeSelection(e.id);
            }}
            itemClass="hover:bg-nav-hover selected:bg-nav-selected focus-visible:border-ring focus-visible:border rounded-sm mx-1"
            renderItem={(entry) => {
              const hiddenRow = isHiddenPath(entry.id);
              const searchMode = isSearching();
              const isDir = entry.folder || (searchMode && searchDirSet.has(entry.id));
              const isOpen = () => expanded().includes(entry.id);
              const fileMeta = isDir ? null : classifyFileIcon(entry.id);
              const fileGit = () => (isDir ? undefined : gitStatus().fileStatus.get(entry.id));
              const folderGit = () => (isDir ? gitStatus().folderStatus.get(entry.id) : undefined);
              const slash = entry.id.lastIndexOf("/");
              const displayName = searchMode && slash >= 0 ? entry.id.slice(slash + 1) : entry.label;
              const parentDir = searchMode && slash >= 0 ? entry.id.slice(0, slash) : "";

              return (
                <View
                  class={
                    "flex-row items-center h-6.5 pr-2 gap-1.5 min-w-0 " +
                    depthIndentClass(searchMode ? 0 : entry.depth)
                  }
                >
                  {isDir && !searchMode ? (
                    <Icon
                      icon={isOpen() ? ChevronDown : ChevronRight}
                      size={12}
                      class={iconClassFor(colorScheme(), "muted")}
                    />
                  ) : !searchMode ? (
                    <View class="w-3 shrink-0" />
                  ) : null}
                  {isDir ? (
                    <Icon
                      icon={isOpen() ? FolderOpen : Folder}
                      size={14}
                      class={hiddenRow ? "text-muted-foreground opacity-70" : "text-muted-foreground"}
                    />
                  ) : (
                    <Icon
                      icon={fileMeta!.icon}
                      size={14}
                      class={hiddenRow ? "text-muted-foreground opacity-70" : fileMeta!.toneClass}
                    />
                  )}
                  <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                    <Text
                      class={
                        "text-xs truncate " +
                        (hiddenRow ? "text-muted-foreground" : "text-foreground")
                      }
                    >
                      {displayName}
                    </Text>
                    {parentDir ? (
                      <Text class="text-xs text-muted-foreground truncate flex-1">
                        {parentDir}
                      </Text>
                    ) : null}
                  </View>
                  {() => {
                    const code = fileGit();
                    if (code) {
                      return (
                        <Text
                          class={
                            "text-xs font-mono font-semibold shrink-0 " + gitStatusBadgeClass(code)
                          }
                        >
                          {code}
                        </Text>
                      );
                    }
                    const dirCode = folderGit();
                    if (dirCode) {
                      return (
                        <View
                          class={"size-1.5 rounded-full shrink-0 " + gitFolderDotClass(dirCode)}
                        />
                      );
                    }
                    return null;
                  }}
                </View>
              );
            }}
          />

          {() => {
            const info =
              treeError() ||
              searchError() ||
              (searching()
                ? filesTr("Searching…")
                : pending()
                  ? tr("Loading…")
                  : isSearching()
                    ? !items().length
                      ? filesTr("No matching files")
                      : searchTruncated()
                        ? filesTr("Showing up to 500 matches")
                        : ""
                    : changedOnly() && gitAvailable() && !items().length
                      ? filesTr("No changed files")
                      : !items().length ||
                          (expanded().includes(selected()) &&
                            rawFolders.get(selected()) !== undefined &&
                            sortAndFilterEntries(rawFolders.get(selected())!, showHidden())
                              .length === 0)
                        ? tr("Empty folder")
                        : truncated()
                          ? tr("Showing up to 1,000 entries per folder")
                          : "");
            return info ? (
              <Text role="status" class="text-xs text-muted-foreground px-2.5 py-1.5 border-t border-border">
                {info}
              </Text>
            ) : null;
          }}
          {() =>
            gitStatusError() ? (
              <Text
                testID="files.gitStatusError"
                role="status"
                class="text-xs text-warning px-2.5 py-1 border-t border-border"
              >
                {gitStatusError()}
              </Text>
            ) : null
          }
        </ResizablePanel>

        <ResizablePanel
          testID="files.previewPanel"
          minSize={240}
          class="min-w-0 min-h-0 bg-background"
        >
          {() => {
            const currentPath = path();
            if (!currentPath) return null;
            const fileMeta = classifyFileIcon(currentPath);
            const currentGit = gitStatus().fileStatus.get(currentPath);
            return (
              <View
                testID="files.breadcrumb"
                class="flex-row items-center px-2.5 h-9 gap-1.5 border-b border-border bg-surface"
              >
                <Icon icon={fileMeta.icon} size={14} class={fileMeta.toneClass} />
                <Text
                  testID="files.currentPath"
                  class="flex-1 min-w-0 text-xs font-medium text-foreground truncate"
                >
                  {currentPath}
                </Text>
                {currentGit ? (
                  <Text
                    testID="files.currentGitStatus"
                    class={"text-xs font-mono font-semibold shrink-0 " + gitStatusBadgeClass(currentGit)}
                  >
                    {currentGit}
                  </Text>
                ) : null}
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
                <View class="flex-row items-center gap-0.5 shrink-0">
                  <Button
                    size="xs"
                    variant="ghost"
                    iconOnly
                    testID="files.copy"
                    accessibilityLabel={copied() || tr("Copy path")}
                    tooltip={<Tooltip>{copied() || tr("Copy path")}</Tooltip>}
                    onPress={async () => {
                      const current = selection.id;
                      const result = await copyToClipboard(path());
                      if (!disposed && current === selection.id) copied.set(statusText(result.label));
                    }}
                  >
                    <Icon
                      icon={copied() ? Check : Copy}
                      size={13}
                      class={iconClassFor(colorScheme(), "muted")}
                    />
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    iconOnly
                    testID="files.reveal"
                    accessibilityLabel={tr("Reveal in Finder")}
                    tooltip={<Tooltip>{tr("Reveal in Finder")}</Tooltip>}
                    onPress={() => void handleRevealInFinder()}
                  >
                    <Icon icon={FolderOpen} size={13} class={iconClassFor(colorScheme(), "muted")} />
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    iconOnly
                    testID="files.openExternal"
                    accessibilityLabel={tr("Open in default app")}
                    tooltip={<Tooltip>{tr("Open in default app")}</Tooltip>}
                    onPress={() => void handleOpenExternal()}
                  >
                    <Icon
                      icon={ExternalLink}
                      size={13}
                      class={iconClassFor(colorScheme(), "muted")}
                    />
                  </Button>
                </View>
              </View>
            );
          }}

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
              if (message()) {
                return (
                  <Text
                    testID={message() === tr("Loading…") ? "files.loading" : "files.error"}
                    role="status"
                    class="text-xs text-muted-foreground p-3"
                  >
                    {message()}
                  </Text>
                );
              }
              return (
                <View
                  testID="files.emptyPreview"
                  class="flex-1 items-center justify-center p-6 gap-2"
                >
                  <Icon icon={FileText} size={22} class={iconClassFor(scheme, "muted")} />
                  <Text class="text-sm font-medium text-foreground">
                    {filesTr("Select a file to preview")}
                  </Text>
                  <Text class="text-xs text-muted-foreground text-center">
                    {filesTr("Choose a file from the explorer or click a file link in chat.")}
                  </Text>
                </View>
              );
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
                      <Icon
                        icon={ExternalLink}
                        size={13}
                        class={iconClassFor(scheme, "default")}
                      />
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
