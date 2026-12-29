import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { HostBrowser } from "@areal/client";
import { profile } from "./host-browser/profile.js";
import { HostBrowserPanel } from "./HostBrowserPanel.js";
import { currentTranslate } from "./errors/currentErrorText.js";
import type { PlatformServices, PreviewRequest } from "./services.js";

const hooks = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as (() => void)[],
  cleanups: new Map<number, () => void>(),
  dismiss: () => {},
  devtools: () => {},
  pick: () => {},
  busy: false,
  picking: false,
}));
afterEach(() => {
  unmount();
  vi.useRealTimers();
  hooks.effects.length = 0;
  vi.unstubAllGlobals();
});
function unmount() {
  for (const cleanup of hooks.cleanups.values()) cleanup();
  hooks.cleanups.clear();
  hooks.slots.length = 0;
}
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useRef: (initial: unknown) => (hooks.slots[hooks.cursor++] ??= { current: initial }),
  useEffect: (effect: () => void | (() => void), deps: unknown[]) => {
    const key = hooks.cursor++;
    const previous = hooks.slots[key] as unknown[] | undefined;
    if (!previous || deps.some((value, i) => !Object.is(value, previous[i]))) {
      hooks.slots[key] = deps;
      hooks.effects.push(() => {
        hooks.cleanups.get(key)?.();
        hooks.cleanups.delete(key);
        const cleanup = effect();
        if (cleanup) hooks.cleanups.set(key, cleanup);
      });
    }
  },
  useState: (initial: unknown) => {
    const key = hooks.cursor++;
    if (!(key in hooks.slots))
      hooks.slots[key] = typeof initial === "function" ? initial() : initial;
    return [
      hooks.slots[key],
      (value: unknown) => {
        hooks.slots[key] = typeof value === "function" ? value(hooks.slots[key]) : value;
      },
    ];
  },
}));
vi.mock("./i18n/IntlProvider.js", () => ({ useI18n: () => ({ t: currentTranslate }) }));
vi.mock("@areal/ui-web", () => ({
  Button: ({ onClick, "aria-label": label }: { onClick: () => void; "aria-label": string }) => {
    hooks.dismiss = onClick;
    return <span aria-label={label} />;
  },
  TitleTooltip: ({ title, children }: { title?: string; children: React.ReactNode }) => (
    <div aria-description={title}>{children}</div>
  ),
}));
vi.mock("./host-browser/BrowserToolbar.js", () => ({
  BrowserToolbar: ({
    run,
    picking,
    busy,
  }: {
    run: (operation: "devtools" | "pick") => void;
    picking: boolean;
    busy: boolean;
  }) => {
    hooks.devtools = () => run("devtools");
    hooks.pick = () => run("pick");
    hooks.picking = picking;
    hooks.busy = busy;
    return null;
  },
}));

