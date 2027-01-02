import { test, expect, open, type LayoutTreeNode } from "nsh/test";
import { createThreadPersistenceStore, type DraftStorageBackend } from "../app-shell/AppShell";
import { displayBrowserHost, normalizeBrowserAddress } from "../features/browser/address";
import { validateHttpUrl } from "../shared/urls";

test("Browser address normalization and location display match Electron browserAddress/displayHost", () => {
  expect(normalizeBrowserAddress("https://example.com/docs?q=1")).toEqual({
    ok: true,
    url: "https://example.com/docs?q=1",
    origin: "https://example.com",
  });
  expect(normalizeBrowserAddress("google.com")).toEqual({
    ok: true,
    url: "https://google.com/",
    origin: "https://google.com",
  });
  expect(normalizeBrowserAddress("localhost:3000/app")).toEqual({
    ok: true,
    url: "http://localhost:3000/app",
    origin: "http://localhost:3000",
  });
  expect(normalizeBrowserAddress("javascript:alert(1)").ok).toBe(false);
  expect(normalizeBrowserAddress("file:///etc/passwd").ok).toBe(false);
  expect(normalizeBrowserAddress("https://user:pass@example.com/").ok).toBe(false);
  expect(validateHttpUrl("google.com").ok).toBe(false);
  expect(displayBrowserHost("https://www.example.com/docs?secret=1")).toBe("example.com");
});

test("Per-thread persistence store survives component unmount during delayed load and merges queued draft mutations atomically", async () => {
  const key = JSON.stringify(["areal:nsh", "r6-store-unit", "draft", "p1", "t1"]);
  const disk = new Map<string, string>([
    [
      key,
      JSON.stringify({
        text: "Persisted body",
        revision: 4,
        attachments: [
          { type: "file", name: "doc.pdf", url: "file:///doc.pdf", mimeType: "application/pdf" },
        ],
      }),
    ],
  ]);
  let releaseRead!: () => void;
  const backend: DraftStorageBackend = {
    async getItem(k) {
      if (k === key) {
        await new Promise<void>((r) => {
          releaseRead = r;
        });
      }
      return disk.get(k) ?? null;
    },
    async setItem(k, v) {
      disk.set(k, v);
    },
  };
  const store = createThreadPersistenceStore("r6-store-unit", backend);
  const loadPromise = store.loadDraft("p1", "t1");
  const mutatePromise = store.mutateDraft!("p1", "t1", { kind: "set_text", text: "Updated body" });
  releaseRead();
  await Promise.all([loadPromise, mutatePromise]);
  await store.flush();
  const saved = JSON.parse(disk.get(key)!);
  expect(saved.text).toBe("Updated body");
  expect(saved.revision).toBe(5);
  expect(saved.attachments.length).toBe(1);
});

test("Browser discloses shared sign-ins only on contextual actions and keeps shared data controls out of incognito", async () => {
  const app = await open("./visual/ProdChatApp.tsx", {
    platform: "macos",
    width: 1120,
    height: 740,
    host: { params: { browserFixture: true } },
  });
  await app.waitFor("id:chat.turn/turn-1/a1");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.toolbar");
  const shared = "Browser tabs share sign-in sessions across projects in this app.";
  // Blank regular tab must not stamp a permanent cookie notice strip below the URL bar.
  expect(app.count("id:browser.profileNotice")).toBe(0);
  await app.type("id:browser.url", ":5173");
  await app.submit("id:browser.url");
  await app.waitFor("AReaL Local Fixture");
  expect(app.count("id:browser.profileNotice")).toBe(0);
  await app.press("id:browser.clear");
  await app.waitFor("Clearing site data can sign you out across projects in this app.");
  // Clicking + opens a normal new tab immediately in 1 click without any chooser bar or shared-session notice.
  await app.press("id:browser.add");
  expect(app.count("id:browser.new")).toBe(0);
  expect(app.count("id:browser.profileNotice")).toBe(0);
  expect(app.texts().includes(shared)).toBe(false);
  expect(app.enabled("id:browser.clear")).toBe(true);
  // Incognito tab remains cleanly accessible via the toolbar overflow menu.
  await app.press("id:browser.more");
  await app.waitFor("id:browser.private");
  await app.press("id:browser.private");
  await app.waitFor("This incognito tab keeps its cookies separate.");
  expect(app.enabled("id:browser.clear")).toBe(false);
  expect(app.texts().includes(shared)).toBe(false);
  await app.press("id:browser.add");
  expect(app.count("id:browser.profileNotice")).toBe(0);
  expect(app.enabled("id:browser.clear")).toBe(true);
});

