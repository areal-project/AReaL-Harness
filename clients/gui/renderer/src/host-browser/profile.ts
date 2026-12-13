import type { HostBrowser } from "@areal/client";
import type { BrowserFence } from "@areal/client/protocol";
import type { Data, PreviewRequest, PlatformServices } from "../services.js";
import type { ReactNode } from "react";
export const profile = {
  enabled: false,
  async data(_browser: HostBrowser, _params: Data): Promise<Data> {
    throw Error("CAPABILITY_UNAVAILABLE");
  },
  handles(_request: PreviewRequest) {
    return false;
  },
  async run(_browser: HostBrowser, _fence: BrowserFence, _request: PreviewRequest): Promise<Data> {
    throw Error("CAPABILITY_UNAVAILABLE");
  },
  panel(_props: {
    services: PlatformServices;
    projectId: string;
    threadId: string;
    pageId: string;
  }): ReactNode {
    return null;
  },
};