async function pickerPanel(initialControl = "human", web = false, firstShow?: Promise<void>) {
  const keyboard = new EventTarget();
  vi.stubGlobal("window", keyboard);
  const image = { width: 800, height: 600 } as ImageBitmap;
  const canvas = {
    width: 800,
    height: 600,
    getContext: () => ({ drawImage() {} }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
  };
  let control = initialControl,
    phase = "ready",
    controlEpoch = 1;
  let finishTakeover!: () => void;
  let refresh = () => {};
  let frame: (image?: ImageBitmap) => void = () => {};
  let complete!: (result: { captureId: string }) => void;
  let reject!: (cause: Error) => void;
  const capture = new Promise<{ captureId: string }>((resolve, fail) => {
    complete = resolve;
    reject = fail;
  });
  const operations: string[] = [];
  let visibility = (_visible: boolean) => {};
  const services: Pick<
    PlatformServices,
    "onWindowVisibility" | "preview" | "browserFrames" | "onPreviewEvent"
  > = {
    onWindowVisibility(listener) {
      visibility = listener;
      listener(true);
      return () => {
        visibility = () => {};
      };
    },
    async preview(request: PreviewRequest) {
      operations.push(request.operation);
      if (firstShow && request.operation === "show" && operations.length === 1) await firstShow;
      if (request.operation === "captureRegion") return capture;
      if (request.operation === "takeover") {
        controlEpoch++;
        await new Promise<void>((resolve) => {
          finishTakeover = resolve;
        });
        control = "human";
        phase = "ready";
      }
      return {
        interactive: false,
        phase,
        browser: control ? { pageId: "page", control } : null,
        pageGeneration: 1,
        documentGeneration: 1,
        controlEpoch,
      };
    },
    browserFrames(listener) {
      frame = listener;
      return () => {};
    },
    onPreviewEvent(listener) {
      refresh = () => listener({});
      return () => {};
    },
  };
  if (web) delete services.onWindowVisibility;
  let click = () => {};
  // 静态渲染不会挂载 DOM，给实际画布回调提供可映射的帧和尺寸。
  function Panel() {
    const tree = HostBrowserPanel({
      services: services as PlatformServices,
      projectId: "p",
      threadId: "t",
      pageId: "page",
    });
    const view = tree.props.children.find(
      (child: React.ReactElement<{ className?: string }>) =>
        child?.props?.className === "browser-view",
    );
    const element = view.props.children.find(
      (child: React.ReactElement) => child?.type === "canvas",
    );
    element.props.ref.current = canvas;
    click = () =>
      element.props.onClick({ isTrusted: true, currentTarget: canvas, clientX: 20, clientY: 20 });
    return tree;
  }
  const render = () => {
    hooks.cursor = 0;
    const html = renderToStaticMarkup(<Panel />);
    for (const effect of hooks.effects.splice(0)) effect();
    return html;
  };
  render();
  render();
  frame(image);
  await Promise.resolve();
  render();
  return {
    keyboard,
    canvas,
    visibility: (visible: boolean) => visibility(visible),
    frame,
    image,
    click: () => click(),
    finishTakeover: () => finishTakeover(),
    reject,
    complete,
    operations,
    render,
    async update(owner: string, nextPhase = "ready") {
      control = owner;
      phase = nextPhase;
      refresh();
      await Promise.resolve();
      render();
    },
    async expectExit() {
      await vi.waitFor(() => expect(render()).not.toContain("data-picking"));
      expect(hooks.picking).toBe(false);
      expect(render()).not.toContain("browser-helper");
    },
  };
}

async function openPicker() {
  const panel = await pickerPanel();
  hooks.pick();
  await Promise.resolve();
  expect(panel.render()).toContain("browser-helper");
  return panel;
}

test("picker survives takeover until the new control epoch delivers its first JPEG", async () => {
  const panel = await pickerPanel("agent");
  hooks.pick();
  expect(panel.operations).toContain("takeover");
  panel.frame();
  await panel.update("transferring", "draining");
  expect(hooks.busy).toBe(true);
  panel.finishTakeover();
  await vi.waitFor(() => {
    panel.render();
    expect(hooks.busy).toBe(false);
  });
  expect(panel.render()).toContain("browser-helper");
  panel.click();
  expect(panel.operations).not.toContain("captureRegion");
  panel.frame(panel.image);
  panel.render();
  expect(panel.render()).toContain('data-picking="true"');
  expect(hooks.picking).toBe(true);
  panel.frame();
  await panel.expectExit();
});

test.each(["agent", "human"])(
  "cannot start picking without a frame under %s control",
  async (owner) => {
    const panel = await pickerPanel(owner);
    panel.frame();
    panel.render();
    hooks.pick();
    await Promise.resolve();
    expect(panel.operations).not.toContain("takeover");
    await panel.expectExit();
  },
);

test.each([
  ["agent", "ready"],
  ["closed", "ready"],
  ["human", "failed"],
  ["human", "closing"],
  ["", "ready"],
])("picker exits on control '%s' and phase %s", async (owner, phase) => {
  const panel = await openPicker();
  await panel.update(owner, phase);
  await panel.expectExit();
});

test.each(["frame loss", "Escape"])("picker exits on %s", async (reason) => {
  const panel = await openPicker();
  if (reason === "frame loss") panel.frame();
  else panel.keyboard.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
  await panel.expectExit();
});

test.each(["rejection", "control loss"])(
  "in-flight pick survives draining and exits on %s",
  async (reason) => {
    const panel = await openPicker();
    panel.click();
    panel.frame();
    await panel.update("transferring", "draining");
    expect(panel.render()).toContain('data-picking="true"');
    expect(hooks.picking).toBe(true);
    if (reason === "rejection") {
      panel.reject(Object.assign(Error(), { code: "CAPTURE_BLOCKED" }));
      await panel.expectExit();
      expect(panel.render()).toContain('role="alert"');
    } else {
      await panel.update("agent");
      await panel.expectExit();
      panel.complete({ captureId: "late" });
      await vi.waitFor(() => {
        panel.render();
        expect(hooks.busy).toBe(false);
      });
    }
    expect(panel.operations.filter((op) => op === "captureRegion")).toHaveLength(1);
    expect(panel.operations).not.toContain("selectElement");
  },
);

test("failed page and profile rejection share one actionable notice", async () => {
  const target = { projectId: "p", serviceGeneration: "core", threadId: "t" };
  const fence = {
    page: { target, pageId: "page", sessionId: "session", providerGeneration: "provider" },
    pageGeneration: 1,
    documentGeneration: 1,
    controlEpoch: 2,
  };
  const browser = new HostBrowser({ target });
  let failed = true;
  let refresh = () => {};
  const write = vi.fn(async () => {
    failed = true;
    refresh();
    throw Object.assign(new Error("Host 操作失败"), {
      code: "CONTROL_BUSY",
      diagnosticId: "c450706f",
    });
  });
  browser.connect(
    { close() {}, request: async () => ({}), write },
    new Set(["browser.profile.command"]),
  );
  const preview = async (request: PreviewRequest) => {
    if (request.operation === "devtools") return profile.run(browser, fence, request);
    return !failed
      ? { phase: "ready", browser: { pageId: "page", control: "human" } }
      : { phase: "failed", browser: { pageId: "page", control: "closed" } };
  };
  const services = {
    preview,
    onPreviewEvent(listener) {
      refresh = () => listener({});
      return () => {};
    },
  } as PlatformServices;
  const render = () => {
    hooks.cursor = 0;
    const html = renderToStaticMarkup(
      <HostBrowserPanel services={services} projectId="p" threadId="t" pageId="page" />,
    );
    for (const effect of hooks.effects.splice(0)) effect();
    return html;
  };
  render();
  // 工具打开时页面仍可用，命令被拒绝的同时收到页面失效事件。
  await vi.waitFor(() => expect(render()).toContain('role="alert"'));
  failed = false;
  refresh();
  await vi.waitFor(() => expect(render()).not.toContain('role="alert"'));
  hooks.devtools();
  await vi.waitFor(() => expect(render()).toContain("#c450706f"));
  expect(write).toHaveBeenCalledExactlyOnceWith(
    "browser.profile.command",
    { op: "devtools", fence },
    expect.anything(),
    expect.any(String),
  );
  const html = render();
  expect(html.match(/role="alert"/g)).toHaveLength(1);
  expect(html).toContain("重新打开");
  expect(html).not.toContain(">Host 操作失败<");
});

async function rejectedPick() {
  vi.useFakeTimers();
  const panel = await openPicker();
  panel.click();
  panel.reject(Object.assign(Error(), { code: "CAPTURE_BLOCKED" }));
  await vi.advanceTimersByTimeAsync(0);
  expect(panel.render()).toContain('role="alert"');
  return panel;
}

test("dismiss a capture error and continue picking", async () => {
  const panel = await rejectedPick();
  expect(panel.render()).toContain(currentTranslate("recovery.dismiss"));
  hooks.dismiss();
  expect(panel.render()).not.toContain('role="alert"');
  expect(vi.getTimerCount()).toBe(0);
  hooks.pick();
  await Promise.resolve();
  expect(panel.render()).toContain("browser-helper");
});

test("a repeated capture rejection gets a fresh timeout even with the same error", async () => {
  const panel = await rejectedPick();
  await vi.advanceTimersByTimeAsync(2000);
  hooks.pick();
  await vi.advanceTimersByTimeAsync(0);
  panel.render();
  panel.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(panel.operations.filter((op) => op === "captureRegion")).toHaveLength(2);
  expect(panel.render()).toContain('role="alert"');
  await vi.advanceTimersByTimeAsync(2999);
  expect(panel.render()).toContain('role="alert"');
  await vi.advanceTimersByTimeAsync(1);
  expect(panel.render()).not.toContain('role="alert"');
});

test("unmount cancels the capture alert timeout", async () => {
  await rejectedPick();
  expect(vi.getTimerCount()).toBe(1);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

test("provider loss remains actionable until recovery", async () => {
  vi.useFakeTimers();
  const panel = await pickerPanel();
  await panel.update("closed", "failed");
  expect(panel.render()).toContain(currentTranslate("errors.PROVIDER_LOST"));
  await vi.advanceTimersByTimeAsync(5000);
  expect(panel.render()).toContain(currentTranslate("errors.PROVIDER_LOST"));
  await panel.update("human");
  expect(panel.render()).not.toContain('role="alert"');
});

test.each(["dismiss", "timeout"])(
  "provider loss after capture alert %s shows only recovery",
  async (mode) => {
    const panel = await rejectedPick();
    if (mode === "dismiss") hooks.dismiss();
    else await vi.advanceTimersByTimeAsync(3000);
    expect(panel.render()).not.toContain('role="alert"');
    await panel.update("closed", "failed");
    const html = panel.render();
    expect(html).toContain(currentTranslate("errors.PROVIDER_LOST"));
    expect(html).not.toContain(currentTranslate("errors.CAPTURE_BLOCKED"));
  },
);

test.each(["frame", "rejection"])(
  "a hidden panel ignores its old %s after reveal",
  async (late) => {
    vi.useFakeTimers();
    let reject!: (cause: Error) => void;
    const first = new Promise<void>((_, fail) => {
      reject = fail;
    });
    const panel = await pickerPanel("human", false, late === "rejection" ? first : undefined);
    panel.visibility(false);
    panel.render();
    panel.visibility(true);
    panel.render();
    await Promise.resolve();
    panel.render();
    if (late === "frame") {
      panel.frame();
    } else reject(Error("stale"));
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.render()).not.toContain('role="alert"');
    expect(panel.canvas.width).toBe(800);
    expect(panel.operations).toEqual(["show", "hide", "show"]);
  },
);

test("native hide suspends only the frame subscription and reveal resumes it once", async () => {
  const panel = await pickerPanel("agent");
  panel.visibility(false);
  panel.render();
  panel.visibility(false);
  panel.render();
  expect(panel.operations).toEqual(["show", "hide"]);
  panel.visibility(true);
  panel.render();
  expect(panel.operations).toEqual(["show", "hide", "show"]);
  unmount();
  expect(panel.operations).toEqual(["show", "hide", "show", "hide"]);
});

test("a background web tab does not request frames until visible", async () => {
  const doc = Object.assign(new EventTarget(), { hidden: true, documentElement: { lang: "en" } });
  vi.stubGlobal("document", doc);
  const panel = await pickerPanel("agent", true);
  expect(panel.operations).toEqual([]);
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  panel.render();
  expect(panel.operations).toEqual(["show"]);
});