test("Browser toolbar imports site cookies with shared-profile disclosure and disables import on blank or incognito tabs", async () => {
  const app = await open("./visual/ProdChatApp.tsx", {
    platform: "macos",
    width: 1120,
    height: 740,
    host: { params: { browserFixture: true } },
  });
  await app.waitFor("id:chat.turn/turn-1/a1");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.toolbar");
  // Blank persistent tab: import is disabled.
  expect(app.enabled("id:browser.importCookies")).toBe(false);

  // Navigate to a valid http URL: import becomes enabled and shows shared-profile status.
  await app.type("id:browser.url", ":5173");
  await app.submit("id:browser.url");
  await app.waitFor("AReaL Local Fixture");
  expect(app.enabled("id:browser.importCookies")).toBe(true);
  await app.press("id:browser.importCookies");
  await app.waitFor("Imported 2 cookies for this site into the shared browser profile.");

  // Keychain denial reports zero writes clearly.
  await app.clear("id:browser.url");
  await app.type("id:browser.url", ":5173/denied");
  await app.submit("id:browser.url");
  await app.waitFor("AReaL Denied Fixture");
  await app.press("id:browser.importCookies");
  await app.waitFor("Keychain access was denied. No cookies were imported.");

  // A -> B navigation between UI poll and native admission cancels via bound (docEpoch, origin).
  await app.clear("id:browser.url");
  await app.type("id:browser.url", ":5173/stale");
  await app.submit("id:browser.url");
  await app.waitFor("AReaL Stale Fixture");
  await app.press("id:browser.importCookies");
  await app.waitFor("Cookie import was cancelled because the page changed.");

  // Timeout/cancellation after partial commit surfaces the exact partial written count.
  await app.clear("id:browser.url");
  await app.type("id:browser.url", ":5173/partial-timeout");
  await app.submit("id:browser.url");
  await app.waitFor("AReaL Partial Timeout Fixture");
  await app.press("id:browser.importCookies");
  await app.waitFor("Cookie import timed out after writing 1 cookies into the shared browser profile.");

  await app.clear("id:browser.url");
  await app.type("id:browser.url", ":5173/partial-cancelled");
  await app.submit("id:browser.url");
  await app.waitFor("AReaL Partial Cancelled Fixture");
  await app.press("id:browser.importCookies");
  await app.waitFor("Cookie import was cancelled after writing 1 cookies into the shared browser profile.");

  // Incognito tab keeps import disabled even after loading an http URL.
  await app.press("id:browser.more");
  await app.waitFor("id:browser.private");
  await app.press("id:browser.private");
  await app.waitFor("This incognito tab keeps its cookies separate.");
  expect(app.enabled("id:browser.importCookies")).toBe(false);
  await app.type("id:browser.url", ":5173");
  await app.submit("id:browser.url");
  await app.waitFor("AReaL Local Fixture");
  expect(app.enabled("id:browser.importCookies")).toBe(false);
});

test("Native Browser keeps command failures across state polls until the next command", async () => {
  const app = await open("./visual/ProdChatApp.tsx", {
    platform: "macos",
    width: 1120,
    height: 740,
    host: { params: { browserFixture: true } },
  });
  await app.waitFor("id:chat.turn/turn-1/a1");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.tabs");
  for (const [op, error] of [
    ["inspect", "Use Safari’s Develop menu to inspect this tab"],
    ["external", "Cannot open URL"],
    ["clearSiteData", "Invalid site"],
    ["reload", "Browser unavailable"],
  ]) {
    if (op === "clearSiteData") {
      await app.press("id:browser.clear");
      await app.press("Clear this site");
    } else await app.press("id:browser." + op);
    await app.waitFor(op + " polled");
    expect(app.texts().includes(error)).toBe(true);
  }
  await app.type("id:browser.url", ":5173");
  await app.submit("id:browser.url");
  await app.waitFor("AReaL Local Fixture");
  expect(app.count("id:browser.error")).toBe(0);
});

