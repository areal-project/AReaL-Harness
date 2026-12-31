import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";
import WebSocket from "ws";
import { connectProject } from "../../../scripts/core-ws-client.mjs";
import { checkSwarmFrame } from "./swarm-wire.mjs";
import { swarmSession, destination } from "../../client-ts/src/swarm/index.ts";

// 只替换 QuickJS 的原生模块；收发字节、握手和 Host 权限使用真实连接。
const hooks = registerHooks({
  resolve(name, context, next) {
    if (["nsh", "websocket", "areal-nsh-native"].includes(name))
      return {
        shortCircuit: true,
        url: "data:text/javascript,export class SessionBridge {} export const connect=undefined,Storage={},computed=f=>f,batch=f=>f(),signal=v=>Object.assign(()=>v,{set:n=>v=n})",
      };
    return next(name.startsWith(".") && !name.endsWith(".ts") ? name + ".ts" : name, context);
  },
});
const { createOrdinaryHostWsAdapter } = await import("../transports/localHostTransport.ts");
const { DraftComposer } = await import("../features/chat/composer/draft.ts");
const { createDesktopSwarm } = await import("../features/swarm/desktop.ts");
const { loadCatalog } = await import("../features/chat/composer/catalog.ts");
const { creationNotice } = await import("../../client-ts/src/composer-session/index.ts");
hooks.deregister();

async function draftSwarm(host, projectId, prior, core, staleBeforeCreate, until) {
  // Match the editor's send gate. A cold persisted catalog has no live permission grant.
  let catalog;
  await until(async () => {
    const serviceGeneration = host.liveServiceGeneration(projectId);
    if (!serviceGeneration) {
      await host.refreshShell();
      return false;
    }
    catalog = await loadCatalog(host, { projectId, serviceGeneration });
    return catalog.serviceGeneration === serviceGeneration && catalog.features?.permissionPresets === true;
  }, "live Swarm draft permissions");
  if (staleBeforeCreate) catalog = { ...catalog, serviceGeneration: "previous", features: undefined };
  const project = { projectId, serviceGeneration: catalog.serviceGeneration };
  const notices = [];
  let active = { projectId, threadId: prior };
  const select = async target => { active = target; };
  const swarm = createDesktopSwarm(() => active, select, notice => notices.push(notice));
  const api = host.swarm();
  let opens = 0, refreshes = 0, creates = 0, sends = 0;
  swarm.connect({ ...api, async call(method, params) {
    const result = await api.call(method, params);
    // Shell selection can already reflect the new thread before the Swarm baseline arrives.
    if (method === "swarm.open") await select({ projectId, threadId: params.parentThreadId });
    return result;
  } });
  const ctrl = new DraftComposer({
    ...host,
    command(...args) { creates++; return host.command(...args); },
    composerSend(...args) { sends++; return host.composerSend(...args); },
    refreshShell() { refreshes++; return host.refreshShell(); },
    openThread(id, thread, generation) {
      assert.equal(swarm.current()?.parentThreadId, thread, "bind Swarm before capturing the live session");
      // Force the adapter's actual stale-generation fence on the first live open.
      return host.openThread(id, thread, ++opens === 1 && !staleBeforeCreate ? "stale" : generation);
    },
  }, project, "");
  const brief = "审查一下测试架构。";
  ctrl.change({ text: "/swarm " + brief });
  const observe = (error = "") => {
    const banner = creationNotice({ phase: ctrl.phase, pending: ctrl.submissions.pending,
      hasPendingFirstSend: ctrl.hasPendingFirstSend }, error);
    if (banner) notices.push(banner);
    if (ctrl.phase === "created") notices.push("Open created thread");
  };
  const unsubscribe = ctrl.subscribe(() => observe());
  try {
    await ctrl.submit(catalog, { swarm }).catch(e => { observe(e.message); throw e; });
    assert.equal(ctrl.phase, "sent");
    assert.equal(ctrl.editor.text, "");
    assert.equal(ctrl.pendingHandoff(), undefined);
    assert(await ctrl.handoff(async current => {
      assert(current());
      await select(ctrl.created);
    }));
    assert.equal(active.threadId, ctrl.created.threadId);
    assert.notEqual(active.threadId, prior);
    assert.equal(swarm.current()?.status, "open");
    const { thread } = await core.call("areal/thread/observe", { threadId: active.threadId, mode: "bounded" });
    assert.equal(thread.turns.length, 1);
    assert.equal(thread.turns[0].items.find(i => i.type === "userMessage").content[0].text, brief);
    assert.deepEqual({ opens, refreshes, creates, sends }, { opens: staleBeforeCreate ? 1 : 2, refreshes: 1, creates: 1, sends: 1 });
    assert.deepEqual(notices, []);
    console.log("Draft Swarm selected, initial prompt delivered once, no error banners");
  } finally {
    unsubscribe();
    ctrl.dispose();
    await swarm.session()?.stop();
  }
}

