import { expect, open, test } from "nsh/test";
import { createSchedulesStore } from "../features/tasks/schedulesStore";
import type { ShellHostAdapter } from "../features/chat/types";
import type { DomainSubscribeSpec, DomainCallSpec } from "../shared/domainTransport";

async function start() {
  const app = await open("./ScheduleTrackingProbe.tsx", { platform: "macos", width: 1450, height: 1200 });
  await app.waitFor("id:surface.tasks");
  return app;
}

async function chat() {
  const app = await start();
  await app.press("id:sidebar.thread/proj-areal/thread-task-101");
  await app.waitFor("id:chat.finding.p1");
  return app;
}

test("inline finding between messages advances read cursor and keeps one live anchor", async () => {
  const app = await chat();
  await app.waitFor("text:read done 1");
  const y = app.layout("id:chat.finding.p1")!.y;
  expect(app.layout("id:chat.user.bubble.first")!.y < y && y < app.layout("id:chat.user.bubble.last")!.y).toBe(true);
  expect(app.count("id:chat.scheduledTaskCard.watch")).toBe(1);
  expect(app.count("id:chat.scheduledTaskCard.done")).toBe(1);
  await app.press("id:chat.schedule.done.reopen");
  await app.waitFor("id:chat.schedule.done.pause");
  await app.press("id:chat.schedule.watch.pause");
  await app.waitFor("text:receipt pause watch false");
  await app.waitFor("id:chat.schedule.watch.resume");
  await app.press("id:chat.schedule.watch.delete");
  await app.waitFor("id:chat.schedule.watch.confirm");
});

test("chat edit and safe undo target the displayed live task", async () => {
  const app = await chat();
  await app.press("id:chat.schedule.watch.edit");
  await app.waitFor("id:tasks.modal.title");
  await app.type("id:tasks.modal.title", "changed");
  await app.press("id:tasks.modal.submit");
  await app.waitFor("text:updated watch");
  await app.press("id:chat.schedule.undo.undo");
  await app.waitFor("text:delete undo true");
  expect(app.count("id:chat.schedule.undo.confirm")).toBe(0);
});

test("active and completed segments surface unread postbacks inline and clear on inspection", async () => {
  const app = await start();
  await app.waitFor("id:surface.tasks.unread");
  await app.press("id:surface.tasks");
  await app.waitFor("id:tasks.row.watch");
  expect(app.count("id:tasks.inbox")).toBe(0);
  expect(app.count("id:tasks.rules")).toBe(0);
  expect(app.count("id:tasks.list.filter")).toBe(0);
  await app.press("id:tasks.completed");
  await app.waitFor("id:tasks.row.done");
  expect(app.count("id:tasks.row.watch")).toBe(0);
  expect(app.count("id:tasks.row.unreadDot.done")).toBe(1);
  expect(app.texts().some(t => t.includes("Found the release"))).toBe(true);
  await app.press("id:tasks.row.done");
  await app.waitFor("id:tasks.inspector.finding");
  await app.waitFor("text:read done 1");
  await app.waitUntil(() => app.count("id:tasks.row.unreadDot.done") === 0);
  await app.press("id:tasks.active");
  await app.waitFor("id:tasks.row.watch");
  expect(app.count("id:tasks.row.done")).toBe(0);
});

test("Cron with an active window and a worktree base arrives in globalCreate", async () => {
  const app = await start();
  await app.press("id:surface.tasks");
  await app.waitFor("id:tasks.new");
  await app.press("id:tasks.new");
  await app.type("id:tasks.modal.objective", "Monitor");
  await app.press("id:tasks.modal.repeat");
  await app.press("text:Cron");
  await app.waitFor("id:tasks.modal.cron");
  await app.press("id:tasks.modal.window");
  await app.type("id:tasks.modal.windowDays", "1,3");
  await app.press("id:tasks.modal.advancedToggle");
  await app.press("id:tasks.modal.workspace");
  await app.press("text:新建工作树");
  await app.type("id:tasks.modal.base", "main");
  await app.press("id:tasks.modal.submit");
  await app.waitUntil(() => app.texts().some(t => t.includes('"workspaceBaseRef":"main"')));
  const payload = app.texts().find(t => t.includes('"workspaceBaseRef"'))!;
  expect(payload).toContain('"kind":"cron"');
  expect(payload).toContain('"weekdays":[1,3]');
  expect(payload).toContain('"workspacePreference":"worktree"');
});

