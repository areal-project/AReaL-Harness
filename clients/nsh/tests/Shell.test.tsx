import { expect, open, test } from "nsh/test";
import { commands } from "../app-shell/commands";
import { shellActions } from "../app-shell/actions";
import type { WorkbenchHost } from "../app-shell/contracts";
import {
  createDeterministicTestAdapter,
  unavailableFeatures,
} from "../transports/localHostTransport";
import {
  move,
  navigationAfter,
  ordered,
  page,
  projectIndex,
  search,
} from "../features/sidebar/index";
import { filePatch, readReview } from "../features/diff/Review";
import { parseLoopbackOrigin } from "../shared/urls";

const target = { projectId: "p", threadId: "t" };
const project = {
  projectId: "p",
  alias: { projectId: "alias", sourceId: "src" },
  summaries: { items: [{ id: "t" }] },
};
function rejects(fn: () => unknown) {
  let blocked = false;
  try {
    fn();
  } catch {
    blocked = true;
  }
  expect(blocked).toBe(true);
}

test("full index preserves activity, archive, aliases and cross-page move targets", () => {
  const items = Array.from({ length: 1500 }, (_, i) => ({
    id: String(i),
    updatedAt: 1500 - i,
    activity: ({ 100: "working", 200: "needsYou", 300: "failed" } as Record<number, string>)[i],
    desktop: { archived: i === 1499 },
  }));
  const nav = navigationAfter([], {
    navigation: [{ sourceId: "src", threads: { "alias:9": { pinned: true, title: "Plan" } } }],
  });
  const [group] = projectIndex([{ ...project, summaries: { items } }], nav);
  const rows = ordered(group.rows, false, "updated_at");
  expect(page(rows, 3).map((r) => r.summary.id)).toEqual(["9", "0", "1", "100", "200", "300"]);
  expect(search(group.rows, true, "1499")[0].summary.id).toBe("1499");
  expect(search(group.rows, false, "PLAN")[0].title).toBe("Plan");
  expect(move(rows, rows[2], 3, "down")).toEqual({ before: "alias:3", expand: 4 });
  expect(navigationAfter(nav, undefined, { navigation: { remove: ["src"], upsert: [] } })).toEqual(
    [],
  );
});

test("create waits for both acceptance and the matching shell delta and never replays", async () => {
  let groups = projectIndex([project], []);
  let count = 0;
  const host: WorkbenchHost = {
    ...createDeterministicTestAdapter(),
    async command<T>(method: string, params?: Record<string, unknown>) {
      expect(method).toBe("session.create");
      expect(params?.projectId).toBe("p");
      count++;
      return { admissionState: "accepted", threadId: "new" } as T;
    },
  };
  const selected: string[] = [];
  const queue = commands(
    host,
    () => groups,
    (t) => selected.push(t.threadId),
    () => {},
  );
  await queue.run(groups[0]);
  await queue.run(groups[0]);
  queue.updated();
  expect(count).toBe(1);
  expect(selected).toEqual([]);
  groups = projectIndex([{ ...project, summaries: { items: [{ id: "new" }] } }], []);
  expect(groups[0].rows[0].title).toBe("New conversation");
  queue.updated();
  queue.updated();
  expect(selected).toEqual(["new"]);
});

test("review keeps original Turn, rejects stale patches, never calls command", async () => {
  const calls: unknown[] = [];
  const file = {
    path: "x",
    additions: 1,
    deletions: 0,
    hunks: [
      {
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: 1,
        lines: [{ kind: "add", text: "original" }],
      },
    ],
  };
  const host: WorkbenchHost = {
    ...createDeterministicTestAdapter(),
    async request<T>(method: string, fields?: Record<string, unknown>) {
      expect(method).toBe("desktop.command");
      expect(fields?.command).toBe("workspace");
      const request = fields?.request as Record<string, unknown>;
      calls.push(request);
      return { token: "v1", turnId: request.turnId, files: [file] } as T;
    },
  };
  const scope = { host, project, target };
  const summary = await readReview(scope, "summary");
  const detail = await readReview(scope, "detail");
  expect(filePatch(summary, detail, "x")).toContain("+original");
  expect(
    filePatch(summary, { ...detail, files: [{ ...detail.files[0], binary: true }] }, "x"),
  ).toBe("");
  rejects(() => filePatch(summary, { ...detail, token: "v2" }, "x"));
  const turn = await readReview(scope, { turnId: "old" });
  rejects(() => filePatch(turn, detail, "x"));
  expect(calls).toEqual([
    {
      projectId: "alias",
      threadId: "t",
      operation: "review",
      scope: "unstaged",
      summaryOnly: true,
    },
    {
      projectId: "alias",
      threadId: "t",
      operation: "review",
      scope: "unstaged",
      summaryOnly: false,
    },
    { projectId: "alias", threadId: "t", operation: "turnReview", turnId: "old" },
  ]);
});