export async function runSwarm({ workspace, env, service, logicalProjectId, until, ticket }) {
  const git = (...args) => promisify(execFile)("git", args, { cwd: workspace, env });
  await git("init", "-q");
  await writeFile(join(workspace, "note.txt"), "before\n");
  await git("add", "note.txt");
  await git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "initial",
  );
  await writeFile(join(workspace, "note.txt"), "after\n");
  const requests = new Map(),
    pushes = new Set(),
    calls = new Set(),
    errors = [];
  const host = createOrdinaryHostWsAdapter(ticket, async (url, options) => {
    const socket = new WebSocket(url, options);
    const incoming = [];
    let waiter;
    const deliver = (raw) => {
      if (waiter) {
        const resolve = waiter;
        waiter = undefined;
        resolve(raw);
      } else incoming.push(raw);
    };
    socket.on("message", (data) => deliver(data.toString()));
    socket.on("close", () => deliver(null));
    await once(socket, "open");
    return {
      async read() {
        const raw = incoming.length
          ? incoming.shift()
          : await new Promise((resolve) => {
              waiter = resolve;
            });
        if (raw) {
          const frame = JSON.parse(raw);
          if (frame.error) errors.push(frame.error.code);
          if (frame.method?.startsWith("swarm.")) {
            checkSwarmFrame(frame);
            pushes.add(frame.method);
          }
          const method = requests.get(frame.id);
          if (method && !frame.error) {
            checkSwarmFrame(frame, method);
            calls.add(method);
          }
        }
        return raw;
      },
      async write(raw) {
        const frame = JSON.parse(raw);
        if (frame.method.startsWith("swarm.")) {
          checkSwarmFrame(frame);
          requests.set(frame.id, frame.method);
        }
        socket.send(raw);
      },
      async close() {
        socket.close();
      },
    };
  });
  assert.equal(service.corePid, service.hostPid);
  const core = await connectProject(env.AREAL_HARNESS_SERVICE_HOME ?? env.AREAL_HARNESS_HOME, { service, projectId: logicalProjectId });
  try {
    const start = async () =>
      (await core.call("areal/thread/start", { requestId: crypto.randomUUID(), cwd: workspace }))
        .thread.id;
    const parentThreadId = await start();
    const ids = [];
    for (let i = 0; i < 4; i++) ids.push(await start());
    await host.subscribeShell(() => {});
    const api = host.swarm();
    assert(api, "swarm negotiation");
    const { swarmId } = await api.call("swarm.open", { logicalProjectId, parentThreadId });
    const session = swarmSession(api, swarmId, () => {});
    await session.start();
    const read = () => api.call("swarm.read", { swarmId, includeRetired: true });
    const state = () => session.read().snapshot;
    const generation = state().members[0].target.serviceGeneration;
    for (const thread of ids) await host.watchThread(logicalProjectId, thread, generation);
    await host.openThread(logicalProjectId, parentThreadId);
    await api.call("swarm.update", {
      swarmId,
      plan: "Check patch",
      expectedMetaRevision: state().metaRevision,
    });
    assert.equal((await read()).plan, "Check patch");
    const member = await api.call("swarm.member.spawn", {
      swarmId,
      name: "reader",
      role: "review",
      brief: "Check note.txt",
      readOnly: true,
      contextMode: "fresh",
      workspaceMode: "inherit",
    });
    const stored = (await read()).members.find(m=>m.memberId===member.memberId);
    assert(stored.target.bound && stored.target.readOnly);
    const target = destination(stored);
    const opened = await host.openThread(target.projectId, target.threadId);
    assert(host.composerLive(opened.identity));
    const post = () =>
      api.call("swarm.board.post", {
        swarmId,
        text: "Review",
        ask: { kind: "clarification", targetMemberId: "reader", summary: "Ready?" },
      });
    await post();
    const [ask] = (await read()).openAsks;
    await until(() => state().openAsks.some((a) => a.askId === ask.askId), "ask push");
    await session.board();
    assert.equal(session.read().board.messages[0].ask.askId, ask.askId);
    await session.send("reader", "Keep checking");
    assert.equal((await read()).openAsks.length, 1);
    await session.send("reader", "Yes", ask);
    assert.equal((await read()).openAsks.length, 0);
    await post();
    const [manual] = (await read()).openAsks;
    await until(() => state().openAsks.some((a) => a.askId === manual.askId), "manual ask");
    await session.resolve(manual);
    assert.equal((await read()).openAsks.length, 0);
    await session.diff("reader");
    assert.match(session.read().diff.diff, /\+after/);
    await api.call("swarm.member.control", { swarmId, memberId: "reader", action: "retire" });
    assert((await read()).members.some((m) => m.memberId === "reader" && m.state === "retired"));
    await api.call("swarm.close", { swarmId });
    await until(async () => (await read()).status === "closed", "closed snapshot");
    await session.stop();
    const history = swarmSession(api, swarmId, () => {});
    await history.start();
    try {
      assert.deepEqual(history.read().snapshot.members, []);
      await history.refresh();
      const coordinator = history.read().snapshot.members.find((m) => m.memberId === "coordinator");
      assert.equal(coordinator.state, "retired");
      assert.deepEqual(destination(coordinator), { projectId: logicalProjectId, threadId: parentThreadId });
    } finally {
      await history.stop();
    }
    for (const staleBeforeCreate of [true, false])
      await draftSwarm(host, logicalProjectId, parentThreadId, core, staleBeforeCreate, until);
    assert.equal(calls.size, 12);
    assert.equal(pushes.size, 3);
    assert.deepEqual(errors, []);
    console.log(
      "12 methods, 3 pushes, 4 concurrent watches, live session.open, INVALID_PARAMS=0 COMMAND_FAILED=0",
    );
  } finally {
    host.close();
    await core.close();
  }
}
