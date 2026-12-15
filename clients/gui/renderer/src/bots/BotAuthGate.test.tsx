import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { ApplicationIntlProvider } from "../i18n/IntlProvider.js";
import { BotAuthGate } from "./BotAuthGate.js";
import type { BotsWorkspaceModel } from "./useBotsWorkspace.js";

it.each(["", "https://example.org"])(
  "keeps exactly one gateway action for URL %s",
  (gatewayUrl) => {
    const model = { gatewayStatus: { gatewayUrl } } as BotsWorkspaceModel;
    const html = renderToStaticMarkup(
      createElement(ApplicationIntlProvider, {
        children: createElement(BotAuthGate, { model, onOpenGatewayConfig: vi.fn() }),
      }),
    );
    expect(html.match(/配置服务地址/g)).toHaveLength(1);
    expect(html).toContain(
      gatewayUrl ? "bot-auth-edit-gateway-btn" : "bot-auth-config-gateway-btn",
    );
    if (!gatewayUrl) expect(html).toContain("管理员");
  },
);