test("only an exact loopback origin with a valid port is accepted", () => {
  const origin = "http://127.0.0.1:8123";
  expect(parseLoopbackOrigin(origin)).toEqual({ origin, boundPort: 8123 });
  for (const origin of [
    "https://example.org",
    "http://127.0.0.1:8123/path",
    "http://localhost:8123",
    "http://127.0.0.1:8123?x",
  ]) {
    rejects(() => parseLoopbackOrigin(origin));
  }
  rejects(() => parseLoopbackOrigin("http://127.0.0.1:65536"));
});

test("application menu and keymap share find direction and create dispatch without Tray", () => {
  const events: string[] = [];
  const actions = shellActions(
    () => events.push("K"),
    () => events.push("N"),
    () => events.push("F"),
    (d) => events.push(d),
  );
  actions.forEach((a) => a.onSelect());
  expect(events).toEqual(["K", "N", "F", "next", "prev"]);
});

test("search opens from the composer, filters and restores focus on Escape", async () => {
  const app = await open("../verification/Demo.tsx", {
    platform: "macos",
    width: 1120,
    height: 740,
  });
  await app.waitFor("Stage 0 Host history loaded");
  await app.type("id:composer.input", "kept");
  await app.keyboard.press("mod+k");
  await app.waitFor("id:shell.search");
  await app.type("id:shell.search", "Secondary");
  await app.waitUntil(() => app.count("id:shell.search >> role:option") === 1);
  await app.keyboard.press("escape");
  await app.keyboard.press("escape");
  await app.waitFor("id:shell.search", { state: "gone" });
  await app.keyboard.press("x");
  expect(app.value("id:composer.input")).toContain("x");
});

for (const scheme of ["light", "dark"] as const) {
  for (const width of [620, 1120]) {
    test("Longbridge desktop candidates " + scheme + " " + width, async () => {
      const app = await open("./ShellWidgets.tsx", {
        platform: "macos",
        width,
        height: 740,
        colorScheme: scheme,
      });
      await app.waitFor("Project");
      expect(app.count("id:candidate.tree")).toBe(1);
      expect(app.count("Conversation 1499")).toBe(0);
      await app.rightClick("second");
      await app.press("Choose row");
      await app.waitFor("Selected second");
      await app.press("Notify");
      await app.press("Notify");
      await app.waitFor("id:shell.notice");
      expect(app.count("id:shell.notice")).toBe(1);
      expect(app.accessibility("id:shell.notice")?.role).toBe("alert");
      expect(app.accessibility("id:shell.notice")?.label).toBe("Saved");
      expect(app.accessibility("id:candidate.tree")?.role).toBe("tree");
      await app.press("Conversation 1");
      await app.keyboard.press("left");
      await app.keyboard.press("left");
      await app.waitUntil(() => app.count("Conversation 1") === 0);
      await app.keyboard.press("right");
      await app.waitFor("Conversation 1");
      await app.scroll("id:candidate.tree", 1200);
      expect(app.count("Conversation 1499")).toBe(0);
    });
  }
}

test("native review opens a file on demand, clears it for binary and shows Turn scope", async () => {
  const app = await open("./ShellReview.tsx", { platform: "macos", width: 620, height: 740 });
  await app.waitFor("sample.ts +1 −1");
  await app.waitFor("id:review.patch");
  await app.press("image.png · Binary");
  await app.waitFor("Binary file · no text diff");
  expect(app.count("id:review.patch")).toBe(0);
  await app.press("id:review.scope.trigger");
  await app.waitFor("id:review.scope.turn.original");
  await app.press("Turn 1");
  await app.waitFor("original.ts +1 −1");
  expect(app.texts().some((line) => line.includes("Truncated"))).toBe(true);
});

