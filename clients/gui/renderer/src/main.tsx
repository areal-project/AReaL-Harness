import { TooltipProvider } from "@areal/ui-web";
import { markRendererStartup } from "./state/startupTiming.js";
markRendererStartup("module_eval");
import { scopedBootstrap, getBrowserHostBootstrap } from "./browser-host-bootstrap.js";
import { BrowserHostAuthGate } from "./BrowserHostAuthStatus.js";
import {
  getApplicationPreferences,
  subscribeApplicationPreferences,
} from "./settings/applicationPreferences.js";
import { ApplicationIntlProvider } from "./i18n/IntlProvider.js";
import React from "react";
import { createRoot } from "react-dom/client";
import { parseStandaloneSurface } from "./standaloneSurfaceRoute.js";
// Stylesheets load before the app module so @areal/harness-ui/appearance.css (imported through App)
// is emitted after surfaces.css and wins over the legacy `.settings-*` rules still there.
import "./styles.css";
import "@areal/harness-ui/surfaces.css";
import { App } from "./App.js";
import { initializeDesktopServices, notifyDesktopPresentReady } from "./desktop-services.js";
import { createDesktopSessionCache } from "./desktop-session-cache.js";
import { HostReadStatus } from "./HostReadStatus.js";
import { createHostReadServices } from "./host-services.js";
import { call } from "./services.js";
import { ErrorBoundary } from "./resilience/ErrorBoundary.js";
import { navigateToSafeMode, recordRootRenderCrash } from "./resilience/crashBreaker.js";
import {
  formatRedactedDiagnosticSummary,
  installGlobalRendererErrorCapture,
  recordRendererError,
} from "./resilience/rendererErrorBuffer.js";

const LazyStandaloneSurface = React.lazy(async () => {
  const mod = await import("./StandaloneSurface.js");
  return { default: mod.StandaloneSurface };
});

installGlobalRendererErrorCapture();

function renderPreMountRecovery(rootElement: HTMLElement | null, cause: unknown) {
  const record = recordRendererError({
    source: "bootstrap",
    level: "root",
    scope: "main.bootstrap",
    cause,
  });
  recordRootRenderCrash();
  if (!rootElement) return;
  rootElement.replaceChildren();
  const shell = document.createElement("div");
  shell.setAttribute("role", "alert");
  shell.setAttribute("data-premount-recovery", "true");
  shell.style.cssText =
    "min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font-family:system-ui,-apple-system,sans-serif;background:#1b1b1c;color:#f4f4f5;";
  const card = document.createElement("div");
  card.style.cssText =
    "max-width:440px;width:100%;border:1px solid rgba(255,255,255,0.14);border-radius:10px;padding:16px;background:#242426;";
  const title = document.createElement("div");
  title.style.cssText = "font-size:15px;font-weight:600;";
  title.textContent = "界面初始化失败，已进入恢复页";
  const desc = document.createElement("p");
  desc.style.cssText = "margin:8px 0 0;font-size:12px;opacity:0.8;line-height:1.5;";
  desc.textContent = "请重试加载或以安全模式打开（跳过上次会话，保留全部历史与草稿）。";
  const meta = document.createElement("p");
  meta.style.cssText = "margin:8px 0 0;font-size:11px;font-family:monospace;opacity:0.7;";
  meta.textContent = `诊断 ID: ${record.id.slice(0, 8)} · ${record.errorName}`;
  const actions = document.createElement("div");
  actions.style.cssText = "margin-top:14px;display:flex;gap:8px;flex-wrap:wrap;";
  const reloadBtn = document.createElement("button");
  reloadBtn.type = "button";
  reloadBtn.textContent = "重新加载";
  reloadBtn.style.cssText =
    "padding:6px 12px;border-radius:6px;border:1px solid rgba(255,255,255,0.2);background:#3b82f6;color:#fff;font-size:12px;cursor:pointer;";
  reloadBtn.onclick = () => window.location.reload();
  const safeBtn = document.createElement("button");
  safeBtn.type = "button";
  safeBtn.textContent = "安全模式打开";
  safeBtn.style.cssText =
    "padding:6px 12px;border-radius:6px;border:1px solid rgba(255,255,255,0.2);background:transparent;color:#f4f4f5;font-size:12px;cursor:pointer;";
  safeBtn.onclick = () => {
    navigateToSafeMode();
  };
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.textContent = "复制脱敏诊断";
  copyBtn.style.cssText =
    "padding:6px 12px;border-radius:6px;border:1px solid rgba(255,255,255,0.2);background:transparent;color:#f4f4f5;font-size:12px;cursor:pointer;";
  copyBtn.onclick = () => {
    const text = formatRedactedDiagnosticSummary({
      stage: "pre-mount",
      incidentId: record.id,
    });
    void navigator.clipboard?.writeText(text).then(
      () => {
        copyBtn.textContent = "已复制诊断";
      },
      () => {},
    );
  };
  actions.append(reloadBtn);
  if (!/^\/(settings|tasks|bots|trajectory)(?:\/|$)/.test(window.location.pathname))
    actions.append(safeBtn);
  actions.append(copyBtn);
  card.append(title, desc, meta, actions);
  shell.append(card);
  rootElement.append(shell);
  // 挂载前恢复卡片已真正写入 DOM 后，显式通知主进程解除首屏隐藏门禁，避免停留在隐藏窗口。
  notifyDesktopPresentReady();
}

