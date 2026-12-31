import { expect, test } from "nsh/test";
import { BrowserPool } from "../features/browser/pool";
import { normalizeBrowserAddress } from "../features/browser/address";
import type { BrowserPort } from "../features/browser/port";

function fixture() {
  const live = new Set<string>();
  const port: BrowserPort = {
    register(view) {
      expect(live.has(view.slotToken)).toBe(false);
      live.add(view.slotToken);
      expect(live.size <= 4).toBe(true);
    },
    release(view) {
      expect(live.delete(view.slotToken)).toBe(true);
    },
    async send() {
      return {};
    },
  };
  return { pool: new BrowserPool(port), live };
}

test("browser address accepts port shorthand and rejects non-web schemes or credentials", () => {
  expect(normalizeBrowserAddress(":5173/docs")).toEqual({
    ok: true,
    url: "http://localhost:5173/docs",
    origin: "http://localhost:5173",
  });
  for (const url of [
    "blob:https://a.org",
    "javascript:1",
    "data:,x",
    "file:///tmp",
    "areal://chat",
    "https://user:a@host/",
    "https://@host",
    "https://host\\@evil.com",
    "http://a\nb",
  ]) {
    expect(normalizeBrowserAddress(url).ok).toBe(false);
  }
});

test("cross-project four-view LRU restores GET location only with a new generation", () => {
  const { pool, live } = fixture();
  const first = pool.open("a");
  first.state = {
    url: "https://example.org/path?token=abc#secret",
    title: "A",
    scrollY: 304,
    canGoBack: true,
  };
  first.draft = "private draft";
  const original = first.view;
  const secret = pool.open("a", true);
  const second = pool.open("b");
  const other = pool.open("b");
  pool.activate(second);
  expect(pool.current("a")).toBe(secret);
  expect(pool.current("b")).toBe(second);
  const fifth = pool.open("b");
  expect(first.view).toBe(undefined);
  expect(first.draft).toBe(undefined);
  expect(first.state).toEqual({ url: "https://example.org/path", title: "A", scrollY: 304 });
  expect(!!secret.view).toBe(true);
  expect(live.size).toBe(4);
  pool.activate(first);
  expect(first.view?.viewGen === original?.viewGen).toBe(false);
  expect(first.pendingUrl).toBe("https://example.org/path");
  expect(first.restoreScroll).toBe(304);
  expect(other.view).toBe(undefined);
  expect(pool.current("b")).toBe(fifth);
  pool.dispose();
  expect(live.size).toBe(0);
});

test("a terminated tab can be evicted once WebKit releases the dialog and popup pin", () => {
  const { pool, live } = fixture();
  const tab = pool.open("a");
  tab.state = { pinned: true, dialog: { kind: "confirm", message: "pending", initial: "" } };
  for (let i = 0; i < 3; i++) pool.open("a", true);
  expect(() => pool.open("a")).toThrow("Close a busy or private tab");
  tab.state = { pinned: false, error: "ERR_NSH_WEBVIEW_TERMINATED" };
  pool.open("a");
  expect(tab.view).toBe(undefined);
  expect(live.size).toBe(4);
  pool.dispose();
});

test("private, busy and dialog tabs remain live at capacity and are erased on close", () => {
  const { pool, live } = fixture();
  const secret = pool.open("a", true);
  pool.open("b").state.pinned = true;
  pool.open("b").state.loading = true;
  pool.open("c").busy = true;
  expect(() => pool.open("d")).toThrow("Close a busy or private tab");
  expect(live.size).toBe(4);
  expect(pool.tabs.length).toBe(4);
  pool.close(secret);
  expect(pool.current("a")).toBe(undefined);
  expect(pool.tabs.includes(secret)).toBe(false);
  pool.open("d");
  expect(live.size).toBe(4);
  pool.dispose();
});

test("agent admission preserves human tabs and waits for revoke before replacing an idle view", async () => {
  const { pool, live } = fixture();
  const human = pool.open("p");
  const secret = pool.open("p",true);
  const owner = (threadId:string) => ({pageId:threadId, threadId, acquisition:threadId, serviceGen:"g"});
  const a = await pool.acquire("p",owner("a"),async () => false);
  const b = await pool.acquire("p",owner("b"),async () => false);
  expect(a.ownerKind).toBe("agent");
  expect(a.view === b.view).toBe(false);
  const before = a.view;
  let code = "";
  try { await pool.acquire("p",owner("c"),async () => true); }
  catch (e) { code = (e as Error).message; }
  expect(code).toBe("BROWSER_CAPACITY_BUSY");
  a.pinned = false;
  const c = await pool.acquire("p",owner("c"),async (victim) => {
    expect(victim === a).toBe(true);
    expect(live.has(before!.slotToken)).toBe(true);
    expect(victim.pinned).toBe(true);
    return true;
  });
  expect(a.view).toBe(undefined);
  expect(c.view?.viewGen === before?.viewGen).toBe(false);
  expect(live.size).toBe(4);
  expect(human.view !== undefined && secret.view !== undefined && b.view !== undefined).toBe(true);
  pool.dispose();
});

import { createThreadPersistenceStore } from "../app-shell/AppShell";

test("picker discards a queued attachment after switch and releases the stale draft chain", async () => {
  const disk = new Map<string, string>();
  let unblock!: () => void;
  let reads = 0;
  const store = createThreadPersistenceStore("picker-fence", {
    async getItem(key) {
      if (++reads === 1) await new Promise<void>(resolve => { unblock = resolve; });
      return disk.get(key) ?? null;
    },
    async setItem(key, value) { disk.set(key,value); },
  });
  let mount = 1;
  const pending = store.mutateDraft!("project","a",{
    kind:"set_attachments",
    attachments:[{type:"image",name:"picked.png",mimeType:"image/png",url:"areal://blob/"+"a".repeat(64)}],
    current:() => mount === 1,
  });
  mount++;
  await store.mutateDraft!("project","b",{kind:"set_text",text:"draft b"});
  unblock();
  await pending;
  await store.flush();
  expect(disk.size).toBe(1);
  expect((await store.loadDraft("project","b"))?.text).toBe("draft b");
  expect(await store.loadDraft("project","a")).toBe(null);
  expect(reads).toBe(3);
});

test("evicting a selected agent leaves its project's human tab hibernated", async () => {
  const { pool, live } = fixture();
  const owner = (threadId: string) => ({ pageId: threadId, threadId, acquisition: threadId, serviceGen: "g" });
  const human = pool.open("a");
  const agent = await pool.acquire("a", owner("old"), async () => false);
  agent.pinned = false;
  for (let i = 0; i < 3; i++) pool.open("b");
  expect(human.view).toBe(undefined);
  expect(pool.current("a") === agent).toBe(true);
  let revoked = 0;
  const next = await pool.acquire("b", owner("new"), async (victim) => {
    expect(victim === agent).toBe(true);
    revoked++;
    return true;
  });
  expect(revoked).toBe(1);
  expect(pool.current("a") === human).toBe(true);
  expect(human.view).toBe(undefined);
  expect(pool.tabs.includes(agent)).toBe(false);
  expect(live.has(next.view!.slotToken)).toBe(true);
  expect(live.size).toBe(4);
  pool.dispose();
});
