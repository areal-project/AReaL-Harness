import { TooltipProvider } from "@areal/ui-web";
import { createRoot } from "react-dom/client";
import { useEffect, useRef } from "react";
import type { HostReadCache } from "@areal/client";
import "./styles.css";
import "@areal/harness-ui/surfaces.css";
import { App } from "./App.js";
import { HostReadStatus } from "./HostReadStatus.js";
import { createHostReadServices, disposeHostReadServices } from "./host-services.js";
import { ApplicationIntlProvider } from "./i18n/IntlProvider.js";
import { ErrorBoundary } from "./resilience/ErrorBoundary.js";
import {
  installGlobalRendererErrorCapture,
  type RendererErrorRecord,
} from "./resilience/rendererErrorBuffer.js";
import type { PlatformServices } from "./services.js";
import { pairedTransport, type PairedConnection } from "./paired-transport.js";

installGlobalRendererErrorCapture();

const pairedServices = new WeakMap<
  PairedConnection,
  { hostId: string | undefined; services: PlatformServices }
>();

export function disposeSharedPairedWorkbench(
  client: PairedConnection,
  expectedServices?: PlatformServices,
) {
  const entry = pairedServices.get(client);
  if (!entry || (expectedServices && entry.services !== expectedServices)) return;
  disposeHostReadServices(entry.services);
  pairedServices.delete(client);
}

function resolvePairedServices(
  client: PairedConnection,
  hostId?: string,
  cache?: HostReadCache,
): PlatformServices {
  const existing = pairedServices.get(client);
  if (existing && existing.hostId === hostId) return existing.services;
  if (existing) disposeHostReadServices(existing.services);
  const services = createHostReadServices(undefined, {
    bootstrap: () => Promise.reject(new Error("Mobile uses the paired connection")),
    origin: location.origin,
    transport: pairedTransport(client),
    cache,
    events: window,
  });
  pairedServices.set(client, { hostId, services });
  return services;
}

/** 放在内部错误边界子树内，只有 App 真正成功提交渲染后才触发 onCommitted，首帧抛错时不会误触发。 */
function WorkbenchCommitSignal({ onCommitted }: { onCommitted?: () => void }) {
  const ref = useRef(onCommitted);
  ref.current = onCommitted;
  useEffect(() => {
    ref.current?.();
  }, []);
  return null;
}

/**
 * 手机与远程网页上的共享界面：与桌面、浏览器同一个 App，经已配对连接读写 Host。
 * 跨项目领域由 Host 按连接授权开放，未授权的入口按不可用降级。
 */
export function SharedPairedWorkbench({
  client,
  hostId,
  cache,
  viewKey,
  onCommitted,
  onRenderError,
}: {
  client: PairedConnection;
  hostId?: string;
  cache?: HostReadCache;
  viewKey?: number;
  onCommitted?: () => void;
  onRenderError?: (record: RendererErrorRecord) => void;
}) {
  const cacheRef = useRef(cache);
  cacheRef.current = cache;
  const stableCache: HostReadCache | undefined = cache
    ? {
        loadShell: async () => cacheRef.current?.loadShell?.(),
        saveShell: (shell) => cacheRef.current?.saveShell?.(shell),
        loadSession: async (target) => cacheRef.current?.loadSession?.(target),
        saveSession: (session) => cacheRef.current?.saveSession?.(session),
      }
    : undefined;
  const services = resolvePairedServices(client, hostId, stableCache);
  useEffect(() => {
    return () => {
      // 组件树因解绑/切换设备卸载时销毁旧 HostClient，避免后台重连定时器残留。
      disposeSharedPairedWorkbench(client, services);
    };
  }, [client, hostId, services]);
  return (
    <ErrorBoundary
      level="root"
      scope="paired.workbench"
      resetKey={viewKey ?? 0}
      onError={onRenderError}
    >
      <TooltipProvider>
        <WorkbenchCommitSignal onCommitted={onCommitted} />
        {services.reads && <HostReadStatus reads={services.reads} />}
        <App key={viewKey ?? 0} services={services} />
      </TooltipProvider>
    </ErrorBoundary>
  );
}

/** 给非 React 的旧页面（远程网页）挂载共享界面；只有 React 成功提交后再通知隐藏配对页。 */
export function mountSharedPairedWorkbench(
  element: HTMLElement,
  client: PairedConnection,
  callbacks?: {
    onCommitted?: () => void;
    onRenderError?: (record: RendererErrorRecord) => void;
  },
) {
  const root = createRoot(element);
  root.render(
    <ErrorBoundary level="root" scope="paired.remoteWebRoot" onError={callbacks?.onRenderError}>
      <ApplicationIntlProvider>
        <SharedPairedWorkbench
          client={client}
          onCommitted={callbacks?.onCommitted}
          onRenderError={callbacks?.onRenderError}
        />
      </ApplicationIntlProvider>
    </ErrorBoundary>,
  );
  return () => root.unmount();
}
