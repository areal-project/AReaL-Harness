import { expect, open, test } from "nsh/test";
import { createHeadlessLayerStack } from "../ui-kit/layerStack";

test("headless layerStack enforces LIFO Escape, non-dismissible blocking, outside-press and focus restore", () => {
  const stack = createHeadlessLayerStack();
  const events: string[] = [];
  let busy = true;

  stack.push({
    id: "popover",
    kind: "popover",
    dismissible: () => true,
    onDismiss: (r) => events.push(`dismiss:popover:${r}`),
    restoreFocus: () => events.push("focus:popover"),
  });
  stack.push({
    id: "menu",
    kind: "menu",
    dismissible: () => true,
    onDismiss: (r) => events.push(`dismiss:menu:${r}`),
    restoreFocus: () => events.push("focus:menu"),
  });
  stack.push({
    id: "dialog",
    kind: "dialog",
    dismissible: () => !busy,
    onDismiss: (r) => events.push(`dismiss:dialog:${r}`),
    restoreFocus: () => events.push("focus:dialog"),
  });

  // 不可关闭顶层必须阻断下层退场。
  expect(stack.dismissTop("escape-key")).toBe(false);
  expect(stack.ids()).toEqual(["popover", "menu", "dialog"]);

  // 解锁后按 LIFO 顺序依次退场并归还焦点。
  busy = false;
  expect(stack.dismissTop("escape-key")).toBe(true);
  expect(stack.ids()).toEqual(["popover", "menu"]);
  expect(stack.dismissOutside()).toBe(true);
  expect(stack.ids()).toEqual(["popover"]);
  expect(stack.dismissTop("escape-key")).toBe(true);
  expect(stack.size()).toBe(0);
  expect(events).toEqual([
    "focus:dialog",
    "dismiss:dialog:escape-key",
    "focus:menu",
    "dismiss:menu:outside-press",
    "focus:popover",
    "dismiss:popover:escape-key",
  ]);
});

test("L2 keyboard verification (platform: linux) drives real Escape LIFO and focus restoration", async () => {
  const app = await open("./LayerStackProbe.tsx", {
    platform: "linux",
    width: 960,
    height: 600,
  });

  await app.press("id:trigger.popover");
  await app.waitFor("Popover Open");
  await app.press("id:trigger.menu");
  await app.waitFor("Menu Open");
  await app.press("id:trigger.dialog");
  await app.waitFor("Dialog Open");

  // 开启忙碌锁：按下 Escape 不得关闭顶层 Dialog，也不得穿透关闭下层 Menu/Popover。
  await app.press("id:toggle.busy");
  await app.waitFor("Dialog Busy");
  await app.keyboard.press("Escape");
  expect(app.count("id:surface.dialog")).toBe(1);
  expect(app.count("id:surface.menu")).toBe(1);
  expect(app.count("id:surface.popover")).toBe(1);

  // 解除忙碌锁后，连续 Escape 严格按 Dialog -> Menu -> Popover 退栈并归还触发器焦点。
  await app.press("id:toggle.busy");
  await app.waitFor("Dialog Open");
  await app.keyboard.press("Escape");
  expect(app.count("id:surface.dialog")).toBe(0);
  expect(app.texts().some((t) => t.includes("restored=trigger.dialog"))).toBe(true);
  expect(app.count("id:surface.menu")).toBe(1);

  await app.press("id:trigger.outside");
  expect(app.count("id:surface.menu")).toBe(0);
  expect(app.texts().some((t) => t.includes("restored=trigger.menu"))).toBe(true);
  expect(app.count("id:surface.popover")).toBe(1);

  await app.keyboard.press("Escape");
  expect(app.count("id:surface.popover")).toBe(0);
  expect(app.texts().some((t) => t.includes("restored=trigger.popover"))).toBe(true);
  expect(app.texts().some((t) => t.includes("stack=empty"))).toBe(true);
});
