import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../packages/client/package.json", import.meta.url));
const { buildSync } = require("esbuild");
// 与预览回归测试相同，直接加载当前 Renderer 源码，保留真实 HostClient 和快照投影。
const { outputFiles } = buildSync({
  stdin: {
    resolveDir: fileURLToPath(new URL("../renderer/src", import.meta.url)),
    contents: `
      export { desktopBrowser } from "./host-browser/desktop.ts";
      export { createHostReadServices, disposeHostReadServices } from "./host-services.ts";`,
  },
  platform: "node",
  format: "cjs",
  bundle: true,
  write: false,
  define: { "import.meta.env.DEV": "false", "process.env.NODE_ENV": '"production"' },
});
const renderer = { exports: {} };
new Function("module", "require", outputFiles[0].text)(renderer, require);
const { desktopBrowser, createHostReadServices, disposeHostReadServices } = renderer.exports;

// 现有排队上限为阻塞 500ms 加六批各 100ms。独立前台槽位启用后可将两项延迟收紧为 0。
const limits = { selectedMs: 1100, readyRetryMs: 1000 };
beforeEach((t) => t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 0 }));

// 目录回包经微任务发布投影，再由同一时刻的宏任务补满空槽。
async function advance(t, ms = 0) {
  await setImmediate();
  t.mock.timers.tick(ms);
  await setImmediate();
  t.mock.timers.tick(0);
  await setImmediate();
}

const project = (projectId, serviceGeneration = "g1", modelCatalogRevision = "1") => ({
  projectId,
  workspace: "/" + projectId,
  projectless: false,
  state: "ready",
  serviceGeneration,
  modelCatalogRevision,
  summaries: { state: "fresh", items: [{ id: "thread", desktop: { archived: false } }] },
  attention: { state: "unknown" },
});

async function catalogHost(t, projects) {
  const identity = { connectionId: "socket", gatewayGeneration: "gateway" };
  const calls = [];
  const opened = [];
  let emit;
  let sequence = 0;
  let active = 0;
  let peak = 0;
  const services = createHostReadServices(undefined, {
    origin: "areal-ui://app",
    bootstrap: async () => {
      throw Error("Unexpected bootstrap");
    },
    transport: async ({ onEvent }) => {
      emit = onEvent;
      return {
        identity: {
          ...identity,
          hostId: "host",
          hostGeneration: "generation",
          writeMethods: ["project.models"],
        },
        transport: {
          close() {},
          async request(method, params, context) {
            if (method === "shell.subscribe")
              return {
                ...identity,
                subscriptionId: "shell",
                sequence,
                snapshot: { projects, navigation: [] },
              };
            if (method === "session.open") {
              opened.push(context.projectId);
              return {
                ...identity,
                ...context,
                subscriptionId: context.projectId,
                sequence: 0,
                threadId: params.threadId,
                view: "conversation",
                snapshot: { thread: { id: params.threadId, turns: [] } },
              };
            }
            return { closed: true };
          },
          async write(method, _params, context) {
            assert.equal(method, "project.models");
            const result = Promise.withResolvers();
            calls.push({ projectId: context.projectId, at: Date.now(), ...result });
            peak = Math.max(peak, ++active);
            try {
              return await result.promise;
            } finally {
              active--;
            }
          },
        },
      };
    },
  });
  t.after(() => disposeHostReadServices(services));
  await services.snapshot();
  await advance(t);
  return {
    calls,
    opened,
    peak: () => peak,
    select: (projectId) => services.reads.selectSession({ projectId, threadId: "thread" }),
    async projected(id) {
      return (await services.snapshot()).projects.find((p) => p.id === id);
    },
    async update(next) {
      emit({
        ...identity,
        subscriptionId: "shell",
        event: "shell.updated",
        sequence: ++sequence,
        delta: { projects: { upsert: [next], remove: [] }, navigation: { upsert: [], remove: [] } },
      });
      await advance(t);
    },
  };
}

test("switches selection with two stalled slots and drains 16 projects once", async (t) => {
  const projects = Array.from({ length: 16 }, (_, i) => project("p" + i));
  const host = await catalogHost(t, projects);
  assert.deepEqual(
    host.calls.map((call) => call.projectId),
    ["p0", "p1"],
  );
  const selectedAt = Date.now();
  await host.select("p15");
  await advance(t);
  await advance(t, 500);
  let completed = 0;
  while (completed < projects.length) {
    const batch = host.calls.slice(completed);
    assert.ok(batch.length > 0, "catalog queue stalled");
    assert.ok(batch.filter((call) => call.projectId !== "p15").length <= 2);
    if (batch.some(({ projectId }) => projectId === "p15")) {
      await host.select("p0");
      assert.equal((await host.projected("p15")).core.features, undefined);
    }
    if (completed > 0) await advance(t, 100);
    for (const call of batch)
      call.resolve({ models: [], features: { forkPreview: call.projectId === "p15" } });
    completed += batch.length;
    await advance(t);
  }
  assert.deepEqual(host.opened, ["p15", "p0"]);
  assert.deepEqual(
    host.calls.map((c) => c.projectId).sort(),
    projects.map((p) => p.projectId).sort(),
  );
  const waited = host.calls.find((c) => c.projectId === "p15").at - selectedAt;
  // 只有选中项立即派发时，才允许它与两个已阻塞的后台请求并行。
  assert.equal(host.peak(), waited === 0 ? 3 : 2);
  assert.ok(waited <= limits.selectedMs, `selected catalog queued for ${waited}ms`);
  t.diagnostic(JSON.stringify({ waited, peak: host.peak(), requests: host.calls.length }));
  assert.equal((await host.projected("p0")).core.features.forkPreview, false);
  assert.equal((await host.projected("p15")).core.features.forkPreview, true);
});

