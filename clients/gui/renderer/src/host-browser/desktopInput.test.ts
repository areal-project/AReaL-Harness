import { test, expect, vi } from "vite-plus/test";
import { desktopInput } from "./desktopInput.js";
import type { BrowserDesktopInput } from "@areal/client/protocol";

test("desktop input maps retina pixels to CSS, commits IME once and stops on picker handoff", async () => {
  let resize!: () => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(fn: () => void) {
        resize = fn;
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.useFakeTimers();
  const canvas = Object.assign(new EventTarget(), {
    width: 1600,
    height: 1200,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
    setPointerCapture: vi.fn(),
  }) as unknown as HTMLCanvasElement;
  const editor = Object.assign(new EventTarget(), { focus: vi.fn() }) as unknown as HTMLElement;
  const events: BrowserDesktopInput[] = [];
  const failed = vi.fn();
  const off = desktopInput(
    canvas,
    editor,
    () => ({ width: 800, height: 600 }),
    async (event) => {
      events.push(event);
    },
    failed,
  );
  const send = (target: EventTarget, name: string, fields: object = {}) =>
    target.dispatchEvent(Object.assign(new Event(name, { cancelable: true }), fields));
  try {
    for (const fields of [
      { ctrlKey: true, key: "`", code: "Backquote" },
      { ctrlKey: true, shiftKey: true, key: "G" },
      ...["p", "t", "k", "b", ",", "[", "]", "n", "o"].flatMap((key) => [
        { key, metaKey: true },
        { key, ctrlKey: true },
      ]),
      { metaKey: true, shiftKey: true, key: "P" },
    ]) {
      for (const name of ["keydown", "keyup"]) {
        const stopPropagation = vi.fn();
        expect(send(editor, name, { ...fields, stopPropagation })).toBe(true);
        expect(stopPropagation).not.toHaveBeenCalled();
      }
    }
    expect(events).toEqual([]);
    const point = {
      clientX: 100,
      clientY: 90,
      button: 0,
      buttons: 1,
      pointerId: 1,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
    };
    send(canvas, "pointerdown", point);
    send(canvas, "pointermove", { ...point, clientX: 120 });
    send(canvas, "pointerup", { ...point, buttons: 0 });
    send(canvas, "pointerdown", point);
    send(canvas, "pointerup", { ...point, buttons: 0 });
    for (const button of [1, 2]) {
      send(canvas, "pointerdown", { ...point, button, buttons: button === 1 ? 4 : 2 });
      send(canvas, "pointerup", { ...point, button, buttons: 0 });
    }
    expect(send(canvas, "wheel", { ...point, deltaY: 4.5, deltaX: 0, deltaMode: 0 })).toBe(false);
    send(editor, "compositionstart");
    send(editor, "compositionupdate", { data: "zhong" });
    send(editor, "keydown", { key: "Enter", code: "Enter" });
    send(editor, "compositionend", { data: "中文" });
    send(editor, "paste", { clipboardData: { getData: () => "pasted" } });
    for (const key of [
      "a",
      "c",
      "v",
      "x",
      "z",
      "Enter",
      "Tab",
      "ArrowDown",
      "Escape",
      "Backspace",
      "e",
    ]) {
      const code = key.length === 1 ? "Key" + key.toUpperCase() : key;
      const event = {
        ...point,
        key,
        code,
        metaKey: "acvxz".includes(key),
        repeat: false,
        keyCode: 65,
      };
      send(editor, "keydown", event);
      send(editor, "keyup", event);
    }
    resize();
    resize();
    await vi.advanceTimersByTimeAsync(101);
    expect(failed).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({ action: "mousePressed", x: 200, y: 180, button: "left" });
    expect(events[1]).toMatchObject({ action: "mouseMoved", buttons: 1, x: 240 });
    expect(events[3]).toMatchObject({ clickCount: 2 });
    expect(events[5]).toMatchObject({ button: "middle" });
    expect(events[7]).toMatchObject({ button: "right" });
    expect(events[9]).toMatchObject({ kind: "wheel", deltaY: 4.5 });
    expect(events.filter((e) => e.kind === "insertText")).toEqual([
      { kind: "insertText", text: "中文" },
      { kind: "insertText", text: "pasted" },
    ]);
    const keys = events.filter((e) => e.kind === "key");
    expect(keys.filter((e) => e.action === "rawKeyDown").map((e) => e.key)).toEqual([
      "a",
      "c",
      "x",
      "z",
      "Enter",
      "Tab",
      "ArrowDown",
      "Escape",
      "Backspace",
      "e",
    ]);
    expect(keys.filter((e) => e.action === "char").map((e) => e.key)).toEqual(["Enter", "e"]);
    expect(keys[0].modifiers).toBe(4);
    expect(events.filter((e) => e.kind === "resize")).toEqual([
      { kind: "resize", width: 400, height: 300 },
    ]);
    off();
    const count = events.length;
    send(canvas, "pointerdown", point);
    expect(events).toHaveLength(count);
  } finally {
    off();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
