import { workspace, type Scope } from "../diff/workspace";

export const fileLimit = 2 * 1024 * 1024;
export type WorkspaceEntry = { name: string; dir: boolean; size: number; hidden: boolean };
export type Listing = { path: string; entries: WorkspaceEntry[]; truncated: boolean; total: number };
export type SearchEntry = { path: string; dir: boolean };
export type SearchResult = { entries: SearchEntry[]; truncated: boolean };
export type GitFileStatus = "M" | "A" | "D" | "R" | "U" | "C";
export type GitStatusEntry = { path: string; status: GitFileStatus };
export type WorkspaceStatus = { available: boolean; entries: GitStatusEntry[] };
type FileContent = { path: string; text: string; revision: string };

const VALID_GIT_STATUSES = new Set<string>(["M", "A", "D", "R", "U", "C"]);

function isSafeRelPath(path: unknown): path is string {
  if (typeof path !== "string" || !path || path.startsWith("/") || path.includes("\0")) return false;
  const parts = path.split("/");
  return parts.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

async function query<T>(scope: Scope, fields: Record<string, unknown>) {
  if (!scope.host.request) throw Error("Workspace unavailable");
  return scope.host.request<T>("desktop.command", workspace(scope, fields));
}

export async function listFolder(scope: Scope, path: string): Promise<Listing> {
  const result = await query<Listing>(scope, { operation: "list", path });
  if (
    result?.path !== path ||
    !Array.isArray(result.entries) ||
    result.entries.length > 1000 ||
    !Number.isSafeInteger(result.total) ||
    result.total < result.entries.length ||
    typeof result.truncated !== "boolean" ||
    result.entries.some(
      (e) =>
        typeof e?.name !== "string" ||
        !e.name ||
        e.name === "." ||
        e.name === ".." ||
        /[\/\0]/.test(e.name) ||
        typeof e.dir !== "boolean" ||
        !Number.isSafeInteger(e.size) ||
        e.size < 0 ||
        typeof e.hidden !== "boolean",
    )
  )
    throw Error("Invalid directory listing");
  return result;
}

export async function readText(scope: Scope, path: string) {
  const file = await query<FileContent>(scope, { operation: "read", path });
  if (
    file?.path !== path ||
    typeof file.text !== "string" ||
    typeof file.revision !== "string" ||
    !/^[0-9a-f]{64}$/.test(file.revision) ||
    new TextEncoder().encode(file.text).length > fileLimit
  )
    throw Error("Invalid file response");
  return file.text;
}

export async function searchWorkspace(scope: Scope, rawQuery: string): Promise<SearchResult> {
  const trimmed = rawQuery.trim();
  if (!trimmed || trimmed.length > 256) return { entries: [], truncated: false };
  const result = await query<SearchResult>(scope, { operation: "search", query: trimmed });
  if (
    !result ||
    !Array.isArray(result.entries) ||
    result.entries.length > 500 ||
    typeof result.truncated !== "boolean" ||
    result.entries.some((e) => !isSafeRelPath(e?.path) || typeof e?.dir !== "boolean")
  )
    throw Error("Invalid search response");
  return result;
}

export async function readWorkspaceStatus(scope: Scope): Promise<WorkspaceStatus> {
  const result = await query<Partial<WorkspaceStatus>>(scope, { operation: "status" });
  if (!result || typeof result !== "object") throw Error("Invalid workspace status");
  // 未实现 workspace status 的旧桩响应直接按非 Git 降级，真实传输异常则继续向上抛出。
  if (!("available" in result)) return { available: false, entries: [] };
  if (
    typeof result.available !== "boolean" ||
    !Array.isArray(result.entries) ||
    result.entries.some(
      (e) =>
        !isSafeRelPath(e?.path) ||
        typeof e?.status !== "string" ||
        !VALID_GIT_STATUSES.has(e.status),
    )
  )
    throw Error("Invalid workspace status");
  return {
    available: result.available,
    entries: result.entries as GitStatusEntry[],
  };
}
