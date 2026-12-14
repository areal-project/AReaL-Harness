import type { ShellHostAdapter } from "../features/chat/types";

export { keyOf, type Target } from "../features/sidebar/index";
export type Anchor = { firstVisibleKey: string | null; offsetPt: number; atEnd: boolean };
export type ChatActions = {
  findOpen?: boolean;
  onFindClose?: () => void;
  findStepSignal?: { seq: number; direction: "next" | "prev" };
  focusComposerSignal?: number;
  onAnchorChange?: (anchor: Anchor) => void;
  restoreAnchor?: (Anchor & { threadId: string }) | null;
};

type Rpc = <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
export type WorkbenchHost = ShellHostAdapter & {
  browser?(
    project: string,
    thread: string,
  ): import("../features/browser/viewport").Viewport | undefined;
  httpOrigin?(): string | null;
  request?: Rpc;
  command?: Rpc;
};