test("switch and return preserves the draft associated with the original thread", async () => {
  const app = await open("../verification/Demo.tsx", {
    platform: "macos",
    width: 620,
    height: 740,
  });
  await app.waitFor("Stage 0 Host history loaded");
  const first = "id:sidebar.thread/proj-stage0/thread-stage0";
  await app.type("id:composer.input", "Keep this draft");
  const original = app.value("id:composer.input");
  await app.press(first + "-alt");
  await app.waitFor("Thread: thread-stage0-alt");
  await app.type("id:composer.input", "Another draft");
  await app.press(first);
  await app.waitFor("Thread: thread-stage0");
  await app.waitUntil(() => app.value("id:composer.input") === original);
});

test("older Host degrades only missing features without mistaking scope for version", () => {
  const local = ["nativeDesktopV2", "browserNativeV1"];
  const methods = ["manage.command"];
  expect(unavailableFeatures(local, methods, true)).toEqual([]);
  expect(unavailableFeatures(local, [], false)).toEqual([]);
  expect(unavailableFeatures(local, methods.slice(1), true)).toEqual(["Management windows"]);
  expect(unavailableFeatures(local.slice(1), methods, true)).toEqual(["Terminal"]);
  expect(unavailableFeatures(local.slice(0, 1), methods, true)).toEqual(["Browser"]);
  expect(unavailableFeatures([], [], true)).toEqual(["Terminal", "Browser", "Management windows"]);
});

test("lost create receipt survives disconnect and resolves only the original operation", async () => {
  let groups = projectIndex([project], []);
  let commandId = "",
    calls = 0,
    reads = 0;
  const selected: string[] = [];
  const host: WorkbenchHost = {
    ...createDeterministicTestAdapter(),
    async command<T>(_: string, params?: Record<string, unknown>): Promise<T> {
      calls++;
      commandId = String(params?.commandId);
      throw Error("lost");
    },
    async readFrozenReceipt(id, key) {
      expect(id).toBe("p");
      expect(key).toBe(commandId);
      return {
        commandId: ++reads === 1 ? "foreign" : key,
        admissionState: "accepted",
        threadId: "new",
      };
    },
  };
  const queue = commands(
    host,
    () => groups,
    (t) => selected.push(t.threadId),
    () => {},
  );
  await queue.run(groups[0]);
  queue.reset();
  groups = projectIndex([{ ...project, summaries: { items: [{ id: "new" }] } }], []);
  queue.updated();
  expect(selected).toEqual([]);
  await queue.run(groups[0]);
  expect(calls).toBe(1);
  expect(reads).toBe(2);
  expect(selected).toEqual(["new"]);
});

test("a matching pre-admission rejection releases the queue for another create", async () => {
  const groups = projectIndex([{ ...project, serviceGeneration: "svc" }], []);
  const calls: string[] = [];
  const reports: string[] = [];
  const host: WorkbenchHost = {
    ...createDeterministicTestAdapter(),
    async command<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      calls.push(method);
      throw Object.assign(Error("CORE_UNAVAILABLE"), {
        commandId: params?.commandId,
        submissionUnknown: false,
      });
    },
  };
  const queue = commands(
    host,
    () => groups,
    () => {},
    (message) => reports.push(message),
  );
  await queue.run(groups[0]);
  await queue.run(groups[0]);
  expect(calls).toEqual(["session.create", "session.create"]);
  expect(reports[reports.length - 1]).toBe("Request declined");
});

