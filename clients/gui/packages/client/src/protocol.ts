export type * from "../../remote-client/generated/host-protocol.js";

import type { LoopbackMethodMap } from "../../remote-client/generated/host-protocol.js";
export type BrowserMethod = Extract<keyof LoopbackMethodMap, `browser.${string}`>;
export type BrowserQuery = Extract<BrowserMethod, `browser.${string}.query`>;
export type BrowserCommand = Extract<BrowserMethod, `browser.${string}.command`>;
