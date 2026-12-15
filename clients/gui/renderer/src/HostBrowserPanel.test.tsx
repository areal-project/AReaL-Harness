import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vite-plus/test";
import { HostBrowser } from "@areal/client";
import { profile } from "./host-browser/profile.js";
import { HostBrowserPanel } from "./HostBrowserPanel.js";
import { currentTranslate } from "./errors/currentErrorText.js";
import type { PlatformServices, PreviewRequest } from "./services.js";

const hooks = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as (() => void)[],
  devtools: () => {},
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: (effect: () => void) => hooks.effects.push(effect),
  useState: (initial: unknown) => {
    const key = hooks.cursor++;
    if (!(key in hooks.slots)) hooks.slots[key] = initial;
    return [
      hooks.slots[key],
      (value: unknown) => {
        hooks.slots[key] = typeof value === "function" ? value(hooks.slots[key]) : value;
      },
    ];
  },
}));
vi.mock("./i18n/IntlProvider.js", () => ({ useI18n: () => ({ t: currentTranslate }) }));
vi.mock("@areal/ui", () => ({
  TitleTooltip: ({ title, children }: { title?: string; children: React.ReactNode }) => (
    <div aria-description={title}>{children}</div>
  ),
}));
vi.mock("./host-browser/BrowserToolbar.js", () => ({
  BrowserToolbar: ({ run }: { run: (operation: "devtools") => void }) => {
    hooks.devtools = () => run("devtools");
    return null;
  },
}));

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
    return renderToStaticMarkup(
      <HostBrowserPanel services={services} projectId="p" threadId="t" pageId="page" />,
    );
  };
  render();
  for (const effect of hooks.effects.splice(0)) effect();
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