test("Native Browser validates URLs without Chromium recovery, takeover, or untrusted citations", async () => {
  const app = await open("./visual/ProdChatApp.tsx", {
    platform: "macos",
    width: 1120,
    height: 740,
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.pane");
  await app.waitFor("id:browser.tabs");

  const texts = app.texts();
  expect(texts.some((t) => t.includes("Built-in Browser"))).toBe(false);
  expect(texts.some((t) => t.includes("Untrusted citation"))).toBe(false);
  expect(app.count("id:browser.cite")).toBe(0);
  expect(app.count("id:browser.runtime.install")).toBe(0);

  // 1. 非法协议 -> 行内报错并保留空态。
  await app.type("id:browser.url", "javascript:alert(1)");
  await app.press("id:browser.go");
  await app.waitFor("id:browser.error");
  expect(app.count("id:browser.tabs")).toBe(1);

  // 2. 失败后重试裸域名 google.com（点击 Go）-> 归一化为 https://google.com/ 且保留原生标签并清除报错。
  await app.clear("id:browser.url");
  await app.type("id:browser.url", "google.com");
  await app.press("id:browser.go");
  await app.waitFor("id:browser.viewport");
  expect(app.value("id:browser.url")).toBe("https://google.com/");
  expect(app.count("id:browser.error")).toBe(0);
  expect(app.count("id:browser.control.toggle")).toBe(0);
  await app.clear("id:browser.url");
  await app.type("id:browser.url", ":5173");
  await app.submit("id:browser.url");
  expect(app.value("id:browser.url")).toBe("http://localhost:5173/");
});

function findTestIds(roots: LayoutTreeNode[], prefix: string): string[] {
  const out: string[] = [];
  const walk = (node: LayoutTreeNode) => {
    if (node.testID?.startsWith(prefix)) out.push(node.testID);
    for (const child of node.children ?? []) walk(child);
  };
  for (const root of roots) walk(root);
  return out;
}

test("Browser tab strip bounds single-tab width (Alma 3A) and keeps + immediately trailing", async () => {
  const app = await open("./visual/ProdChatApp.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    host: { params: { browserFixture: true } },
  });
  await app.waitFor("id:chat.turn/turn-1/a1");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.tabs");
  await app.type("id:browser.url", ":5173");
  await app.submit("id:browser.url");
  await app.waitFor("AReaL Local Fixture");

  const container = app.layout("id:browser.tabs")!;
  const chipIds = findTestIds(app.layoutTree(), "browser.tabChip.");
  expect(chipIds.length).toBe(1);
  const tabBox = app.layout("id:" + chipIds[0])!;
  const plusBox = app.layout("id:browser.add")!;

  expect(container.width).toBeGreaterThanOrEqual(400);
  expect(tabBox.width).toBeLessThanOrEqual(220);
  expect(tabBox.width).toBeLessThan(container.width * 0.55);
  expect(plusBox.x - (tabBox.x + tabBox.width)).toBeLessThanOrEqual(16);
  expect(plusBox.x).toBeGreaterThanOrEqual(tabBox.x + tabBox.width - 1);

  // Opening a second tab in 1 click keeps both bounded and + immediately trailing the second tab.
  await app.press("id:browser.add");
  const twoChipIds = findTestIds(app.layoutTree(), "browser.tabChip.");
  expect(twoChipIds.length).toBe(2);
  const firstChip = app.layout("id:" + twoChipIds[0])!;
  const secondChip = app.layout("id:" + twoChipIds[1])!;
  const plusAfterTwo = app.layout("id:browser.add")!;
  expect(firstChip.width).toBeLessThanOrEqual(220);
  expect(secondChip.width).toBeLessThanOrEqual(220);
  expect(plusAfterTwo.x - (secondChip.x + secondChip.width)).toBeLessThanOrEqual(16);
});
