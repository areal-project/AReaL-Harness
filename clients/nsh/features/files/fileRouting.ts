import { lstat, type Stats } from "fs/promises";
import { FileDialog, openPath, revealPath } from "nsh/desktop";
import { validateHttpUrl } from "../surfaces/launch";

export type StreamFileTarget = {
  path: string;
  line?: number;
  requestId: number;
};

export type StreamReviewTarget = {
  turnId?: string;
  path?: string;
  requestId: number;
};

export type FilePreviewKind =
  | "code"
  | "markdown"
  | "image"
  | "svg"
  | "pdf"
  | "html"
  | "external";

export type ResolvedStreamLink =
  | { kind: "http"; url: string }
  | { kind: "anchor"; anchor: string }
  | { kind: "workspaceFile"; path: string; line?: number; previewKind: FilePreviewKind }
  | { kind: "blocked"; reason: string };

export type ExternalFileOps = {
  selection?: { id: number };
  resolveRoot?: () => Promise<string>;
  current?: () => boolean;
  inspect?: (path: string) => Promise<Pick<Stats, "mode" | "isSymbolicLink" | "isFile" | "isDirectory">>;
  pickRoot?: (root: string) => Promise<string | null>;
  openPath?: (absPath: string) => Promise<void>;
  revealPath?: (absPath: string) => Promise<void>;
};

const MAX_LINE_NUMBER = 1_000_000;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

const HOST_IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const MARKDOWN_EXTS = new Set(["md", "mdx", "markdown"]);
const HTML_EXTS = new Set(["html", "htm"]);
const EXTERNAL_ONLY_EXTS = new Set([
  "docx",
  "doc",
  "xlsx",
  "xls",
  "pptx",
  "ppt",
  "pages",
  "numbers",
  "key",
  "zip",
  "tar",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "7z",
  "rar",
  "dmg",
  "pkg",
  "mp4",
  "mov",
  "mkv",
  "avi",
  "webm",
  "mp3",
  "wav",
  "flac",
  "m4a",
  "ogg",
  "aac",
  "exe",
  "app",
  "psd",
  "ai",
  "sketch",
  "fig",
  "sqlite",
  "db",
  "wasm",
]);

function fileExtension(path: string): string {
  const base = path.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

/** 按扩展名将工作区文件路由到对应的右侧预览模式或系统外部打开。 */
export function classifyFilePreview(path: string): FilePreviewKind {
  const ext = fileExtension(path);
  if (HOST_IMAGE_EXTS.has(ext)) return "image";
  if (ext === "svg") return "svg";
  if (ext === "pdf") return "pdf";
  if (MARKDOWN_EXTS.has(ext)) return "markdown";
  if (HTML_EXTS.has(ext)) return "html";
  if (EXTERNAL_ONLY_EXTS.has(ext)) return "external";
  return "code";
}

/** 提取尾部的 `:line` / `:line:col` / `#L123` / `#L123-L140` 行号锚点。 */
export function parseLineAnchor(raw: string): { path: string; line?: number } {
  const hashMatch = /^(.*)#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i.exec(raw);
  if (hashMatch && hashMatch[1]) {
    const parsed = Number(hashMatch[2]);
    if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= MAX_LINE_NUMBER) {
      return { path: hashMatch[1], line: parsed };
    }
  }
  const colonLineCol = /^(.*?):(\d+):(\d+)$/.exec(raw);
  if (colonLineCol && colonLineCol[1] && !colonLineCol[1].endsWith(":")) {
    const parsed = Number(colonLineCol[2]);
    if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= MAX_LINE_NUMBER) {
      return { path: colonLineCol[1], line: parsed };
    }
  }
  const colonMatch = /^(.*):(\d+)$/.exec(raw);
  if (colonMatch && colonMatch[1] && !colonMatch[1].endsWith(":")) {
    const parsed = Number(colonMatch[2]);
    if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= MAX_LINE_NUMBER) {
      return { path: colonMatch[1], line: parsed };
    }
  }
  return { path: raw };
}

