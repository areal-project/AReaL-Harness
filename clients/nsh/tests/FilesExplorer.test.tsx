import { expect, open, test } from "nsh/test";
import {
  buildChangedTreeItems,
  buildGitStatusIndex,
  buildSearchTreeItems,
  classifyFileIcon,
  sortAndFilterEntries,
} from "../features/files/explorerModel";
import { readWorkspaceStatus, searchWorkspace } from "../features/files/workspace";

test("explorerModel hides dotfiles by default and sorts normal entries before dotfiles when shown", () => {
  const raw = [
    { name: ".agents", dir: true, size: 0, hidden: true },
    { name: ".claude", dir: true, size: 0, hidden: true },
    { name: ".env", dir: false, size: 12, hidden: true },
    { name: "README.md", dir: false, size: 100, hidden: false },
    { name: "src", dir: true, size: 0, hidden: false },
    { name: "docs", dir: true, size: 0, hidden: false },
    { name: "package.json", dir: false, size: 50, hidden: false },
  ];

  expect(sortAndFilterEntries(raw, false).map((e) => e.name)).toEqual([
    "docs",
    "src",
    "package.json",
    "README.md",
  ]);
  expect(sortAndFilterEntries(raw, true).map((e) => e.name)).toEqual([
    "docs",
    "src",
    "package.json",
    "README.md",
    ".agents",
    ".claude",
    ".env",
  ]);

  const git = buildGitStatusIndex([
    { path: "src/app.ts", status: "M" },
    { path: ".claude/settings.json", status: "A" },
  ]);
  expect(git.folderStatus.get("src")).toBe("M");
  expect(git.folderStatus.get(".claude")).toBe("A");
  expect(buildChangedTreeItems(git.entries, false).items.map((i) => i.id)).toEqual(["src"]);
  expect(buildChangedTreeItems(git.entries, true).items.map((i) => i.id)).toEqual([
    "src",
    ".claude",
  ]);

  const searchItems = buildSearchTreeItems(
    [
      { path: ".claude/settings.json", dir: false },
      { path: "src/app.ts", dir: false },
    ],
    false,
    false,
    git,
  );
  expect(searchItems.map((i) => i.id)).toEqual(["src/app.ts"]);

  expect(classifyFileIcon("src/app.ts").toneClass).toBe("text-ring");
  expect(classifyFileIcon("package.json").toneClass).toBe("text-warning");
  expect(classifyFileIcon("assets/shot.png").toneClass).toBe("text-success");
  expect(classifyFileIcon("docs/report.pdf").toneClass).toBe("text-destructive");
});

test("workspace search and status validate Host responses and propagate transport errors", async () => {
  const scopeWith = (reply: () => Promise<unknown>) => ({
    project: { projectId: "p", serviceGeneration: "g" },
    target: { projectId: "p", threadId: "t" },
    host: { request: async <T,>() => (await reply()) as T },
  });

  await expect(
    searchWorkspace(
      scopeWith(async () => ({ entries: [{ path: "../escape", dir: false }], truncated: false })),
      "escape",
    ),
  ).rejects.toThrow("Invalid search response");

  expect(
    await readWorkspaceStatus(scopeWith(async () => ({ available: false, entries: [] }))),
  ).toEqual({ available: false, entries: [] });

  await expect(
    readWorkspaceStatus(
      scopeWith(async () => {
        throw Error("UNAVAILABLE");
      }),
    ),
  ).rejects.toThrow("UNAVAILABLE");
});

test("FilesPane hides dotfiles by default, reveals them sorted after normal entries on .* toggle, and shows calm empty state", async () => {
  const app = await open("./FilesExplorerProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
  });

  await app.waitFor("src");
  await app.waitFor("id:files.emptyPreview");
  expect(app.texts()).toContain("Select a file to preview");

  // 默认隐藏点文件：.agents / .claude / .codex / .env 不可见。
  expect(app.count(".agents")).toBe(0);
  expect(app.count(".claude")).toBe(0);
  expect(app.count(".codex")).toBe(0);
  expect(app.count(".env")).toBe(0);

  // 点击 .* 开关后显示点文件，且正常目录/文件排在点文件之前。
  await app.press("id:files.filter.hidden");
  await app.waitFor(".agents");
  await app.waitFor(".claude");
  await app.waitFor(".codex");
  await app.waitFor(".env");

  const texts = app.texts();
  const idxDocs = texts.indexOf("docs");
  const idxSrc = texts.indexOf("src");
  const idxReadme = texts.indexOf("README.md");
  const idxAgents = texts.indexOf(".agents");
  const idxClaude = texts.indexOf(".claude");
  const idxEnv = texts.indexOf(".env");
  expect(idxDocs >= 0 && idxSrc > idxDocs && idxReadme > idxSrc).toBe(true);
  expect(idxAgents > idxReadme && idxClaude > idxAgents && idxEnv > idxClaude).toBe(true);

  // 再次点击 .* 恢复隐藏。
  await app.press("id:files.filter.hidden");
  await app.waitUntil(() => app.count(".agents") === 0);
  expect(app.count(".claude")).toBe(0);
});

