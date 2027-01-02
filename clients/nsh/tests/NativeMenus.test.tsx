import { expect, open, test } from "nsh/test";
import type { MenuItem } from "nsh/desktop";
import { buildDockMenuItems, registerDockMenu, shellActions } from "../app-shell/actions";
import { PANEL_LAYOUT_SPRING, animatePanelLayout, setAnimatedToggle } from "../ui-kit/design";
import {
  FLOATING_BACKDROP_FILTER,
  FLOATING_GLASS_EFFECT,
  floatingPillStyle,
  setTransparentNavigation,
  transparentNavigation,
} from "../ui-kit/material";
import { tokens } from "../ui-kit/desktopTokens";
import {
  canUseNativeContextMenu,
  mapRowActionsToNativeMenuItems,
} from "../ui-kit/Workbench";

test("mapRowActionsToNativeMenuItems preserves SF Symbols, destructive, disabled, shortcut, separators, and dispatches handlers", () => {
  const dispatched: string[] = [];
  const mapped = mapRowActionsToNativeMenuItems([
    { label: "Pin", symbol: "pin", onSelect: () => dispatched.push("pin") },
    { label: "Rename", symbol: "pencil", shortcut: "mod+r", onSelect: () => dispatched.push("rename") },
    { label: "Archive", symbol: "archivebox", disabled: true, onSelect: () => dispatched.push("archive") },
    {
      label: "Delete",
      symbol: "trash",
      destructive: true,
      separatorBefore: true,
      onSelect: () => dispatched.push("delete"),
    },
  ]);

  expect(mapped.length).toBe(5);
  expect(mapped[0]).toMatchObject({ label: "Pin", symbol: "pin" });
  expect(mapped[1]).toMatchObject({ label: "Rename", symbol: "pencil", shortcut: "mod+r" });
  expect(mapped[2]).toMatchObject({ label: "Archive", symbol: "archivebox", disabled: true });
  expect(mapped[3]).toEqual({ type: "separator" });
  expect(mapped[4]).toMatchObject({ label: "Delete", symbol: "trash", destructive: true });

  for (const item of mapped) {
    if ("onSelect" in item && typeof item.onSelect === "function") {
      item.onSelect();
    }
  }
  expect(dispatched).toEqual(["pin", "rename", "archive", "delete"]);
});

test("canUseNativeContextMenu enables AppKit popup only on live macOS desktop outside headless runs", () => {
  expect(
    canUseNativeContextMenu({ os: "macos", available: true, hasPopup: true, headless: false }),
  ).toBe(true);
  expect(
    canUseNativeContextMenu({ os: "macos", available: true, hasPopup: true, headless: true }),
  ).toBe(false);
  expect(
    canUseNativeContextMenu({ os: "linux", available: true, hasPopup: true, headless: false }),
  ).toBe(false);
  expect(
    canUseNativeContextMenu({ os: "macos", available: false, hasPopup: true, headless: false }),
  ).toBe(false);
  expect(
    canUseNativeContextMenu({ os: "macos", available: true, hasPopup: false, headless: false }),
  ).toBe(false);
});

test("RowMenu with nativePopup invokes Menu.popup and dispatches selected item cleanly", async () => {
  const app = await open("./NativeMenuProbe.tsx", {
    platform: "macos",
    width: 640,
    height: 420,
  });
  await app.waitFor("id:nativeMenu.trigger");
  await app.rightClick("id:nativeMenu.trigger");
  const menu = app.menu();
  expect(menu).not.toBeNull();
  expect(menu?.map((entry) => entry.label)).toEqual(["Pin", "Rename", "Archive", "Delete"]);
  expect(menu?.find((entry) => entry.label === "Archive")?.disabled).toBe(true);
  await app.chooseMenuItem("Delete");
  await app.waitFor("deleted");
});

test("registerDockMenu registers macOS Dock menu with shared command handlers and cleans up safely", () => {
  const events: string[] = [];
  const actions = shellActions(
    () => events.push("search"),
    () => events.push("create"),
    () => events.push("find"),
    () => events.push("step"),
  );
  const surfaceActions = [
    {
      id: "settings" as const,
      label: "Settings…",
      shortcut: "mod+,",
      onSelect: () => events.push("settings"),
    },
    {
      id: "tasks" as const,
      label: "Automations",
      onSelect: () => events.push("tasks"),
    },
  ];

  const built = buildDockMenuItems(actions, surfaceActions);
  expect(built.map((item) => ("label" in item ? item.label : ""))).toEqual([
    "New conversation",
    "Settings…",
  ]);
  expect(built[0]).toMatchObject({ symbol: "square.and.pencil", shortcut: "mod+n" });
  expect(built[1]).toMatchObject({ symbol: "gearshape", shortcut: "mod+," });

  const calls: Array<readonly (MenuItem | null | undefined | false)[] | null> = [];
  const dispose = registerDockMenu(actions, surfaceActions, {
    os: "macos",
    available: true,
    hasMainWindow: () => true,
    setDockMenu: (items) => calls.push(items),
  });
  expect(calls.length).toBe(1);
  const registered = calls[0] ?? [];
  for (const item of registered) {
    if (item && "onSelect" in item && typeof item.onSelect === "function") {
      item.onSelect();
    }
  }
  expect(events).toEqual(["create", "settings"]);

  dispose();
  expect(calls.length).toBe(2);
  expect(calls[1]).toBeNull();

  // Safely skipped on non-macOS or when main window is unavailable.
  const skipped: unknown[] = [];
  registerDockMenu(actions, surfaceActions, {
    os: "linux",
    available: true,
    hasMainWindow: () => true,
    setDockMenu: (items) => skipped.push(items),
  });
  registerDockMenu(actions, surfaceActions, {
    os: "macos",
    available: true,
    hasMainWindow: () => false,
    setDockMenu: (items) => skipped.push(items),
  });
  expect(skipped).toEqual([]);
});

