import type { FeatureContext } from "./context.js";
import { permits } from "../modeBPolicy.js";

export const profile = {
  prefix: "browser.profile.",
  enabled: true,
  async handle(context: FeatureContext): Promise<Record<string, unknown>> {
    const { op } = context.params as { op?: string };
    if (op === "importChrome") throw Error("importChrome retired");
    if (
      context.method !== "browser.profile.command" ||
      (op !== "external" && op !== "devtools" && op !== "standalone")
    )
      throw Error("INVALID_PARAMS");
    const tab = context.pages.tabs.get(context.pageId);
    if (!tab || tab.side.input !== context.window || tab.side.snapshot().owner !== "human")
      throw Error("FORBIDDEN");
    const { side, generation } = tab;
    const epoch = side.snapshot().identity.controlEpoch;
    const webUrl = side.page.url();
    if (await side.devtoolsActive()) throw Error("CONTROL_BUSY");
    if (op === "devtools") await side.openDevTools();
    else if (op === "standalone") await context.side.show();
    else if (webUrl.length > 8192 || !permits(webUrl, await context.network.ports()))
      throw Error("FORBIDDEN");
    if (
      context.pages.tabs.get(context.pageId) !== tab ||
      tab.generation !== generation ||
      side.snapshot().identity.controlEpoch !== epoch ||
      side.snapshot().owner !== "human" ||
      side.page.isClosed() ||
      side.page.url() !== webUrl
    )
      throw Error("STALE_GENERATION");
    return op === "external" ? { confirmed: true, webUrl } : { confirmed: true, [op]: true };
  },
};
