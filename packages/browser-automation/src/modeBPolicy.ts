import type { BrowserContext, Page } from "playwright-core";

export function permits(raw: string, ports: readonly number[], socket = false) {
  try {
    const url = new URL(raw);
    return (
      ports.length > 0 &&
      ports.every((p) => Number.isInteger(p) && p > 0 && p <= 65535) &&
      (socket ? ["ws:", "wss:"] : ["http:", "https:"]).includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !ports.includes(Number(url.port || (["https:", "wss:"].includes(url.protocol) ? 443 : 80)))
    );
  } catch {
    return false;
  }
}

export class TargetOwnershipGraph<T> {
  private readonly children = new Map<T, Set<T>>();
  own(parent: T, child: T) {
    if (!this.children.has(parent)) this.children.set(parent, new Set());
    this.children.get(parent)!.add(child);
  }
  descendants(root: T) {
    const seen = new Set([root]);
    for (const page of seen) {
      for (const child of this.children.get(page) ?? []) seen.add(child);
    }
    return [...seen].slice(1).reverse();
  }
  take(root: T) {
    const pages = this.descendants(root);
    // 中间弹窗已关闭时，未关闭的子窗仍由上层页面负责。
    const children = this.children.get(root);
    this.children.delete(root);
    for (const [parent, siblings] of this.children) {
      if (siblings.delete(root) && children)
        for (const child of children) if (child !== parent) siblings.add(child);
    }
    return pages;
  }
}

async function bestEffort(pages: Page[]) {
  if (!pages.length) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.all(
        pages.map(async (page) => {
          if (!page.isClosed()) await page.close().catch(() => {});
        }),
      ),
      new Promise((resolve) => {
        timer = setTimeout(resolve, 1000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Playwright 路由只回调首跳。管道拦截覆盖 Chromium 自动继续的每一跳。
export class NetworkPolicy {
  private readonly paused = new Map<string, string>();
  private readonly managed = new Set<Page>();
  constructor(readonly ports: () => Promise<number[]>) {}
  observe(message: {
    method?: string;
    sessionId?: string;
    params?: { requestId: string; request: { url: string } };
  }) {
    if (message.method === "Fetch.requestPaused" && message.params)
      this.paused.set(
        message.sessionId + ":" + message.params.requestId,
        message.params.request.url,
      );
  }
  async send(message: { method: string; sessionId?: string; params?: { requestId?: string } }) {
    if (!message.method.startsWith("Fetch.") || !message.params?.requestId) return message;
    const { requestId } = message.params;
    const key = message.sessionId + ":" + requestId;
    const url = this.paused.get(key);
    this.paused.delete(key);
    if (message.method === "Fetch.continueRequest" && (!url || !permits(url, await this.ports())))
      return {
        ...message,
        method: "Fetch.failRequest",
        params: { requestId, errorReason: "BlockedByClient" },
      };
    return message;
  }
  async install(context: BrowserContext) {
    await context.routeWebSocket("**/*", async (socket) => {
      if (permits(socket.url(), await this.ports(), true)) socket.connectToServer();
      else await socket.close();
    });
    await context.route("**/*", async (route) => {
      const req = route.request();
      let allowed = false;
      try {
        allowed = this.managed.has(req.frame().page()) && permits(req.url(), await this.ports());
      } catch {}
      if (!allowed) return route.abort("blockedbyclient");
      return route.continue();
    });
  }
  private readonly ownership = new TargetOwnershipGraph<Page>();
  manage(page: Page) {
    this.managed.add(page);
    this.watch(page);
  }
  private readonly watched = new WeakSet<Page>();
  private watch(page: Page) {
    if (this.watched.has(page)) return;
    this.watched.add(page);
    page.on("popup", (child) => {
      if (this.watched.has(child) || child.isClosed()) return;
      this.ownership.own(page, child);
      this.watch(child);
      // 弹窗仍立即拦截。若关闭失败，保留归属，在父页面退出时重试。
      void bestEffort([child]);
    });
    page.once("close", () => {
      this.managed.delete(page);
      void bestEffort(this.ownership.take(page));
    });
  }
  closePopups(page?: Page) {
    const roots = page ? [page] : [...this.managed];
    return bestEffort(roots.flatMap((root) => this.ownership.descendants(root)));
  }
}
