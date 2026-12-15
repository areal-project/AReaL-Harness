import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { setShortcutRecordingActive } from "../shortcuts/bindings.js";
import {
  dispatchWorkbenchShortcut,
  type WorkbenchShortcutHandlers,
} from "./useWorkbenchShortcuts.js";

const MAC = { platform: "MacIntel", userAgent: "Macintosh" };
const LINUX = { platform: "Linux x86_64", userAgent: "Linux" };

class FakeElement {
  tagName: string;
  isContentEditable: boolean;
  private selectors: Set<string>;
  constructor(tagName = "DIV", options: { editable?: boolean; matches?: string[] } = {}) {
    this.tagName = tagName;
    this.isContentEditable = Boolean(options.editable);
    this.selectors = new Set(options.matches ?? []);
  }
  closest(selector: string) {
    for (const part of selector.split(",").map((s) => s.trim())) {
      if (this.selectors.has(part)) return this;
    }
    return null;
  }
}

function makeKeyEvent(init: {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  defaultPrevented?: boolean;
  target?: EventTarget | null;
}): KeyboardEvent {
  let prevented = Boolean(init.defaultPrevented);
  return {
    key: init.key,
    code: init.code,
    metaKey: Boolean(init.metaKey),
    ctrlKey: Boolean(init.ctrlKey),
    shiftKey: Boolean(init.shiftKey),
    altKey: Boolean(init.altKey),
    repeat: Boolean(init.repeat),
    isComposing: Boolean(init.isComposing),
    keyCode: init.keyCode ?? 0,
    target: init.target ?? null,
    get defaultPrevented() {
      return prevented;
    },
    preventDefault() {
      prevented = true;
    },
  } as unknown as KeyboardEvent;
}

function makeHandlers(
  overrides: Partial<WorkbenchShortcutHandlers> = {},
): WorkbenchShortcutHandlers & {
  calls: Record<string, ReturnType<typeof vi.fn>>;
} {
  const calls = {
    openSettings: vi.fn(),
    toggleSearch: vi.fn(),
    toggleSidebar: vi.fn(),
    stepConversation: vi.fn(),
    traverseWorkspaceHistory: vi.fn(),
    openWorkspace: vi.fn(),
    newTask: vi.fn(),
  };
  return {
    initialReleased: true,
    readOnly: false,
    conversationCreateReadOnly: false,
    canOpenSettings: true,
    settingsOpen: false,
    platformInfo: MAC,
    ...calls,
    ...overrides,
    calls,
  };
}

afterEach(() => {
  setShortcutRecordingActive(false);
  vi.unstubAllGlobals();
});