test("Explorer search calls Host search, collapse-all collapses folders, and Git badges + Changed-only filter work", async () => {
  const app = await open("./FilesExplorerProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
  });
  const eventsText = () =>
    app.texts().find((t) => t.includes("list:") || t.includes("search:") || t.includes("status:")) ??
    "";

  await app.waitFor("src");
  await app.waitFor("id:files.filter.changed");

  // 展开 src 并校验 Git 状态徽章（M / A / U）。
  await app.press("src");
  await app.waitFor("app.ts");
  await app.waitFor("newFeature.ts");
  expect(app.texts()).toContain("M");
  expect(app.texts()).toContain("A");
  expect(app.texts()).toContain("U");

  // Collapse all 收起全部展开目录。
  await app.press("id:files.collapseAll");
  await app.waitUntil(() => app.count("app.ts") === 0);

  // Changed-only 过滤仅展示有 Git 变更的文件（隐藏未变更的 README.md / package.json）。
  await app.press("id:files.filter.changed");
  await app.waitFor("app.ts");
  await app.waitFor("guide.md");
  expect(app.count("README.md")).toBe(0);
  expect(app.count("package.json")).toBe(0);
  await app.press("id:files.filter.changed");
  await app.waitFor("README.md");

  // Explorer 搜索调用 Host search RPC 并可清空恢复树。
  await app.type("id:files.search", "guide");
  await app.waitUntil(() => eventsText().includes("search:guide"));
  await app.waitFor("guide.md");
  await app.press("guide.md");
  await app.waitFor("id:files.markdown");
  expect(app.texts()).toContain("docs/guide.md");

  await app.press("id:files.search.clear");
  await app.waitFor("package.json");
});

test("non-Git workspace degrades gracefully while real Git status transport error is surfaced calmly", async () => {
  const nonGit = await open("./FilesExplorerProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { gitMode: "nongit" },
  });
  await nonGit.waitFor("src");
  await nonGit.waitUntil(() => nonGit.texts().some(t => t.includes("status:nongit")));
  expect(nonGit.count("id:files.filter.changed")).toBe(0);
  expect(nonGit.count("id:files.gitStatusError")).toBe(0);

  const errored = await open("./FilesExplorerProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { gitMode: "error" },
  });
  await errored.waitFor("src");
  await errored.waitFor("id:files.gitStatusError");
  expect(errored.count("id:files.filter.changed")).toBe(0);
});

test("rapid consecutive file switches stay race-free and stream click-to-right-pane reveals hidden target", async () => {
  const app = await open("./FilesExplorerProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
  });
  const eventsText = () =>
    app.texts().find((t) => t.includes("read:start:") || t.includes("list:")) ?? "";

  await app.waitFor("src");
  await app.press("src");
  await app.waitFor("slow.ts");
  await app.waitFor("fast.ts");

  // 连续快速切换：先点慢文件 slow.ts，再立即点快文件 fast.ts。
  await app.press("slow.ts");
  await app.waitUntil(() => eventsText().includes("read:start:src/slow.ts"));
  await app.press("fast.ts");
  await app.waitUntil(() => app.texts().includes("src/fast.ts"));
  await app.waitFor("id:files.editor");

  // 放行迟到的 slow.ts 响应：不得覆盖更新的选择 fast.ts。
  await app.press("id:probe.resumeSlow");
  await app.waitUntil(() => eventsText().includes("read:done:src/slow.ts"));
  expect(app.texts()).toContain("src/fast.ts");
  expect(app.texts().some((t) => t.includes("SLOW_STALE_READ"))).toBe(false);

  // 对话流点击打开点文件 .claude/settings.json:2：自动揭示树节点并在右侧预览区定位。
  await app.press("id:probe.openStreamDotfile");
  await app.waitUntil(() => app.texts().includes(".claude/settings.json"));
  await app.waitFor("id:files.editor");
  await app.waitFor("id:files.targetLine");
  expect(app.texts()).toContain("L2");
  expect(app.texts()).toContain(".claude");
  expect(app.texts()).toContain("settings.json");
});

async function explorer(storage: Record<string, string> = {}) {
  const app = await open("./FilesExplorerProbe.tsx", { platform: "macos", width: 1440, height: 900, storage });
  await app.waitFor("src");
  const saw = (event: string) => app.texts().some(text => text.includes(event));
  const row = (name: string) => app.accessibility("id:files.tree >> label:" + name);
  return { app, saw, row };
}