test("accepted creation with failed refresh never replays or steals a newer selection", async () => {
  let groups = projectIndex([{ ...project, serviceGeneration: "svc" }], []);
  let calls = 0;
  const reports: string[] = [];
  const queue = commands(
    {
      ...createDeterministicTestAdapter(),
      async command<T>(_: string, params?: Record<string, unknown>): Promise<T> {
        calls++;
        return {
          admissionState: "accepted",
          commandId: params?.commandId,
          threadId: "new",
        } as T;
      },
      refreshShell() {
        throw Object.assign(Error("private path"), { code: "RESYNC_REQUIRED" });
      },
    },
    () => groups,
    () => reports.push("selected"),
    (msg) => reports.push(msg),
  );
  await queue.run(groups[0], undefined, { shouldSelect: () => false });
  await queue.run(groups[0]);
  expect(queue.lastCreateDiagnostic()).toEqual({
    stage: "refresh",
    method: "shell.subscribe",
    generation: "svc",
    code: "RESYNC_REQUIRED",
  });
  groups = projectIndex([{ ...project, summaries: { items: [{ id: "new" }] } }], []);
  queue.updated();
  expect(calls).toBe(1);
  expect(reports.includes("Created · click New to refresh")).toBe(true);
  expect(reports.some((msg) => msg.includes("unknown") || msg === "selected")).toBe(false);
});

test("notFound keeps the original creation pending", async () => {
  const groups = projectIndex([{ ...project, serviceGeneration: "svc" }], []);
  let calls = 0;
  let key = "";
  const reads: string[] = [];
  const queue = commands(
    {
      ...createDeterministicTestAdapter(),
      async command<T>(_: string, params?: Record<string, unknown>): Promise<T> {
        calls++;
        key = String(params?.commandId);
        throw Error("lost");
      },
      async readFrozenReceipt(_, commandId) {
        reads.push(commandId);
        return { commandId, admissionState: "notFound", submissionUnknown: true };
      },
    },
    () => groups,
    () => {},
    () => {},
  );
  await queue.run(groups[0]);
  await queue.run(groups[0]);
  expect(calls).toBe(1);
  expect(reads).toEqual([key, key]);
});

test("AppShell opens fork handoff before the new child appears in the sidebar", async () => {
  const app = await open("./ForkHandoffProbe.tsx", { platform: "macos" });
  await app.waitFor("Stage 0 Host history loaded");
  await app.press("id:handoff");
  await app.waitFor("Thread: new-child");
});

test("duplicate workspace names show parents and temporary projects keep their target identity", () => {
  const uuid = "ab2af09d-52e4-42af-8bba-ada9c2fc58cf";
  const groups = projectIndex([
    { projectId: "a", workspace: "/projects/red/ws" },
    { projectId: "b", workspace: "/projects/blue/ws" },
    { projectId: uuid, workspace: "/tmp/" + uuid, summaries: { items: [{id: "temp"}] } },
  ], []);
  // 对齐 Electron #420 projectLabels.ts：临时 UUID 项目始终附非 UUID 父目录消歧。
  expect(groups.map(g => g.name)).toEqual(["ws · red", "ws · blue", "Temporary project · tmp"]);
  expect(groups[2].temporary).toBe(true);
  expect(groups[2].rows[0].target.projectId).toBe(uuid);
});

test("projectIndex hides empty worktree groups while keeping empty main projects and non-empty worktrees visible", () => {
  const groups = projectIndex([
    { projectId: "main-empty", name: "Main Empty", summaries: { items: [] } },
    { projectId: "main-self", logicalProjectId: "main-self", name: "Main Self", summaries: { items: [] } },
    { projectId: "wt-swarm-empty", logicalProjectId: "main-empty", name: "task-swarm-1", summaries: { items: [] } },
    {
      projectId: "wt-swarm-side-only",
      logicalProjectId: "main-empty",
      name: "task-swarm-2",
      summaries: { items: [{ id: "side-1", conversation: { kind: "side" } }] },
    },
    {
      projectId: "wt-user-active",
      logicalProjectId: "main-empty",
      name: "wt-user",
      summaries: { items: [{ id: "thread-user-wt", name: "Feature work" }] },
    },
  ], []);
  const byId = new Map(groups.map((g) => [g.project.projectId, g]));
  expect(byId.get("main-empty")?.hidden).toBeFalsy();
  expect(byId.get("main-self")?.hidden).toBeFalsy();
  expect(byId.get("wt-swarm-empty")?.hidden).toBe(true);
  expect(byId.get("wt-swarm-side-only")?.hidden).toBe(true);
  expect(byId.get("wt-user-active")?.hidden).toBeFalsy();
  expect(groups.length).toBe(5);
});