async function start() {
  const rootElement = document.getElementById("root");
  try {
    const desktop = initializeDesktopServices(
      () => getApplicationPreferences().locale,
      subscribeApplicationPreferences,
    );
    const origin = desktop ? "areal-ui://app" : location.origin;
    const scoped = desktop ? undefined : scopedBootstrap(new URL(window.location.href));
    const sessionCache = scoped ? undefined : createDesktopSessionCache(origin);
    const services = createHostReadServices(desktop, {
      scopedSurface: scoped?.route.kind,
      bootstrap: scoped?.bootstrap ?? desktop?.getHostTicket ?? getBrowserHostBootstrap,
      origin,
      cache: sessionCache,
      events: window,
    });
    // 读模型与命令探针：让桌面冒烟脚本观测与界面同源的 Host 读模型并复用同一命令路由，不增加额外 WebSocket。
    Object.defineProperty(globalThis, Symbol.for("areal.host.read"), {
      value: Object.freeze({
        snapshot: () => services.snapshot(),
        reads: services.reads,
        call: (name: Parameters<typeof call>[1], params: Parameters<typeof call>[2]) =>
          call(services, name, params),
      }),
      configurable: true,
    });
    if (!rootElement) throw new Error("Missing #root mount element");
    const standaloneRoute = scoped?.route ?? parseStandaloneSurface(window.location.search);
    const exitStandaloneSurface = () => {
      if (scoped) return window.close();
      const next = new URL(window.location.href);
      next.searchParams.delete("surface");
      next.searchParams.delete("projectId");
      next.searchParams.delete("threadId");
      window.location.assign(next.toString());
    };
    const workbench = standaloneRoute ? (
      <>
        {services.reads && <HostReadStatus reads={services.reads} />}
        <React.Suspense fallback={null}>
          <LazyStandaloneSurface
            services={services}
            scoped={!!scoped}
            route={standaloneRoute}
            onExit={exitStandaloneSurface}
          />
        </React.Suspense>
      </>
    ) : (
      <>
        {services.reads && <HostReadStatus reads={services.reads} />}
        <App services={services} />
      </>
    );
    createRoot(rootElement).render(
      <ErrorBoundary level="root" scope="workbench.root">
        <ApplicationIntlProvider>
          <TooltipProvider>
            {desktop || scoped ? workbench : <BrowserHostAuthGate>{workbench}</BrowserHostAuthGate>}
          </TooltipProvider>
        </ApplicationIntlProvider>
      </ErrorBoundary>,
    );
    markRendererStartup("render_root");
  } catch (cause) {
    renderPreMountRecovery(rootElement, cause);
  }
}
void start();
