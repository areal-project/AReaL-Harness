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
    context.on("page", (page) => {
      void page
        .opener()
        .then((opener) => {
          if (opener) return page.close();
        })
        .catch(() => {});
    });
  }
  manage(page: Page) {
    this.managed.add(page);
    page.once("close", () => this.managed.delete(page));
  }
}