test("standalone global progress appears inline on task row and inspector and clears the unread badge", async () => {
  const app = await start();
  await app.press("id:surface.tasks");
  await app.waitFor("id:tasks.row.watch");
  await app.waitFor("id:tasks.row.global");
  expect(app.count("id:tasks.row.unreadDot.global")).toBe(1);
  expect(app.texts("id:tasks.row.preview.global").join("")).toContain("Standalone progress");
  await app.press("id:tasks.completed");
  await app.waitFor("id:tasks.row.done");
  await app.press("id:tasks.row.done");
  await app.waitFor("text:read done 1");
  await app.waitFor("id:surface.tasks.unread");
  await app.press("id:tasks.active");
  await app.waitFor("id:tasks.row.global");
  await app.press("id:tasks.row.global");
  await app.waitFor("text:globalMarkRead global 1");
  await app.waitFor("id:tasks.inspector.finding");
  await app.waitUntil(() => app.count("id:surface.tasks.unread") === 0);
  await app.waitUntil(() => app.count("id:tasks.row.unreadDot.global") === 0);
  expect(app.texts("id:tasks.inspector.finding")).toContain("Standalone progress");
  await app.waitFor("id:tasks.row.orphan");
});

test("desktop owner inspects, pauses, stops and deletes an orphan from Active list", async () => {
  const app = await start();
  await app.press("id:surface.tasks");
  await app.waitFor("id:tasks.row.watch");
  await app.waitFor("id:tasks.row.orphan");
  await app.press("id:tasks.row.orphan");
  await app.waitFor("text:Stored owner detail");
  for (const action of ["togglePause", "stopRun", "delete"]) {
    if (!app.count("id:tasks.inspector.action." + action)) await app.press("id:tasks.inspector.more");
    await app.waitFor("id:tasks.inspector.action." + action);
    await app.press("id:tasks.inspector.action." + action);
    if (action === "delete") await app.press("id:tasks.delete.confirm");
    await app.waitFor("text:globalControl orphan " + (action === "togglePause" ? "pause" : action));
  }
  await app.waitUntil(() => app.count("id:tasks.row.orphan") === 0);
  expect(app.count("id:tasks.failure.banner")).toBe(0);
});

test("non-native schedules without an active thread watch the first project or stay empty", async () => {
  for (const projects of [[{ id: "alias", name: "Allowed" }], []]) {
    const calls: string[] = [];
    const record = ({method, scope}: DomainSubscribeSpec | DomainCallSpec) =>
      calls.push(method + "/" + (scope.kind === "project" ? scope.projectId : "host"));
    const host = { domainTransport: {
      getConnectionState: () => ({ phase: "connected", domainsV1Negotiated: true, nativeParent: false }),
      onConnectionStateChange: () => () => {},
      watch: async (spec: DomainSubscribeSpec) => {
        record(spec);
        return { dispose: async () => {} };
      },
      call: async (spec: DomainCallSpec) => { record(spec); return { tasks: [] }; },
    } } as unknown as ShellHostAdapter;
    const store = createSchedulesStore({ host, currentProjectId: undefined, getProjects: () => projects, getNativeProject: () => undefined });
    store.start();
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(store.loaded()).toBe(true);
    expect(store.failure()).toBe("");
    expect(store.tasks()).toEqual([]);
    expect(calls).toEqual(projects.length ? ["domain.schedules.watch/alias", "domain.schedules.list/alias"] : []);
    store.dispose();
  }
});
