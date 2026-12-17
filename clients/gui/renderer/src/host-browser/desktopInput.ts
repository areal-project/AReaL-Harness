import { observeResize } from "@areal/ui-web/observe-resize";
import { scheduleDelayedTask } from "../lib/scheduleIdle.js";
import { viewportPoint } from "@areal/client";
import type { BrowserDesktopInput as Input } from "@areal/client/protocol";

function modifiers(e: KeyboardEvent | MouseEvent) {
  return Number(e.altKey) + 2 * Number(e.ctrlKey) + 4 * Number(e.metaKey) + 8 * Number(e.shiftKey);
}

export function desktopInput(
  canvas: HTMLCanvasElement,
  editor: HTMLElement,
  viewport: () => { width: number; height: number } | undefined,
  submit: (event: Input) => Promise<void>,
  failed: () => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const queue: Input[] = [];
  let sending = false;
  async function drain() {
    if (sending) return;
    sending = true;
    try {
      while (!signal.aborted && queue.length) await submit(queue.shift()!);
    } catch {
      queue.length = 0;
      if (!signal.aborted) failed();
    } finally {
      sending = false;
    }
  }
  function send(event: Input) {
    const last = queue.at(-1);
    if (
      last?.kind === "mouse" &&
      event.kind === "mouse" &&
      event.action === "mouseMoved" &&
      last.action === "mouseMoved"
    )
      queue.pop();
    if (
      last?.kind === "wheel" &&
      event.kind === "wheel" &&
      last.modifiers === event.modifiers &&
      Math.abs(last.deltaX + event.deltaX) <= 10000 &&
      Math.abs(last.deltaY + event.deltaY) <= 10000
    ) {
      last.deltaX += event.deltaX;
      last.deltaY += event.deltaY;
      return;
    }
    queue.push(event);
    void drain();
  }
  const point = (e: MouseEvent) => {
    const size = viewport();
    if (size)
      return viewportPoint(canvas.getBoundingClientRect(), canvas, size, e.clientX, e.clientY);
  };
  let count = 0,
    lastDown = 0,
    button: "left" | "middle" | "right" = "left";
  let last: { x: number; y: number } | undefined;
  function pointer(e: PointerEvent) {
    const down = e.type === "pointerdown",
      move = e.type === "pointermove";
    const at = point(e) ?? (move || down ? undefined : last);
    if (!at || e.button > 2) return;
    e.preventDefault();
    if (down) {
      canvas.setPointerCapture(e.pointerId);
      editor.focus({ preventScroll: true });
      const pressed = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
      count =
        last &&
        Math.hypot(at.x - last.x, at.y - last.y) < 5 &&
        button === pressed &&
        e.timeStamp - lastDown < 500
          ? Math.min(3, count + 1)
          : 1;
      button = pressed;
      lastDown = e.timeStamp;
    }
    last = at;
    send({
      kind: "mouse",
      action: down ? "mousePressed" : move ? "mouseMoved" : "mouseReleased",
      ...at,
      button: move && !e.buttons ? "none" : button,
      buttons: e.buttons & 7,
      clickCount: move ? 0 : count,
      modifiers: modifiers(e),
    });
  }
  for (const name of ["pointerdown", "pointermove", "pointerup", "pointercancel"] as const)
    canvas.addEventListener(name, pointer, { signal });
  canvas.addEventListener("contextmenu", (e) => e.preventDefault(), { signal });
  canvas.addEventListener(
    "wheel",
    (e) => {
      const at = point(e);
      if (!at) return;
      e.preventDefault();
      e.stopPropagation();
      const factor = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? canvas.clientHeight : 1;
      const delta = (n: number) => Math.max(-10000, Math.min(10000, n * factor));
      send({
        kind: "wheel",
        ...at,
        deltaX: delta(e.deltaX),
        deltaY: delta(e.deltaY),
        modifiers: modifiers(e),
      });
    },
    { signal, passive: false },
  );
  let composing = false;
  editor.addEventListener(
    "compositionstart",
    () => {
      composing = true;
    },
    { signal },
  );
  editor.addEventListener(
    "compositionupdate",
    () => {
      composing = true;
    },
    { signal },
  );
  editor.addEventListener(
    "compositionend",
    (e) => {
      composing = false;
      if (e.data) send({ kind: "insertText", text: e.data });
      editor.textContent = "";
    },
    { signal },
  );
  editor.addEventListener(
    "input",
    () => {
      if (!composing) editor.textContent = "";
    },
    { signal },
  );
  editor.addEventListener(
    "paste",
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      const text = e.clipboardData?.getData("text/plain");
      if (text) send({ kind: "insertText", text });
    },
    { signal },
  );
  function key(e: KeyboardEvent) {
    if (composing || e.isComposing || e.keyCode === 229 || e.key === "Process" || e.key === "Dead")
      return e.stopPropagation();
    if (!e.altKey && (e.ctrlKey || e.metaKey)) {
      const key = e.key.toLowerCase();
      if (
        (e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "Backquote") ||
        (e.ctrlKey && e.shiftKey && key === "g") ||
        (e.shiftKey ? ["p", "[", "]"] : ["p", "t", "k", "b", ",", "[", "]", "o", "n"]).includes(key)
      )
        return;
    }
    e.stopPropagation();
    if ((e.metaKey || e.ctrlKey) && e.code === "KeyV") return;
    e.preventDefault();
    const down = e.type === "keydown";
    const event = {
      kind: "key",
      key: e.key,
      code: e.code,
      keyCode: e.keyCode,
      modifiers: modifiers(e),
      repeat: e.repeat,
    } as const;
    send({ ...event, action: down ? "rawKeyDown" : "keyUp" });
    if (down && !e.metaKey && !e.ctrlKey && (Array.from(e.key).length === 1 || e.key === "Enter"))
      send({ ...event, action: "char" });
  }
  editor.addEventListener("keydown", key, { signal });
  editor.addEventListener("keyup", key, { signal });
  let cancel: (() => void) | undefined;
  const disconnect = observeResize(
    canvas,
    () => {
      cancel?.();
      cancel = scheduleDelayedTask(() => {
        const box = canvas.getBoundingClientRect();
        const width = Math.min(1920, Math.round(box.width)),
          height = Math.min(1080, Math.round(box.height));
        if (
          width > 0 &&
          height > 0 &&
          (width !== viewport()?.width || height !== viewport()?.height)
        )
          send({ kind: "resize", width, height });
      }, 100);
    },
    { flush: "none" },
  );
  return () => {
    controller.abort();
    disconnect();
    cancel?.();
  };
}