test("the first stream target reveals its file without listing the root twice", async () => {
  const { app } = await explorer();
  await app.press("id:probe.openStreamDotfile");
  await app.waitFor("id:files.targetLine");
  expect(app.texts()).toContain(".claude/settings.json");
  expect(app.texts()).toContain("settings.json");
  const events = app.texts("id:probe.events").join().split(" | ");
  expect(events.filter((event) => event === "list:").length).toBe(1);
  expect(events.filter((event) => event === "list:.claude").length).toBe(1);
});

for (const gitMode of ["{}", "[]", '{"error":"denied"}', '{"available":false}',
  '{"available":false,"entries":[],"error":"denied"}', '{"available":true,"entries":{}}',
  '{"available":false,"entries":[{"path":"a","status":"M"}]}', "FORBIDDEN", "DISCONNECTED"]) {
  test("Files shows Git status failure for " + gitMode, async () => {
    const { app, saw } = await explorer({ gitMode });
    await app.waitUntil(() => saw("status:" + gitMode));
    expect(app.count("id:files.gitStatusError")).toBe(1);
    expect(app.count("id:files.filter.changed")).toBe(0);
  });
}

test("Files sends 256 Unicode scalars and distinguishes 257 from no matches", async () => {
  const { app, saw } = await explorer();
  const query = "𠀀".repeat(256);
  await app.type("id:files.search", query);
  await app.waitFor("No matching files");
  expect(saw("search:" + query)).toBe(true);
  await app.type("id:files.search", "x");
  await app.waitFor("Use at most 256 characters");
  expect(app.count("No matching files")).toBe(0);
  expect(saw("search:" + query + "x")).toBe(false);
});

for (const stream of [true, false]) {
  test("Collapse and newer selection cancel a delayed " + (stream ? "stream reveal" : "search directory"), async () => {
    const { app, saw, row } = await explorer({ holdDocs: "yes" });
    await app.press("src");
    await app.waitFor("slow.ts");
    if (stream) {
      await app.press("slow.ts");
      await app.waitFor("id:files.loading");
      await app.press("id:probe.openStreamGuide");
    } else {
      await app.type("id:files.search", "docs");
      await app.waitUntil(() => saw("search:docs"));
      await app.waitFor("label:docs");
      await app.press("label:docs");
    }
    await app.waitUntil(() => saw("list:docs"));
    await app.press("id:files.collapseAll");
    const winner = stream ? "src" : "package.json";
    await app.press(winner);
    if (stream) await app.press("id:probe.resumeSlow");
    const before = app.layout("label:" + winner)!;
    await app.press("id:probe.resumeList");
    await app.waitUntil(() => saw("listed:docs"));
    expect(row("docs")?.expanded).toBe(false);
    expect(row(winner)?.selected).toBe(true);
    expect(app.layout("label:" + winner)?.y).toBe(before.y);
    expect(app.count("guide.md")).toBe(0);
    expect(saw("read:start:docs/guide.md")).toBe(false);
    await app.waitFor("id:files.editor");
    expect(app.texts()).toContain(stream ? "src/slow.ts" : "package.json");
    expect(app.count("id:files.loading")).toBe(0);
  });
}

test("Collapse alone cancels a pending reveal and preserves the completed folder cache", async () => {
  const { app, saw, row } = await explorer({ holdDocs: "yes" });
  await app.press("id:probe.openStreamGuide");
  await app.waitUntil(() => saw("list:docs"));
  await app.press("id:files.collapseAll");
  await app.press("id:probe.resumeList");
  await app.waitUntil(() => saw("listed:docs"));
  expect(row("docs")?.expanded).toBe(false);
  expect(app.count("id:files.emptyPreview")).toBe(1);
  expect(saw("read:start:docs/guide.md")).toBe(false);
  await app.press("docs");
  await app.waitFor("guide.md");
});

for (const first of [true, false]) {
  test("Files clears stale rows while searching " + (first ? "from the tree" : "between queries"), async () => {
    const query = first ? "guide" : "docs/";
    const { app, saw } = await explorer({ holdSearch: query });
    if (!first) {
      await app.type("id:files.search", "docs");
      await app.waitFor("guide.md");
    }
    await app.type("id:files.search", first ? query : "/");
    if (app.count("label:docs")) await app.press("label:docs");
    expect(saw("read:start:docs")).toBe(false);
    expect(app.count("label:docs")).toBe(0);
    await app.waitUntil(() => saw("search:" + query));
    expect(app.count("guide.md")).toBe(0);
    await app.press("id:probe.resumeSearch");
    await app.waitFor("guide.md");
  });
}

test("Changed ancestors do not expand unloaded folders in the normal tree", async () => {
  const { app, row, saw } = await explorer();
  await app.press("id:files.filter.changed");
  await app.waitFor("guide.md");
  await app.press("id:files.filter.changed");
  await app.waitFor("README.md");
  expect(row("docs")?.expanded).toBe(false);
  expect(saw("list:docs")).toBe(false);
  await app.press("docs");
  await app.waitFor("guide.md");
  expect(saw("list:docs")).toBe(true);
});