test("production installActions registers macOS Dock menu with shared handlers and clears on unmount", async () => {
  const app = await open("./NativeMenuProbe.tsx", {
    platform: "macos",
    width: 640,
    height: 420,
    host: { params: { scene: "dock" } },
  });
  await app.waitFor("id:dock.active");
  await app.waitUntil(() =>
    app.texts("id:dock.log").join("").includes("dock:set:New conversation,Settings…"),
  );
  await app.press("id:dock.invoke");
  await app.waitUntil(() =>
    app.texts("id:dock.log").join("").includes("create|settings"),
  );
  await app.press("id:dock.dispose");
  await app.waitFor("id:dock.unmounted");
  await app.waitUntil(() => {
    const joined = app.texts("id:dock.log").join("");
    return joined.includes("dock:cleared") && joined.includes("app:cleared");
  });
});

test("setAnimatedToggle triggers one spring per actual visibility change and zero on no-op or reduced motion", () => {
  const springs: unknown[] = [];
  const fakeRef = {
    animateLayout(transition?: unknown) {
      springs.push(transition);
    },
  };
  let openState = false;
  expect(setAnimatedToggle(openState, true, (v) => { openState = v; }, fakeRef, false)).toBe(true);
  expect(openState).toBe(true);
  expect(springs.length).toBe(1);

  // Repeating true -> true must NOT fire another spring.
  expect(setAnimatedToggle(openState, true, (v) => { openState = v; }, fakeRef, false)).toBe(false);
  expect(springs.length).toBe(1);

  // Explicit close true -> false fires exactly one spring.
  expect(setAnimatedToggle(openState, false, (v) => { openState = v; }, fakeRef, false)).toBe(true);
  expect(openState).toBe(false);
  expect(springs.length).toBe(2);

  // Under reduced motion, state still toggles cleanly with zero springs.
  expect(setAnimatedToggle(openState, true, (v) => { openState = v; }, fakeRef, true)).toBe(false);
  expect(openState).toBe(true);
  expect(springs.length).toBe(2);
});

test("animatePanelLayout applies spring(360, 32) only when reduceMotion is false and animateLayout exists", () => {
  const seen: unknown[] = [];
  const fakeRef = {
    animateLayout(transition?: unknown) {
      seen.push(transition);
    },
  };
  expect(animatePanelLayout(fakeRef, false)).toBe(true);
  expect(seen).toEqual([PANEL_LAYOUT_SPRING]);
  expect(animatePanelLayout(fakeRef, true)).toBe(false);
  expect(seen.length).toBe(1);
  expect(animatePanelLayout(null, false)).toBe(false);
  expect(animatePanelLayout({} as { animateLayout: () => void }, false)).toBe(false);
});

test("floatingPillStyle applies Liquid Glass capsule geometry with continuous curve", () => {
  const prev = transparentNavigation();
  try {
    setTransparentNavigation(true);
    for (const scheme of ["light", "dark"] as const) {
      const style = floatingPillStyle(scheme);
      expect(style.glassEffect).toBe(FLOATING_GLASS_EFFECT);
      expect(style.backdropFilter).toBe(FLOATING_BACKDROP_FILTER);
      expect(style.borderRadius).toBe(tokens.radius.pill);
      expect(style.borderCurve).toBe("continuous");
    }
    setTransparentNavigation(false);
    const opaque = floatingPillStyle("light");
    expect(opaque.glassEffect).toBeUndefined();
    expect(opaque.borderRadius).toBe(tokens.radius.pill);
    expect(opaque.borderCurve).toBe("continuous");
  } finally {
    setTransparentNavigation(prev);
  }
});

test("Jump to bottom Liquid Glass pill shows unread count when replies arrive below viewport and clears on press", async () => {
  const app = await open("./ChatReadingProbe.tsx", {
    platform: "macos",
    width: 840,
    height: 500,
    reducedMotion: false,
  });
  await app.waitFor("id:chat.turn/17/local");
  await app.scroll("id:chat.list", -800);
  await app.waitFor("id:chat.jumpToBottom");
  expect(app.count("id:chat.newMessages.count")).toBe(0);

  await app.press("id:append");
  await app.waitFor("id:chat.newMessages");
  expect(app.count("id:chat.newMessages.dot")).toBe(1);
  expect(app.texts("id:chat.newMessages.count")).toEqual(["1"]);

  await app.press("id:chat.newMessages");
  await app.waitUntil(() => app.count("id:chat.newMessages") === 0);
  expect(app.count("id:chat.jumpToBottom")).toBe(0);
});