function normalizePosixAbsolute(absPath: string): string {
  const stack: string[] = [];
  for (const part of absPath.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return "/" + stack.join("/");
}

/**
 * 将相对或工作区内绝对路径归一化为安全的工作区相对路径；
 * 严格拒绝控制字符、空字节、`..` 越界遍历及指向工作区之外的绝对路径。
 */
export function normalizeWorkspacePath(
  rawPath: string,
  workspaceRoot?: string,
  encoded = false,
): { ok: true; path: string } | { ok: false; reason: string } {
  if (!rawPath || CONTROL_CHAR_RE.test(rawPath)) {
    return { ok: false, reason: "Invalid file path" };
  }
  let candidate = rawPath;
  if (!candidate) return { ok: false, reason: "Empty file path" };

  if (candidate.startsWith("workspace://")) {
    // 兼容工具回执中的 workspace://repo/<rel> 形态。
    const stripped = candidate.replace(/^workspace:\/\/[^/]+\//, "");
    if (!stripped || stripped === candidate) {
      return { ok: false, reason: "Invalid workspace URI" };
    }
    candidate = stripped;
    encoded = true;
  } else if (/^file:\/\//i.test(candidate)) {
    let parsedFileUrl: URL;
    try {
      parsedFileUrl = new URL(candidate);
    } catch {
      return { ok: false, reason: "Invalid file URL" };
    }
    if (parsedFileUrl.hostname && parsedFileUrl.hostname.toLowerCase() !== "localhost") {
      return { ok: false, reason: "Remote file URLs are not allowed" };
    }
    candidate = parsedFileUrl.pathname;
    encoded = true;
  } else if (SCHEME_RE.test(candidate)) {
    return { ok: false, reason: "Unsupported link scheme" };
  }

  let decoded: string;
  try {
    decoded = encoded ? decodeURIComponent(candidate) : candidate;
  } catch {
    return { ok: false, reason: "Malformed percent encoding in path" };
  }
  if (!decoded || SCHEME_RE.test(decoded) || CONTROL_CHAR_RE.test(decoded) || decoded.includes("\0")) {
    return { ok: false, reason: "Invalid control characters in path" };
  }

  const normalizedSlashes = decoded.replace(/\\/g, "/");
  if (normalizedSlashes.startsWith("/")) {
    const trimmedRoot = workspaceRoot?.trim().replace(/\\/g, "/");
    if (!trimmedRoot || !trimmedRoot.startsWith("/") || CONTROL_CHAR_RE.test(trimmedRoot)) {
      return { ok: false, reason: "Path is outside the workspace" };
    }
    const cleanRoot = normalizePosixAbsolute(trimmedRoot);
    const cleanTarget = normalizePosixAbsolute(normalizedSlashes);
    if (cleanRoot === "/" || !cleanTarget.startsWith(cleanRoot + "/")) {
      return { ok: false, reason: "Path is outside the workspace" };
    }
    const rel = cleanTarget.slice(cleanRoot.length + 1);
    if (!rel) return { ok: false, reason: "Path points to workspace root" };
    return { ok: true, path: rel };
  }

  const stack: string[] = [];
  for (const seg of normalizedSlashes.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) {
        return { ok: false, reason: "Path traversal outside workspace is not allowed" };
      }
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  if (stack.length === 0) {
    return { ok: false, reason: "Empty relative path" };
  }
  return { ok: true, path: stack.join("/") };
}

/** 统一解析对话流 Markdown 链接，分流外部 HTTP(S)、文内锚点、工作区文件与被拦截路径。 */
export function resolveStreamLink(rawUrl: string, workspaceRoot?: string): ResolvedStreamLink {
  if (!rawUrl || CONTROL_CHAR_RE.test(rawUrl) || rawUrl !== rawUrl.trim()) {
    return { kind: "blocked", reason: "Invalid link format" };
  }
  if (/^https?:\/\//i.test(rawUrl)) {
    const checked = validateHttpUrl(rawUrl);
    return checked.ok
      ? { kind: "http", url: checked.url }
      : { kind: "blocked", reason: checked.reason };
  }
  if (rawUrl.startsWith("#")) {
    return { kind: "anchor", anchor: rawUrl.slice(1) };
  }
  const { path: rawPath, line } = parseLineAnchor(rawUrl);
  // 根目录文件的行号与 URI 方案有歧义，仅允许带扩展名的文件使用此缩写。
  if (SCHEME_RE.test(rawUrl) && !/^(?:file|workspace):\/\//i.test(rawUrl) &&
      !(line && /^[^:/]+\.[a-z0-9]+$/i.test(rawPath))) {
    return { kind: "blocked", reason: "Unsupported link scheme" };
  }
  const normalized = normalizeWorkspacePath(rawPath, workspaceRoot, true);
  if (!normalized.ok) {
    return { kind: "blocked", reason: normalized.reason };
  }
  return {
    kind: "workspaceFile",
    path: normalized.path,
    line,
    previewKind: classifyFilePreview(normalized.path),
  };
}

/** 从受限的工作区相对路径与根目录拼出绝对路径，仅在根目录存在且路径未越界时返回。 */
export function resolveAbsoluteWorkspacePath(
  relPath: string,
  workspaceRoot?: string,
): string | null {
  const trimmedRoot = workspaceRoot?.trim().replace(/\\/g, "/");
  if (!trimmedRoot || !trimmedRoot.startsWith("/") || CONTROL_CHAR_RE.test(trimmedRoot)) {
    return null;
  }
  const normalized = normalizeWorkspacePath(relPath, trimmedRoot);
  if (!normalized.ok) return null;
  const cleanRoot = normalizePosixAbsolute(trimmedRoot);
  if (cleanRoot === "/") return null;
  return `${cleanRoot}/${normalized.path}`;
}

const documents = new Set([
  "pdf", "txt", "md", "rtf", "csv", "docx", "xlsx", "pptx", "pages", "numbers", "key",
  "png", "jpg", "jpeg", "gif", "webp", "mp4", "mov", "mp3", "wav", "m4a",
]);

type FileResult =
  | { ok: true; absPath: string; revealed?: boolean }
  | { ok: false; reason: string; cancelled?: boolean };

async function dispatchFile(relPath: string, ops: ExternalFileOps | undefined, reveal: boolean): Promise<FileResult> {
  const cancelled = { ok: false, reason: "Cancelled", cancelled: true } as const;
  if (!ops?.resolveRoot || !relPath || relPath.startsWith("/") || relPath.includes("\\")) {
    return { ok: false, reason: "Workspace path unavailable" };
  }
  const intent = ops.selection?.id;
  const current = () => intent === ops.selection?.id && (ops.current?.() ?? true);
  try {
    const root = await ops.resolveRoot();
    const absPath = resolveAbsoluteWorkspacePath(relPath, root);
    if (!absPath || absPath !== root + "/" + relPath || !current()) return cancelled;
    const inspect = ops.inspect ?? lstat;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // NSH 的授权覆盖所有选过的根。逐段拒绝链接，确保系统解析后仍在本线程根下。
        let path = root;
        for (const part of relPath.split("/")) {
          path += "/" + part;
          const entry = await inspect(path);
          if (!current()) return cancelled;
          if (entry.isSymbolicLink() || (path !== absPath && !entry.isDirectory())) {
            return { ok: false, reason: "Path is outside the workspace" };
          }
          if (path !== absPath) continue;
          const safe = entry.isFile() && Number.isSafeInteger(entry.mode) &&
            (entry.mode & 0o111) === 0 && documents.has(fileExtension(path));
          if (reveal || !safe) {
            await (ops.revealPath ?? revealPath)(path);
            return reveal ? { ok: true, absPath } : { ok: true, absPath, revealed: true };
          }
          await (ops.openPath ?? openPath)(path);
          return { ok: true, absPath };
        }
      } catch (error) {
        if (attempt || (error as { code?: string })?.code !== "ERR_ACCESS_DENIED") throw error;
        if (!current()) return cancelled;
        const picked = await (ops.pickRoot ?? ((directory) => FileDialog.openFolder({ directory })))(root);
        if (!picked || !current()) return cancelled;
        if (picked !== root || await ops.resolveRoot() !== root || !current()) {
          return { ok: false, reason: "Workspace changed" };
        }
      }
    }
    return { ok: false, reason: "Workspace path unavailable" };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export function openWorkspaceFileExternal(relPath: string, _workspaceRoot?: string, ops?: ExternalFileOps) {
  return dispatchFile(relPath, ops, false);
}

export function revealWorkspaceFileInFinder(relPath: string, _workspaceRoot?: string, ops?: ExternalFileOps) {
  return dispatchFile(relPath, ops, true);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 构造离线零网络沙箱 PDF 预览文档，仅允许内嵌 base64 `data:application/pdf` 数据。 */
export function buildPdfPreviewHtml(dataUrl: string, title = "PDF"): string {
  const match = /^data:application\/pdf;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) {
    throw Error("Invalid PDF data URL");
  }
  const safeTitle = escapeHtml(title);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${safeTitle}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; object-src data:; frame-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}embed,iframe{width:100vw;height:100vh;border:0;display:block}</style>
</head><body><embed src="data:application/pdf;base64,${match[1]}" type="application/pdf" /></body></html>`;
}
