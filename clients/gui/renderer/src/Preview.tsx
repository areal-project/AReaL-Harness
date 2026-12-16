import { HostBrowserPanel } from "./HostBrowserPanel.js";
import type { BrowserWorkspaceRequest } from "./app-shell/useBrowserWorkspace.js";
import type { Action, Data, PlatformServices } from "./services.js";

export function Preview(props: {
  services: PlatformServices;
  projectId: string;
  threadId: string;
  pageId: string;
  state: Data;
  requestPage: (request: BrowserWorkspaceRequest) => Promise<Data>;
  fullAddress?: boolean;
  initialAddress?: import("./host-browser/useBrowserLaunch.js").AddressDraft;
  thread?: Data;
  action: Action;
  onReview: (turnId: string) => void;
  onTool: (itemId: string) => void;
  onError: (s: string) => void;
}) {
  return (
    <HostBrowserPanel
      key={JSON.stringify([props.projectId, props.threadId, props.pageId])}
      {...props}
    />
  );
}
