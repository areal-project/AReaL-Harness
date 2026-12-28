import { workspace, type Scope } from "../diff/workspace";

export const fileLimit = 2 * 1024 * 1024;
type Entry = { name: string; dir: boolean; size: number; hidden: boolean };
type Listing = { path: string; entries: Entry[]; truncated: boolean; total: number };
type FileContent = { path: string; text: string; revision: string };

async function query<T>(scope: Scope, path: string, operation: "list" | "read") {
  if (!scope.host.request) throw Error("Workspace unavailable");
  return scope.host.request<T>("desktop.command", workspace(scope, { operation, path }));
}

export async function listFolder(scope: Scope, path: string): Promise<Listing> {
  const result = await query<Listing>(scope, path, "list");
  if (result?.path !== path || !Array.isArray(result.entries) || result.entries.length > 1000 ||
      !Number.isSafeInteger(result.total) || result.total < result.entries.length ||
      typeof result.truncated !== "boolean" ||
      result.entries.some(e => typeof e?.name !== "string" || !e.name || e.name === "." ||
        e.name === ".." || /[\/\0]/.test(e.name) || typeof e.dir !== "boolean" ||
        !Number.isSafeInteger(e.size) || e.size < 0 || typeof e.hidden !== "boolean"))
    throw Error("Invalid directory listing");
  return result;
}

export async function readText(scope: Scope, path: string) {
  const file = await query<FileContent>(scope, path, "read");
  if (file?.path !== path || typeof file.text !== "string" ||
      typeof file.revision !== "string" || !/^[0-9a-f]{64}$/.test(file.revision) ||
      new TextEncoder().encode(file.text).length > fileLimit)
    throw Error("Invalid file response");
  return file.text;
}
