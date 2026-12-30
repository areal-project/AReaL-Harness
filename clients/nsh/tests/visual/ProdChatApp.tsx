import { host } from "nsh";
import { nativeBrowserPort } from "../../features/browser/port";
import { mountProductionMatrix } from "./ProductionMatrixApp";

// The offline matrix has no authenticated Host to arm WebKit's network policy.
// Keep the production workbench and supply deterministic command replies.
if (host?.params?.browserFixture) {
  const urls = new Map<string, string>();
  const epochs = new Map<string, number>();
  let polls = 0;
  let pending = "";
  const originFor = (url: string) => {
    if (!url) return "about:blank";
    try {
      return new URL(url).origin;
    } catch {
      return "about:blank";
    }
  };
  nativeBrowserPort.send = async ({ slotToken }, command) => {
    if (command.op === "state") {
      const url = urls.get(slotToken) ?? "";
      const title =
        pending && ++polls >= 2
          ? pending + " polled"
          : url.includes("/denied")
            ? "AReaL Denied Fixture"
            : url.includes("/stale")
              ? "AReaL Stale Fixture"
              : url.includes("/partial-timeout")
                ? "AReaL Partial Timeout Fixture"
                : url.includes("/partial-cancelled")
                  ? "AReaL Partial Cancelled Fixture"
                  : url
                    ? "AReaL Local Fixture"
                    : "";
      return {
        ready: true,
        url,
        title,
        docEpoch: epochs.get(slotToken) ?? 0,
        origin: originFor(url),
      };
    }
    if (command.op === "navigate") {
      urls.set(slotToken, command.url);
      epochs.set(slotToken, (epochs.get(slotToken) ?? 0) + 1);
    }
    if (command.op !== "park") {
      pending = command.op === "navigate" ? "" : command.op;
      polls = 0;
    }
    if (command.op === "inspect") return { error: "Use Safari’s Develop menu to inspect this tab" };
    if (command.op === "external") return { error: "Cannot open URL" };
    if (command.op === "clearSiteData") return { error: "Invalid site" };
    if (command.op === "importChromeCookies") {
      const url = urls.get(slotToken) ?? "";
      const liveEpoch = epochs.get(slotToken) ?? 0;
      if (url.includes("/stale")) {
        // Simulate A -> B navigation between UI state poll and native admission.
        urls.set(slotToken, "https://other.invalid/");
        epochs.set(slotToken, liveEpoch + 1);
      }
      const admittedEpoch = epochs.get(slotToken) ?? 0;
      const admittedOrigin = originFor(urls.get(slotToken) ?? "");
      if (
        command.expectedDocEpoch !== admittedEpoch ||
        command.expectedOrigin !== admittedOrigin
      ) {
        return { status: "cancelled", written: 0, skipped: 0, failed: 0 };
      }
      if (url.includes("/denied")) return { status: "denied", written: 0, skipped: 0, failed: 0 };
      if (url.includes("/partial-timeout")) return { error: "TIMEOUT", written: 1 };
      if (url.includes("/partial-cancelled")) return { error: "CANCELLED", written: 1 };
      return { status: "ok", written: 2, skipped: 1, failed: 0 };
    }
    if (command.op === "reload") throw Error("disconnected");
    return {};
  };
}

mountProductionMatrix("chat");
