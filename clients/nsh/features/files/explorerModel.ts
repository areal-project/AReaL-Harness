import {
  File,
  FileArchive,
  FileBraces,
  FileCode,
  FileCog,
  FileImage,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileType,
} from "nsh-icon-lucide";
import type { TreeItem } from "nsh/base";
import { uiLocale } from "../../shared/i18n";
import type { GitFileStatus, GitStatusEntry, SearchEntry, WorkspaceEntry } from "./workspace";

const explorerZhCN = {
  "Resize file explorer": "调整文件浏览器宽度",
  "Filter files…": "筛选文件…",
  "Filter workspace files": "筛选工作区文件",
  "Clear file filter": "清空文件筛选",
  "Show changed files only": "仅显示已更改文件",
  "Changed": "更改",
  "Show hidden dotfiles": "显示隐藏文件（.*）",
  "Hide hidden dotfiles": "隐藏点文件（.*）",
  "Collapse all folders": "收起全部文件夹",
  "Searching…": "正在搜索…",
  "Use at most 256 characters": "搜索内容最多 256 个字符",
  "No matching files": "没有匹配的文件",
  "No changed files": "暂无更改的文件",
  "Showing up to 500 matches": "最多显示 500 条匹配结果",
  "Could not search files. Try again.": "搜索文件失败，请重试。",
  "Git status unavailable": "Git 状态暂不可用",
  "Select a file to preview": "选择文件以预览",
  "Choose a file from the explorer or click a file link in chat.": "在左侧文件树中选择文件，或在对话中点击文件链接。",
  "Hidden files are hidden by default": "默认隐藏以点开头的文件",
} as const;

export function filesTr(key: keyof typeof explorerZhCN): string {
  return uiLocale() === "zh-CN" ? explorerZhCN[key] : key;
}

const naturalSort = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

export function isHiddenName(name: string): boolean {
  return name.startsWith(".");
}

export function isHiddenPath(relPath: string): boolean {
  return relPath.split("/").some((segment) => segment.startsWith("."));
}

/**
 * 过滤并排序目录项：默认隐藏点文件；开启显示点文件时，正常目录与文件始终排在前面，点文件排在后面。
 */
export function sortAndFilterEntries(
  entries: readonly WorkspaceEntry[],
  showHidden: boolean,
): WorkspaceEntry[] {
  const filtered = showHidden
    ? [...entries]
    : entries.filter((entry) => !(entry.hidden || isHiddenName(entry.name)));

  return filtered.sort((a, b) => {
    const aHidden = a.hidden || isHiddenName(a.name);
    const bHidden = b.hidden || isHiddenName(b.name);
    if (aHidden !== bHidden) return aHidden ? 1 : -1;
    if (a.dir !== b.dir) return a.dir ? -1 : 1;
    return naturalSort(a.name, b.name);
  });
}

const STATUS_PRIORITY: Record<GitFileStatus, number> = {
  C: 6,
  D: 5,
  M: 4,
  R: 3,
  A: 2,
  U: 1,
};

export type GitStatusIndex = {
  fileStatus: Map<string, GitFileStatus>;
  folderStatus: Map<string, GitFileStatus>;
  entries: GitStatusEntry[];
};

export function emptyGitStatusIndex(): GitStatusIndex {
  return {
    fileStatus: new Map(),
    folderStatus: new Map(),
    entries: [],
  };
}

export function buildGitStatusIndex(entries: readonly GitStatusEntry[]): GitStatusIndex {
  const fileStatus = new Map<string, GitFileStatus>();
  const folderStatus = new Map<string, GitFileStatus>();
  for (const entry of entries) {
    fileStatus.set(entry.path, entry.status);
    const parts = entry.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join("/");
      const prev = folderStatus.get(ancestor);
      if (!prev || STATUS_PRIORITY[entry.status] > STATUS_PRIORITY[prev]) {
        folderStatus.set(ancestor, entry.status);
      }
    }
  }
  return { fileStatus, folderStatus, entries: [...entries] };
}

export function gitStatusBadgeClass(status: GitFileStatus): string {
  switch (status) {
    case "M":
      return "text-warning";
    case "A":
    case "U":
      return "text-success";
    case "D":
    case "C":
      return "text-destructive";
    case "R":
      return "text-ring";
  }
}

export function gitFolderDotClass(status: GitFileStatus): string {
  switch (status) {
    case "M":
      return "bg-warning";
    case "A":
    case "U":
      return "bg-success";
    case "D":
    case "C":
      return "bg-destructive";
    case "R":
      return "bg-ring";
  }
}

type ChangedNode = {
  id: string;
  name: string;
  dir: boolean;
  children: Map<string, ChangedNode>;
};