describe("dispatchWorkbenchShortcut focus & ownership matrix", () => {
  it("suppresses Cmd+B in editable inputs without preventing default, while toggling sidebar outside editables", () => {
    vi.stubGlobal("Element", FakeElement);
    vi.stubGlobal("HTMLElement", FakeElement);
    vi.stubGlobal("document", { querySelector: () => null });

    const handlers = makeHandlers();
    const editableTarget = new FakeElement("TEXTAREA") as unknown as EventTarget;
    const inEditableEvent = makeKeyEvent({
      key: "b",
      code: "KeyB",
      metaKey: true,
      target: editableTarget,
    });
    expect(dispatchWorkbenchShortcut(inEditableEvent, handlers)).toBeNull();
    expect(inEditableEvent.defaultPrevented).toBe(false);
    expect(handlers.calls.toggleSidebar).not.toHaveBeenCalled();

    const neutralEvent = makeKeyEvent({
      key: "b",
      code: "KeyB",
      metaKey: true,
      target: new FakeElement("DIV") as unknown as EventTarget,
    });
    expect(dispatchWorkbenchShortcut(neutralEvent, handlers)).toBe("toggleSidebar");
    expect(neutralEvent.defaultPrevented).toBe(true);
    expect(handlers.calls.toggleSidebar).toHaveBeenCalledOnce();
  });

  it("handles sidebar shortcuts from the canvas IME editor on both platforms", () => {
    vi.stubGlobal("Element", FakeElement);
    vi.stubGlobal("HTMLElement", FakeElement);
    vi.stubGlobal("document", { querySelector: () => null });
    const target = new FakeElement("SPAN", {
      editable: true,
      matches: [".browser-view"],
    }) as unknown as EventTarget;
    for (const platformInfo of [MAC, LINUX]) {
      const handlers = makeHandlers({ platformInfo });
      const event = makeKeyEvent({
        key: "b",
        code: "KeyB",
        metaKey: platformInfo === MAC,
        ctrlKey: platformInfo === LINUX,
        target,
      });
      expect(dispatchWorkbenchShortcut(event, handlers)).toBe("toggleSidebar");
      expect(handlers.calls.toggleSidebar).toHaveBeenCalledOnce();
    }
  });

  it("suppresses Ctrl+B and brackets inside terminal surfaces (.xterm / data-terminal-surface)", () => {
    vi.stubGlobal("Element", FakeElement);
    vi.stubGlobal("HTMLElement", FakeElement);
    vi.stubGlobal("document", { querySelector: () => null });

    const handlers = makeHandlers({ platformInfo: LINUX });
    const terminalTarget = new FakeElement("DIV", {
      matches: ['[data-terminal-surface="true"]'],
    }) as unknown as EventTarget;

    const ctrlB = makeKeyEvent({
      key: "b",
      code: "KeyB",
      ctrlKey: true,
      target: terminalTarget,
    });
    expect(dispatchWorkbenchShortcut(ctrlB, handlers)).toBeNull();
    expect(ctrlB.defaultPrevented).toBe(false);

    const ctrlBracket = makeKeyEvent({
      key: "[",
      code: "BracketLeft",
      ctrlKey: true,
      target: terminalTarget,
    });
    expect(dispatchWorkbenchShortcut(ctrlBracket, handlers)).toBeNull();
    expect(ctrlBracket.defaultPrevented).toBe(false);
    expect(handlers.calls.toggleSidebar).not.toHaveBeenCalled();
    expect(handlers.calls.traverseWorkspaceHistory).not.toHaveBeenCalled();
  });

  it("preserves browser guest focus across all global shortcuts including Cmd+K, Cmd+O, Cmd+,", () => {
    vi.stubGlobal("Element", FakeElement);
    vi.stubGlobal("HTMLElement", FakeElement);
    vi.stubGlobal("document", { querySelector: () => null });

    const handlers = makeHandlers();
    const guestTarget = new FakeElement("WEBVIEW", {
      matches: ['[data-browser-guest="true"]'],
    }) as unknown as EventTarget;

    for (const [key, code] of [
      ["k", "KeyK"],
      ["o", "KeyO"],
      ["n", "KeyN"],
      ["b", "KeyB"],
      [",", "Comma"],
    ] as const) {
      const event = makeKeyEvent({ key, code, metaKey: true, target: guestTarget });
      expect(dispatchWorkbenchShortcut(event, handlers)).toBeNull();
      expect(event.defaultPrevented).toBe(false);
    }
    expect(handlers.calls.toggleSearch).not.toHaveBeenCalled();
    expect(handlers.calls.openWorkspace).not.toHaveBeenCalled();
    expect(handlers.calls.openSettings).not.toHaveBeenCalled();
  });

  it("separates Cmd+Shift+[/] (conversation switch) from Cmd+[/] (history back/forward)", () => {
    vi.stubGlobal("Element", FakeElement);
    vi.stubGlobal("HTMLElement", FakeElement);
    vi.stubGlobal("document", { querySelector: () => null });

    const handlers = makeHandlers();
    const prevConv = makeKeyEvent({
      key: "{",
      code: "BracketLeft",
      metaKey: true,
      shiftKey: true,
    });
    const nextConv = makeKeyEvent({
      key: "}",
      code: "BracketRight",
      metaKey: true,
      shiftKey: true,
    });
    const back = makeKeyEvent({ key: "[", code: "BracketLeft", metaKey: true, shiftKey: false });
    const forward = makeKeyEvent({
      key: "]",
      code: "BracketRight",
      metaKey: true,
      shiftKey: false,
    });

    expect(dispatchWorkbenchShortcut(prevConv, handlers)).toBe("previousConversation");
    expect(dispatchWorkbenchShortcut(nextConv, handlers)).toBe("nextConversation");
    expect(dispatchWorkbenchShortcut(back, handlers)).toBe("navigateBack");
    expect(dispatchWorkbenchShortcut(forward, handlers)).toBe("navigateForward");

    expect(handlers.calls.stepConversation).toHaveBeenNthCalledWith(1, -1);
    expect(handlers.calls.stepConversation).toHaveBeenNthCalledWith(2, 1);
    expect(handlers.calls.traverseWorkspaceHistory).toHaveBeenNthCalledWith(1, -1);
    expect(handlers.calls.traverseWorkspaceHistory).toHaveBeenNthCalledWith(2, 1);
  });

  it("suppresses modal-unsafe shortcuts when SidebarSearch ([role=dialog][aria-modal=true]) is open while allowing Cmd+K toggle", () => {
    vi.stubGlobal("Element", FakeElement);
    vi.stubGlobal("HTMLElement", FakeElement);
    vi.stubGlobal("document", {
      querySelector: (selector: string) =>
        selector.includes('[role="dialog"][aria-modal="true"]') ? {} : null,
    });

    const handlers = makeHandlers();
    for (const [key, code, shiftKey] of [
      ["b", "KeyB", false],
      ["[", "BracketLeft", false],
      ["{", "BracketLeft", true],
      ["o", "KeyO", false],
      ["n", "KeyN", false],
      [",", "Comma", false],
    ] as const) {
      const event = makeKeyEvent({ key, code, metaKey: true, shiftKey });
      expect(dispatchWorkbenchShortcut(event, handlers)).toBeNull();
      expect(event.defaultPrevented).toBe(false);
    }

    const cmdK = makeKeyEvent({ key: "k", code: "KeyK", metaKey: true });
    expect(dispatchWorkbenchShortcut(cmdK, handlers)).toBe("openCommandCenter");
    expect(cmdK.defaultPrevented).toBe(true);
    expect(handlers.calls.toggleSearch).toHaveBeenCalledOnce();
  });

  it("allows recovery Cmd+, before startup releases when canOpenSettings is true, and routes Cmd+O once when writable", () => {
    vi.stubGlobal("Element", FakeElement);
    vi.stubGlobal("HTMLElement", FakeElement);
    vi.stubGlobal("document", { querySelector: () => null });

    const preStartup = makeHandlers({ initialReleased: false, canOpenSettings: true });
    const settingsEvent = makeKeyEvent({ key: ",", code: "Comma", metaKey: true });
    expect(dispatchWorkbenchShortcut(settingsEvent, preStartup)).toBe("openSettings");
    expect(settingsEvent.defaultPrevented).toBe(true);
    expect(preStartup.calls.openSettings).toHaveBeenCalledOnce();

    // 启动未释放期间其他快捷键不触发。
    const preOpen = makeKeyEvent({ key: "o", code: "KeyO", metaKey: true });
    expect(dispatchWorkbenchShortcut(preOpen, preStartup)).toBeNull();
    expect(preStartup.calls.openWorkspace).not.toHaveBeenCalled();

    // 只读客户端屏蔽 Cmd+O 与 Cmd+N。
    const readOnly = makeHandlers({ readOnly: true, conversationCreateReadOnly: true });
    expect(
      dispatchWorkbenchShortcut(makeKeyEvent({ key: "o", code: "KeyO", metaKey: true }), readOnly),
    ).toBeNull();
    expect(
      dispatchWorkbenchShortcut(makeKeyEvent({ key: "n", code: "KeyN", metaKey: true }), readOnly),
    ).toBeNull();

    // 可写状态下单次 Cmd+O 精确触发 1 次选项目。
    const writable = makeHandlers();
    const openEvent = makeKeyEvent({ key: "o", code: "KeyO", metaKey: true });
    expect(dispatchWorkbenchShortcut(openEvent, writable)).toBe("openWorkspace");
    expect(openEvent.defaultPrevented).toBe(true);
    expect(writable.calls.openWorkspace).toHaveBeenCalledTimes(1);
  });

  it("ignores repeat, defaultPrevented, IME composing, and active shortcut recording", () => {
    vi.stubGlobal("Element", FakeElement);
    vi.stubGlobal("HTMLElement", FakeElement);
    vi.stubGlobal("document", { querySelector: () => null });

    const handlers = makeHandlers();
    expect(
      dispatchWorkbenchShortcut(
        makeKeyEvent({ key: "k", code: "KeyK", metaKey: true, repeat: true }),
        handlers,
      ),
    ).toBeNull();
    expect(
      dispatchWorkbenchShortcut(
        makeKeyEvent({ key: "k", code: "KeyK", metaKey: true, defaultPrevented: true }),
        handlers,
      ),
    ).toBeNull();
    expect(
      dispatchWorkbenchShortcut(
        makeKeyEvent({ key: "k", code: "KeyK", metaKey: true, isComposing: true }),
        handlers,
      ),
    ).toBeNull();
    expect(
      dispatchWorkbenchShortcut(
        makeKeyEvent({ key: "Process", code: "KeyK", metaKey: true, keyCode: 229 }),
        handlers,
      ),
    ).toBeNull();

    setShortcutRecordingActive(true);
    expect(
      dispatchWorkbenchShortcut(makeKeyEvent({ key: "k", code: "KeyK", metaKey: true }), handlers),
    ).toBeNull();
    expect(handlers.calls.toggleSearch).not.toHaveBeenCalled();
  });
});
