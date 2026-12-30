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
