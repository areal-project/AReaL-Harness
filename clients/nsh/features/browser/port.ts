import type { BrowserRequest, BrowserReply } from "../../generated/domains/nsh_browser";
import { SessionBridge } from "../../shared/sessionStateRuntime";

export type ViewIdentity = { slotToken: string; viewGen: number };
export type PickCitation = {
  rect: { x: number; y: number; width: number; height: number };
  source: string;
  snippet: string;
  rules: Record<string, string>[];
};
export type CookieImportStatus = "ok" | "denied" | "busy" | "unsupported" | "cancelled";
export type BrowserCommand =
  | { op: "agent"; command: BrowserRequest | { op: "pick"; origin: string; docEpoch: number } }
  | { op: "state" | "back" | "forward" | "stop" | "reload" | "external" | "inspect" }
  | { op: "importChromeCookies"; expectedDocEpoch: number; expectedOrigin: string }
  | { op: "navigate"; url: string }
  | { op: "park"; hidden: boolean }
  | { op: "clearSiteData"; scope: "domain" | "all" }
  | { op: "dialog"; accept: boolean; text: string }
  | { op: "evaluate"; script: string }
  | {
      op: "takeSnapshot";
      afterScreenUpdates: boolean;
      rect?: { x: number; y: number; width: number; height: number };
    };
export type BrowserState = {
  docEpoch?: number;
  origin?: string;
  title?: string;
  url?: string;
  scrollY?: number;
  loading?: boolean;
  estimatedProgress?: number;
  canGoBack?: boolean;
  canGoForward?: boolean;
  ready?: boolean;
  pinned?: boolean;
  error?: string;
  onNewWindow?: string;
  dialog?: { kind: "alert" | "confirm" | "prompt"; message: string; initial: string };
};
export type BrowserCommandReply = BrowserState & {
  value?: unknown;
  png?: string;
  citation?: PickCitation;
  result?: Partial<BrowserReply>;
  phase?: string;
  code?: string;
  status?: CookieImportStatus;
  written?: number;
  skipped?: number;
  failed?: number;
};
export interface BrowserPort {
  register(view: ViewIdentity, ephemeral: boolean): void;
  release(view: ViewIdentity): void;
  send(view: ViewIdentity, command: BrowserCommand): Promise<BrowserCommandReply>;
}

let request = 0;
export const nativeBrowserPort: BrowserPort = {
  register(view, ephemeral) {
    SessionBridge.browserPreRegisterSlot(
      JSON.stringify({
        ...view,
        storePolicy: ephemeral ? "ephemeral" : "persistent_shared",
        inspectable: true,
      }),
    );
  },
  release(view) {
    SessionBridge.browserReleaseSlot(view.slotToken, view.viewGen);
  },
  async send(view, command): Promise<BrowserCommandReply> {
    const reply = JSON.parse(
      await SessionBridge.browserSlotCommand(
        JSON.stringify({
          slotToken: view.slotToken,
          expectedViewGen: view.viewGen,
          requestId: String(++request),
          timeoutMs: command.op === "importChromeCookies" ? 30000 : 10000,
          ...command,
        }),
      ),
    );
    return command.op === "agent" ? { ...reply, result: reply } : reply;
  },
};
