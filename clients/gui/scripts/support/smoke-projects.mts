import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

type Registration = { projectId: string; workspace: string; dataDir: string };
type HistoryProject = { id: string; root: string };

// 固定首次发送时 Host 登记的 Store，重启后仍核对同一份持久记录。
export function storedThreadReader(
  projects: Registration[],
  projectId: string,
  workspace: string,
  threadId: string,
) {
  const matches = projects.filter((project) => project.projectId === projectId);
  assert.equal(matches.length, 1, "Expected one Host project registration");
  const [project] = matches;
  assert.equal(project.workspace, workspace);
  assert.ok(isAbsolute(project.dataDir));
  const path = join(project.dataDir, threadId + ".json");
  return async () => {
    const record = JSON.parse(await readFile(path, "utf8"));
    assert.equal(record.thread.id, threadId, "Stored thread ID differs from the original");
    return record;
  };
}

export async function existingHistoryProjects(projects: HistoryProject[], skipped: string[]) {
  const existing = [];
  for (const project of projects) {
    assert.ok(isAbsolute(project.root), "Expected an absolute workspace path");
    try {
      assert.ok((await stat(project.root)).isDirectory(), "Expected a workspace directory");
      existing.push(project);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      skipped.push(project.id);
    }
  }
  assert.ok(existing.length, "History source has no existing workspaces");
  return existing;
}