/** 从 Git 变更路径直接构造嵌套树，保证仅看变更模式无需先逐级手动展开目录。 */
export function buildChangedTreeItems(
  entries: readonly GitStatusEntry[],
  showHidden: boolean,
): { items: TreeItem[]; folderIds: string[] } {
  const root = new Map<string, ChangedNode>();
  const folderIds = new Set<string>();

  for (const entry of entries) {
    if (!showHidden && isHiddenPath(entry.path)) continue;
    const parts = entry.path.split("/");
    let level = root;
    for (let i = 0; i < parts.length; i++) {
      const name = parts[i];
      const id = parts.slice(0, i + 1).join("/");
      const dir = i < parts.length - 1;
      let node = level.get(name);
      if (!node) {
        node = { id, name, dir, children: new Map() };
        level.set(name, node);
      } else if (dir) {
        node.dir = true;
      }
      if (dir) folderIds.add(id);
      level = node.children;
    }
  }

  function toTreeItems(map: Map<string, ChangedNode>): TreeItem[] {
    const sorted = [...map.values()].sort((a, b) => {
      const aHidden = isHiddenName(a.name);
      const bHidden = isHiddenName(b.name);
      if (aHidden !== bHidden) return aHidden ? 1 : -1;
      if (a.dir !== b.dir) return a.dir ? -1 : 1;
      return naturalSort(a.name, b.name);
    });
    return sorted.map((node) =>
      node.dir
        ? { id: node.id, label: node.name, expandable: true, children: toTreeItems(node.children) }
        : { id: node.id, label: node.name, expandable: false },
    );
  }

  return { items: toTreeItems(root), folderIds: [...folderIds] };
}

export function buildSearchTreeItems(
  entries: readonly SearchEntry[],
  showHidden: boolean,
  changedOnly: boolean,
  gitStatus: GitStatusIndex,
): TreeItem[] {
  const filtered = entries.filter((entry) => {
    if (!showHidden && isHiddenPath(entry.path)) return false;
    if (changedOnly) {
      return entry.dir
        ? gitStatus.folderStatus.has(entry.path)
        : gitStatus.fileStatus.has(entry.path);
    }
    return true;
  });

  filtered.sort((a, b) => {
    const aHidden = isHiddenPath(a.path);
    const bHidden = isHiddenPath(b.path);
    if (aHidden !== bHidden) return aHidden ? 1 : -1;
    if (a.dir !== b.dir) return a.dir ? -1 : 1;
    return naturalSort(a.path, b.path);
  });

  return filtered.map((entry) => ({
    id: entry.path,
    label: entry.path,
    expandable: false,
  }));
}

const CODE_EXTS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "rs",
  "py",
  "go",
  "java",
  "kt",
  "swift",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "rb",
  "php",
  "sql",
  "css",
  "scss",
  "less",
  "html",
  "htm",
  "xml",
  "vue",
  "svelte",
  "graphql",
  "gql",
  "proto",
]);
const JSON_EXTS = new Set(["json", "jsonc", "json5"]);
const CONFIG_EXTS = new Set([
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "env",
  "lock",
  "properties",
  "editorconfig",
  "gitignore",
  "npmrc",
  "nvmrc",
]);
const MARKDOWN_EXTS = new Set(["md", "mdx", "markdown", "txt", "rst"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp", "avif"]);
const SHEET_EXTS = new Set(["csv", "tsv", "xlsx", "xls", "numbers"]);
const SHELL_EXTS = new Set(["sh", "bash", "zsh", "fish", "command", "ps1", "bat"]);
const ARCHIVE_EXTS = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "dmg", "pkg"]);

export function classifyFileIcon(path: string): { icon: string; toneClass: string } {
  const base = (path.split("/").pop() ?? "").toLowerCase();
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 && dot < base.length - 1 ? base.slice(dot + 1) : "";

  if (CODE_EXTS.has(ext)) return { icon: FileCode, toneClass: "text-ring" };
  if (JSON_EXTS.has(ext)) return { icon: FileBraces, toneClass: "text-warning" };
  if (CONFIG_EXTS.has(ext) || base === "makefile" || base === "dockerfile" || base.startsWith(".env"))
    return { icon: FileCog, toneClass: "text-muted-foreground" };
  if (MARKDOWN_EXTS.has(ext)) return { icon: FileText, toneClass: "text-foreground" };
  if (IMAGE_EXTS.has(ext)) return { icon: FileImage, toneClass: "text-success" };
  if (ext === "pdf") return { icon: FileType, toneClass: "text-destructive" };
  if (SHEET_EXTS.has(ext)) return { icon: FileSpreadsheet, toneClass: "text-success" };
  if (SHELL_EXTS.has(ext)) return { icon: FileTerminal, toneClass: "text-muted-foreground" };
  if (ARCHIVE_EXTS.has(ext)) return { icon: FileArchive, toneClass: "text-muted-foreground" };
  return { icon: File, toneClass: "text-muted-foreground" };
}

const DEPTH_INDENT_CLASSES = [
  "pl-2",
  "pl-5",
  "pl-8",
  "pl-11",
  "pl-14",
  "pl-16",
  "pl-20",
  "pl-24",
  "pl-28",
  "pl-32",
] as const;

export function depthIndentClass(depth: number): string {
  const clamped = Math.min(Math.max(depth, 0), DEPTH_INDENT_CLASSES.length - 1);
  return DEPTH_INDENT_CLASSES[clamped];
}
