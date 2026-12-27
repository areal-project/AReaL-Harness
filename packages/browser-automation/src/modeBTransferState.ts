import { randomUUID } from "node:crypto";
import type { Frame, Download, Dialog } from "playwright-core";
import type { ModeBSidecar } from "./modeBSidecar.js";

type Activity = { visible: boolean; focused: boolean };
export async function transferState(side: ModeBSidecar, selected: () => boolean) {
  const { page, input } = side;
  const listeners = new Set<() => void>();
  const frames = new Map<string, { frame: Frame; revision: number }>();
  const origins = new Map<Frame, string>();
  let documentGrant: { origin: string; committed: boolean } | undefined;
  const downloads = new Map<string, Download>();
  let activity: Activity = { visible: false, focused: false };
  const invalidate = () => {
    for (const listener of listeners) listener();
  };
  const reset = (keepDocument = false) => {
    origins.clear();
    if (!keepDocument) documentGrant = undefined;
    invalidate();
  };
  const register = (frame: Frame) => frames.set(randomUUID(), { frame, revision: 1 });
  page.frames().forEach(register);
  page.on("frameattached", register);
  page.on("framedetached", (frame) => {
    for (const [key, entry] of frames) if (entry.frame === frame) frames.delete(key);
    origins.delete(frame);
    invalidate();
  });
  // 下载触发的请求可能永不提交，不在 request 事件上撤销原文档。
  page.on("framenavigated", (frame) => {
    for (const entry of frames.values()) if (entry.frame === frame) entry.revision++;
    if (frame === page.mainFrame()) {
      activity = { visible: false, focused: false };
      // 只允许预先绑定的临时来源提交一次。后续重载、同页跳转和换主均撤销。
      if (
        documentGrant &&
        !documentGrant.committed &&
        new URL(frame.url()).origin === documentGrant.origin
      ) {
        documentGrant.committed = true;
        reset(true);
      } else reset();
    } else invalidate();
  });
  page.once("close", () => reset());

  // 只接收隔离世界产生的焦点事件。关闭 Playwright 的焦点模拟。
  const worldName = "areal-activity";
  const binding = "activity_" + randomUUID().replaceAll("-", "");
  await input.send("Emulation.setFocusEmulationEnabled", { enabled: false });
  await input.send("Runtime.addBinding", { name: binding, executionContextName: worldName });
  let contextId: number | undefined;
  input.on("Runtime.bindingCalled", (event) => {
    if (event.name !== binding || contextId !== event.executionContextId) return;
    activity = { visible: event.payload !== "hidden", focused: event.payload === "focused" };
    if (!activity.focused) invalidate();
  });
  const refresh = async () => {
    const { frameTree } = await input.send("Page.getFrameTree");
    const world = await input.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName,
    });
    contextId = world.executionContextId;
    await input.send("Runtime.evaluate", {
      contextId,
      expression: `(() => {
        const update = () => ${binding}(document.hidden ? "hidden" : document.hasFocus() ? "focused" : "visible");
        for (const event of ["focus","blur","visibilitychange"]) addEventListener(event, update, true);
        update();
      })()`,
    });
  };
  await input.send("Runtime.enable");
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      contextId = undefined;
      void refresh().catch(() => {});
    }
  });
  await refresh();
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const frame = req.frame();
    // 后注册的页面路由负责核验并响应。未命中的本地文档不得回落到网络。
    if (url.hostname.endsWith(".invalid")) return route.abort("blockedbyclient");
    const origin = origins.get(frame);
    if (origin && origin !== url.origin) return route.abort("blockedbyclient");
    return route.fallback();
  });
  return {
    reset,
    state: () => ({ selected: selected(), ...activity }),
    onInvalidate(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    frames: () => Array.from(frames, ([frameId, entry]) => ({ frameId, ...entry })),
    frame(frameId: string, revision: number) {
      const entry = frames.get(frameId);
      if (!entry || entry.revision !== revision || entry.frame.isDetached())
        throw Error("STALE_GENERATION");
      return entry.frame;
    },
    setOrigin(frameId: string, revision: number, origin?: string) {
      const frame = this.frame(frameId, revision);
      if (origin) origins.set(frame, origin);
      else origins.delete(frame);
    },
    bindDocument(origin: string) {
      const url = new URL(origin);
      if (url.protocol !== "https:" || !url.hostname.endsWith(".invalid") || url.origin !== origin)
        throw Error("FORBIDDEN");
      const grant = { origin, committed: false };
      documentGrant = grant;
      return () => selected() && documentGrant === grant && !page.isClosed();
    },
    downloads,
    onDownload(listener: (id: string, download: Download) => void) {
      const start = (download: Download) => {
        const id = randomUUID();
        downloads.set(id, download);
        listener(id, download);
        void download
          .failure()
          .finally(() => downloads.delete(id))
          .catch(() => {});
      };
      page.on("download", start);
      return () => page.off("download", start);
    },
    onDialog(listener: (dialog: Dialog) => void) {
      page.on("dialog", listener);
      return () => page.off("dialog", listener);
    },
  };
}
