import { randomUUID } from "node:crypto";
import type { BrowserContext, Page } from "playwright-core";
import { ModeBSidecar } from "./modeBSidecar.js";
import { NetworkPolicy, permits } from "./modeBPolicy.js";

export type Viewport = { width: number; height: number; scale: number };
export type PageInput = Partial<Viewport> & { op?: string; url?: string; pageId?: string };
type Tab = { side: ModeBSidecar; viewport: Viewport; generation: number; loading: boolean };
export function bounded(v: Partial<Viewport>): v is Viewport {
  return (
    Number.isInteger(v.width) &&
    Number.isInteger(v.height) &&
    v.width! >= 1 &&
    v.height! >= 1 &&
    v.width! <= 1920 &&
    v.height! <= 1080 &&
    typeof v.scale === "number" &&
    v.scale >= 0.5 &&
    v.scale <= 4
  );
}
export class Pages {
  readonly tabs = new Map<string, Tab>();
  constructor(
    readonly context: BrowserContext,
    readonly policy: NetworkPolicy,
  ) {}
  async add(id: string, viewport: Viewport, blank?: Page) {
    if (!bounded(viewport) || this.tabs.size >= 16) throw Error("LIMIT_EXCEEDED");
    const side = await ModeBSidecar.tab(this.context, this.policy, blank);
    const tab = { side, viewport, generation: 1, loading: false };
    side.page.on("framenavigated", (frame) => {
      if (frame === side.page.mainFrame() && !frame.url().startsWith("chrome-error:"))
        tab.generation++;
    });
    side.page.on("load", () => (tab.loading = false));
    try {
      await this.resize(tab, viewport);
    } catch (e) {
      await side.page.close();
      throw e;
    }
    this.tabs.set(id, tab);
    return tab;
  }
  async resize(tab: Tab, { width, height, scale }: Viewport) {
    await tab.side.page.setViewportSize({ width, height });
    await tab.side.input.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: scale,
      mobile: false,
    });
    // 经典滚动条会随页面内容改变 clientWidth。下一页和帧的尺寸必须保留完整的设备视口。
    const applied = tab.side.page.viewportSize();
    if (!applied || applied.width !== width || applied.height !== height)
      throw Error("Viewport mismatch");
    tab.viewport = { ...applied, scale };
  }
  async command(id: string, p: PageInput) {
    const tab = this.tabs.get(id)!;
    const { page, input } = tab.side;
    const timeout = { waitUntil: "commit", timeout: 6000 } as const;
    switch (p.op) {
      case "setViewport":
        if (!bounded(p)) throw Error("LIMIT_EXCEEDED");
        await this.resize(tab, p);
        break;
      case "stop":
        await input.send("Page.stopLoading");
        tab.loading = false;
        break;
      case "createTab": {
        const next = randomUUID();
        await this.add(next, tab.viewport);
        return next;
      }
      case "selectPage":
        if (!p.pageId || !this.tabs.has(p.pageId)) throw Error("STALE_GENERATION");
        return p.pageId;
      case "closeTab": {
        if (!p.pageId || !this.tabs.has(p.pageId)) throw Error("STALE_GENERATION");
        const index = [...this.tabs.keys()].indexOf(p.pageId);
        await this.tabs.get(p.pageId)!.side.page.close();
        this.tabs.delete(p.pageId);
        const ids = [...this.tabs.keys()];
        return id === p.pageId ? (ids[index] ?? ids.at(-1)) : id;
      }
      case "navigate":
      case "back":
      case "forward":
      case "reload": {
        if (p.op === "navigate" && (!p.url || !permits(p.url, await this.policy.ports())))
          throw Error("FORBIDDEN");
        if (p.op === "back" || p.op === "forward") {
          const { entries, currentIndex } = await input.send("Page.getNavigationHistory");
          if (!entries[currentIndex + (p.op === "back" ? -1 : 1)]) throw Error("INVALID_PARAMS");
        }
        tab.loading = true;
        try {
          if (p.op === "navigate") await page.goto(p.url!, timeout);
          else if (p.op === "reload") await page.reload(timeout);
          else if (p.op === "back") await page.goBack(timeout);
          else await page.goForward(timeout);
        } catch (e) {
          tab.loading = false;
          await input.send("Page.stopLoading");
          throw Error(String(e).match(/net::ERR_[A-Z_]+/)?.[0] ?? "NAVIGATION_FAILED");
        }
        break;
      }
      default:
        throw Error("INVALID_PARAMS");
    }
    return id;
  }
}