test("wakes a stopped project and retries scheduleHostUnavailable on the ready generation", async (t) => {
  const cold = { ...project("p15"), state: "stopped", serviceGeneration: undefined };
  const host = await catalogHost(t, [cold]);
  const { calls } = host;
  const models = [{ modelId: "saved" }];
  calls[0].resolve({ models });
  await advance(t);
  await host.update({ ...project("p15"), state: "starting" });
  assert.deepEqual((await host.projected("p15")).models, models);
  const failedAt = Date.now();
  const unavailable = Object.assign(Error("scheduleHostUnavailable"), {
    code: "scheduleHostUnavailable",
  });
  calls[1].reject(unavailable);
  await advance(t);
  await host.update(project("p15"));
  await host.select("p15");
  await advance(t, limits.readyRetryMs);
  assert.deepEqual(
    calls.map((call) => call.projectId),
    ["p15", "p15", "p15"],
  );
  const retryMs = calls[2].at - failedAt;
  assert.ok(retryMs <= limits.readyRetryMs);
  t.diagnostic(JSON.stringify({ retryMs }));

  // 已就绪的同代请求再次失败，仍须严格退避一秒。
  calls[2].reject(unavailable);
  await advance(t, 999);
  assert.equal(calls.length, 3);
  await advance(t, 1);
  assert.equal(calls.length, 4);
  assert.equal(calls[3].projectId, "p15");
  calls[3].resolve({ models: [], features: { forkPreview: true } });
  await advance(t);
  assert.equal((await host.projected("p15")).core.features.forkPreview, true);
});

test("retains same-generation capabilities and rejects a late response from the old Core", async (t) => {
  const host = await catalogHost(t, [project("p15")]);
  const { calls } = host;
  const features = { permissionPresets: true, permissionFullAccess: true };
  calls[0].resolve({ models: [], features });
  await advance(t);
  await host.update(project("p15", "g1", "2"));
  // 同代际已有完整 features 时，仅 modelCatalogRevision 推进经过 400ms 尾合并窗口再派发 project.models。
  await advance(t, 400);
  const models = [{ modelId: "saved" }];
  calls[1].resolve({ models });
  await advance(t);
  const fallback = await host.projected("p15");
  assert.deepEqual(fallback.models, models);
  assert.deepEqual(fallback.core.features, features);
  await host.update(project("p15", "g1", "3"));
  await advance(t, 400);
  await host.update(project("p15", "g2"));
  assert.equal(calls.length, 4);
  // 目录刷新在 shell 投影之后的宏任务中执行，检查它开始后的下一次投影。
  await host.update(project("p15", "g2"));
  const pending = await host.projected("p15");
  assert.equal(pending.core.serviceGeneration, "g2");
  assert.equal(pending.core.features, undefined);
  calls[3].resolve({ models: [], features: { forkPreview: false } });
  await advance(t);
  calls[2].resolve({ models: [], features: { forkPreview: true } });
  await advance(t);
  const { core } = await host.projected("p15");
  assert.equal(core.serviceGeneration, "g2");
  assert.equal(core.features.forkPreview, false);
  assert.equal(calls.length, 4);
});

test("keeps one slow browser open pending for 9s and drops its projection on reconnect", async (t) => {
  const target = { projectId: "p15", threadId: "thread", serviceGeneration: "g1" };
  const { services, channel } = desktopBrowser(() => target);
  const page = { target, sessionId: "session", pageId: "page", providerGeneration: "provider" };
  const state = {
    phase: "ready",
    owner: "agent",
    revision: 1,
    cleanupConfirmed: false,
    fence: { page, controlEpoch: 1, pageGeneration: 1, documentGeneration: 1 },
  };
  const writes = [];
  const transport = {
    request: async () => ({}),
    async write(method, params, context, commandId) {
      writes.push(method);
      assert.deepEqual(params.target, target);
      assert.equal(context.serviceGeneration, target.serviceGeneration);
      assert.ok(commandId);
      await new Promise((resolve) => setTimeout(resolve, 9000));
      return { commandId, admissionState: "accepted", state };
    },
  };
  channel.connect(transport);
  const preview = (operation) => services.preview({ ...target, operation });
  const opening = preview("newPage");
  await advance(t, 8999);
  assert.equal((await preview("state")).browser, null);
  await assert.rejects(preview("newPage"), /Page already opening/);
  assert.deepEqual(writes, ["browser.session.open"]);
  await advance(t, 1);
  assert.equal((await opening).workspace.selectedPageId, "page");
  assert.equal((await preview("state")).phase, "ready");
  channel.connect({ ...transport });
  assert.deepEqual(await preview("state"), { browser: null });
  assert.equal(writes.length, 1);
});
