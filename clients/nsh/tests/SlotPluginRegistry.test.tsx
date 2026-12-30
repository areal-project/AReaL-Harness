import { expect, open, test } from "nsh/test";

test("SlotContext & declarative registry: cold start activation, Project A -> B -> A stale-write prevention, CJK IME safety, co-located i18n, and unmount cleanup", async () => {
  const app = await open("./SlotPluginRegistryProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
  });

  const logs = () => app.texts("id:probe.log").join(",").split(",").filter(Boolean);

  await app.waitFor("Loaded proj-a/thread-a");

  // 1. Cold start: Project A starts unactivated (serviceGeneration === null).
  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.tab.plugin:scratchpad");
  await app.press("id:workbench.tab.plugin:scratchpad");
  await app.waitFor("id:plugin.notes.pane");
  expect(app.texts("id:plugin.notes.meta").join("")).toBe("proj-a|cold");
  expect(app.count("id:plugin.notes.cold")).toBe(1);

  // Co-located feature i18n.ts reactive locale switch (en -> zh-CN -> en).
  await app.press("id:probe.localeZh");
  await app.waitUntil(() => app.texts("id:plugin.notes.title").includes("速记板"));
  await app.press("id:probe.localeEn");
  await app.waitUntil(() => app.texts("id:plugin.notes.title").includes("Scratchpad"));

  // Activating Project A disposes cold SlotContext (isCurrent=false) and remounts with svc-a-1 + opens watch.
  await app.press("id:probe.activateA");
  await app.waitUntil(() => app.texts("id:plugin.notes.meta").join("") === "proj-a|svc-a-1");
  expect(app.count("id:plugin.notes.cold")).toBe(0);
  expect(logs()).toContain("pane.dispose:proj-a:cold:current=false");
  expect(
    logs().some((entry) => entry.startsWith("watch.open:proj-a:svc-a-1:")),
  ).toBe(true);

  // Discard cold-visit resolver key and re-capture A1 -> B -> A2 transition cleanly:
  // First trigger CommandAction on Project A via shortcut while NOT composing.
  await app.press("id:probe.shortcutCmd");
  await app.waitUntil(() => logs().some((entry) => entry.startsWith("cmd.start:proj-a:")));

  // 2. CJK IME composition safety:
  // (a) Main composer IME composition blocks both RightPaneTab registerShortcut and CommandAction shortcuts, AND blocks focus theft!
  await app.press("id:probe.composerImeOn");
  const logLenBeforeIme = logs().length;
  await app.press("id:probe.shortcutPane");
  await app.press("id:probe.shortcutCmd");
  await app.press("id:plugin.notes.tryStealFocus");
  const duringComposerIme = logs().slice(logLenBeforeIme);
  expect(duringComposerIme).toContain("dispatch.mod+j:false");
  expect(duringComposerIme).toContain("dispatch.cmd:false");
  expect(duringComposerIme).toContain("focus.blocked:ime_composing");
  expect(duringComposerIme.some((e) => e.startsWith("pane.shortcut:"))).toBe(false);
  await app.press("id:probe.composerImeOff");

  // (b) Slot's own focusScope.setComposing(true) also blocks shortcuts; ending composition restores dispatch.
  await app.press("id:plugin.notes.imeStart");
  await app.press("id:probe.shortcutPane");
  expect(logs().at(-1)).toBe("dispatch.mod+j:false");
  await app.press("id:plugin.notes.imeEnd");
  await app.press("id:probe.shortcutPane");
  await app.waitUntil(() => logs().some((e) => e.startsWith("pane.shortcut:proj-a:")));

  // 3. Project A -> Project B -> Project A switch (`D4`):
  // Leave slot composing ON before switching A -> B to verify disposal automatically clears slot IME lock!
  await app.press("id:plugin.notes.imeStart");
  await app.press("id:sidebar.thread/proj-b/thread-b");
  await app.waitFor("Loaded proj-b/thread-b");
  await app.press("id:workbench.tab.plugin:scratchpad");
  await app.waitUntil(() => app.texts("id:plugin.notes.meta").join("") === "proj-b|svc-b-1");

  // Prior Project A pane watch was unsubscribed and CommandAction context was disposed on A -> B!
  expect(logs()).toContain("pane.dispose:proj-a:svc-a-1:current=false");
  expect(logs()).toContain("cmd.dispose:proj-a:current=false");
  expect(logs().some((e) => e.startsWith("watch.close:"))).toBe(true);

  // Slot IME lock from unmounted Project A did NOT wedge Project B shortcuts!
  await app.press("id:probe.shortcutPane");
  await app.waitUntil(() => logs().some((e) => e.startsWith("pane.shortcut:proj-b:")));

  // Switch BACK to Project A (A -> B -> A)!
  await app.press("id:sidebar.thread/proj-a/thread-a");
  await app.waitFor("Loaded proj-a/thread-a");
  await app.press("id:workbench.tab.plugin:scratchpad");
  await app.waitUntil(() => app.texts("id:plugin.notes.meta").join("") === "proj-a|svc-a-1");

  // Resolve late async completions from the earlier Project A visit (before B): MUST be dropped as stale!
  await app.press("id:probe.resolveFirstA");
  await app.press("id:probe.resolveCmdA");
  await app.waitUntil(() => logs().some((e) => e.startsWith("async.dropped_stale:proj-a:")));
  expect(logs().some((e) => e.startsWith("cmd.dropped_stale:proj-a:"))).toBe(true);
  expect(app.texts("id:plugin.notes.banner").join("")).toBe("none");

  // Meanwhile, the current Project A visit (visit[2] after A -> B -> A) IS current and commits cleanly!
  await app.press("id:probe.resolveSecondA");
  await app.waitUntil(() => logs().some((e) => e.startsWith("async.commit:proj-a:")));
  expect(app.texts("id:plugin.notes.banner").join("").startsWith("applied:proj-a:")).toBe(true);

  // 4. SettingsSection declarative slot + unmount cleanup:
  await app.press("id:probe.openSettingsPlugin");
  await app.waitUntil(() => logs().includes("settings.mount:proj-a:svc-a-1"));
  await app.press("id:probe.closeSettingsPlugin");
  await app.waitUntil(() => logs().includes("settings.dispose:proj-a:current=false"));

  // 5. Full AppShell unmount disposes active RightPaneTab slot, unbinds shortcuts, and closes domain subscription!
  const watchesOpenedBeforeUnmount = logs().filter((e) => e.startsWith("watch.open:")).length;
  await app.press("id:probe.unmountShell");
  await app.waitFor("id:probe.unmounted");
  await app.waitUntil(
    () => logs().filter((e) => e.startsWith("watch.close:")).length === watchesOpenedBeforeUnmount,
  );
  await app.press("id:probe.shortcutPane");
  expect(logs().at(-1)).toBe("dispatch.mod+j:false");
});

