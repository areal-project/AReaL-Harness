import type { Pages } from "../modeBPages.js";
import type { NetworkPolicy } from "../modeBPolicy.js";
import type { CDPSession } from "playwright-core";
export type FeatureContext = {
  method: string;
  params: unknown;
  pages: Pages;
  pageId: string;
  network: NetworkPolicy;
  grants: Map<string, unknown>;
  window: CDPSession;
};
