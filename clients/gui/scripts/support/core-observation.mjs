import assert from "node:assert/strict";
import { projectSocket } from "../../../../scripts/host-project-stream.mjs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

async function projects(gui, env) {
  const require = createRequire(join(gui, "app/package.json"));
  const { HostClient } = require("@areal/client/node");
  const host = new HostClient();
  try {
    await host.connect(env.AREAL_HARNESS_SERVICE_HOME);
    const status = await host.status();
    return status.projects.flatMap(({ registration, service }) =>
      service ? [{ ...service, projectId: registration.projectId }] : [],
    );
  } finally {
    host.close();
  }
}

// Use the same authenticated UDS upgrade as CLI and ACP. The Host checks the
// complete project identity again before admitting the first command.
export async function connectProject({ gui, env }, descriptor) {
  const require = createRequire(join(gui, "app/package.json"));
  const WebSocket = require("ws");
  const { CoreClient } = await import(pathToFileURL(join(gui, "packages/runtime-client/core.js")));
  const home = env.AREAL_HARNESS_SERVICE_HOME;
  const { serviceId, generation } = descriptor;
  const projectId =
    descriptor.projectId ??
    (await projects(gui, env)).find(
      (item) => item.serviceId === serviceId && item.generation === generation,
    )?.projectId;
  const createSocket = await projectSocket(WebSocket, home, projectId, descriptor);
  const client = new CoreClient({ createSocket });
  try {
    await client.connect();
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}

export async function withCore(
  { env, gui, threadId, project, workspace, executionWorkspace, inventory, connect },
  observe,
) {
  const execution = project?.state?.threads?.[threadId];
  const projectedWorkspace = execution?.worktree?.directory;
  if (executionWorkspace && projectedWorkspace)
    assert.equal(
      executionWorkspace,
      projectedWorkspace,
      "execution workspace disagrees with the original thread projection",
    );
  const expectedWorkspace = executionWorkspace ?? projectedWorkspace ?? workspace;
  // 未投影的新 worktree 不能借用父项目代际；已有执行身份则必须严格匹配。
  const core =
    execution?.executionCore ?? (expectedWorkspace === workspace ? project?.core : undefined);
  const generation = core?.serviceGeneration;
  const records = inventory ?? (await projects(gui, env));
  const matches = (Array.isArray(records) ? records : [records]).filter(
    (record) =>
      record.state === "ready" &&
      (!generation || record.generation === generation) &&
      record.workspace === expectedWorkspace,
  );
  assert.equal(matches.length, 1, "target workspace must have exactly one matching ready Core");
  const descriptor = matches[0];
  const client = await (connect ? connect(descriptor) : connectProject({ gui, env }, descriptor));
  try {
    return await observe(client);
  } finally {
    client.close();
  }
}

export async function readCoreThread(options) {
  return withCore(options, async (client) => {
    const { thread } = await client.request("thread/read", {
      threadId: options.threadId,
      includeTurns: true,
    });
    assert.equal(thread?.id, options.threadId, "Core observation must return the original thread");
    return thread;
  });
}

export async function listCoreSides(options) {
  return withCore(options, async (client) => {
    const ids = [];
    const cursors = new Set();
    let cursor;
    do {
      const page = await client.request("areal/conversation/list", {
        view: "side",
        includeArchived: true,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      assert.ok(Array.isArray(page.data), "Core side list data must be an array");
      for (const item of page.data) {
        assert.ok(typeof item.id === "string" && item.id, "Core side list identity is required");
        ids.push(item.id);
      }
      cursor = page.nextCursor;
      if (cursor) {
        assert.ok(
          typeof cursor === "string" && !cursors.has(cursor),
          "Core side list cursor must advance",
        );
        cursors.add(cursor);
      }
    } while (cursor);
    return ids;
  });
}