test("Bookmarks command, IME guard, add, filter, jump, A -> B -> A, remove and close", async () => {
  const app = await open("./SlotPluginRegistryProbe.tsx", { platform: "macos", width: 1440, height: 1024 });
  await app.waitFor("Loaded proj-a/thread-a");
  await app.press("id:probe.activateA");
  await app.press("id:probe.composerImeOn");
  await app.press("id:probe.bookmarks");
  expect(app.count("id:bookmarks.pane")).toBe(0);
  await app.press("id:probe.composerImeOff");
  await app.press("id:probe.bookmarks");
  await app.waitFor("Pin a file or line to return to it later.");
  await app.press("id:probe.localeZh");
  await app.waitFor("添加书签");
  await app.type("id:bookmarks.path", "src/main.rs:2");
  await app.type("id:bookmarks.label", "入口");
  await app.type("id:bookmarks.note", "trace");
  await app.press("id:bookmarks.add");
  await app.waitFor("入口");
  await app.type("id:bookmarks.search", "trace");
  await app.waitFor("id:bookmarks.jump");
  await app.type("id:bookmarks.search", "-missing");
  await app.waitFor("没有匹配的书签。");
  await app.clear("id:bookmarks.search");
  await app.press("id:bookmarks.jump");
  await app.waitFor("id:files.targetLine");
  expect(app.texts("id:files.currentPath")).toContain("src/main.rs");
  expect(app.texts("id:files.targetLine")).toContain("L2");
  await app.press("id:probe.bookmarks");
  await app.waitFor("id:bookmarks.jump");
  await app.press("id:sidebar.thread/proj-b/thread-b");
  await app.waitFor("Loaded proj-b/thread-b");
  await app.press("id:workbench.tab.plugin:bookmarks");
  await app.waitFor("为文件或代码行添加书签，方便下次跳回。");
  expect(app.count("id:bookmarks.jump")).toBe(0);
  await app.press("id:sidebar.thread/proj-a/thread-a");
  await app.waitFor("Loaded proj-a/thread-a");
  await app.press("id:workbench.tab.plugin:bookmarks");
  await app.waitFor("入口");
  await app.press("id:bookmarks.remove");
  await app.waitFor("为文件或代码行添加书签，方便下次跳回。");
  await app.press("id:probe.bookmarks");
  await app.waitUntil(() => app.count("id:bookmarks.pane") === 0);
  await app.press("id:probe.bookmarks");
  await app.waitFor("为文件或代码行添加书签，方便下次跳回。");
  const events = app.texts("id:probe.log").join("").split(",");
  expect(events.filter(event => event === "domain.bookmarks.upsert:proj-a").length).toBe(1);
  expect(events).toContain("bookmarks.receipt");
  expect(events).toContain("domain.bookmarks.remove:proj-a");
});
