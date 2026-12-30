import { host } from "nsh";
import { nativeBrowserPort } from "../../features/browser/port";
import { mountProductionMatrix } from "./ProductionMatrixApp";

// The offline matrix has no authenticated Host to arm WebKit's network policy.
// Keep the production workbench and supply deterministic command replies.
if (host?.params?.browserFixture) {
  const urls = new Map<string, string>();
  let polls = 0;
  let pending = "";
  nativeBrowserPort.send = async ({ slotToken }, command) => {
    if (command.op === "state") {
      const url = urls.get(slotToken) ?? "";
      const title =
        pending && ++polls >= 2
          ? pending + " polled"
          : url.includes("/denied")
            ? "AReaL Denied Fixture"
            : url
              ? "AReaL Local Fixture"
              : "";
      return { ready: true, url, title };
    }
    if (command.op === "navigate") urls.set(slotToken, command.url);
    if (command.op !== "park") {
      pending = command.op === "navigate" ? "" : command.op;
      polls = 0;
    }
    if (command.op === "inspect") return { error: "Use Safari’s Develop menu to inspect this tab" };
    if (command.op === "external") return { error: "Cannot open URL" };
    if (command.op === "clearSiteData") return { error: "Invalid site" };
    if (command.op === "importChromeCookies") {
      const url = urls.get(slotToken) ?? "";
      if (url.includes("/denied")) return { status: "denied", written: 0, skipped: 0, failed: 0 };
      return { status: "ok", written: 2, skipped: 1, failed: 0 };
    }
    if (command.op === "reload") throw Error("disconnected");
    return {};
  };
}

mountProductionMatrix("chat");
