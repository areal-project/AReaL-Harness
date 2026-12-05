export type ActionKey =
  | "Enter"
  | "Tab"
  | "Escape"
  | "Backspace"
  | "ArrowUp"
  | "ArrowDown"
  | "ArrowLeft"
  | "ArrowRight";

export type CoordinateAction =
  | { kind: "clickAt"; x: number; y: number }
  | { kind: "drag"; fromX: number; fromY: number; toX: number; toY: number; steps: number }
  | { kind: "pressAt"; x: number; y: number; key: ActionKey };

export type BrowserAction =
  | { kind: "click" | "hover"; ref: string }
  | { kind: "fill" | "selectOption"; ref: string; value: string }
  | { kind: "setChecked"; ref: string; checked: boolean }
  | { kind: "press"; ref: string; key: ActionKey }
  | { kind: "scroll"; target: "viewport"; deltaX: number; deltaY: number }
  | CoordinateAction;

export type WaitCondition =
  | { kind: "documentReady"; state: "interactive" | "complete" }
  | { kind: "checked" | "enabled"; ref: string; value: boolean }
  | { kind: "accessibleName"; ref: string; name: string };

export type WaitParameters = { timeoutMs: number; condition?: WaitCondition };

export type BatchStep =
  | { operation: "act"; snapshotId: string; action: BrowserAction }
  | ({ operation: "wait" } & WaitParameters);

export type BrowserToolInput =
  | { operation: "describe"; parameters: { topic?: string } }
  | {
      operation: "command";
      parameters: {
        pageId: string;
        command: import("@areal/browser-automation").BrowserCommandInput;
      };
    }
  | { operation: "openDocument"; parameters: { pageId: string; path: string } }
  | { operation: "navigate" | "newPage"; parameters: { pageId: string; url: string } }
  | {
      operation: "diagnostics";
      parameters: { pageId: string; kind: "console" | "network"; cursor?: number; limit?: number };
    }
  | {
      operation: "observe";
      parameters: {
        pageId: string;
        scope?: "document";
        rootRef?: string;
        budget?: { nodes?: number; textBytes?: number };
      };
    }
  | { operation: "capture"; parameters: { pageId: string; scope: "viewport" } }
  | { operation: "act"; parameters: { pageId: string; snapshotId: string; action: BrowserAction } }
  | { operation: "wait"; parameters: { pageId: string } & WaitParameters }
  | {
      operation: "runBatch";
      parameters: { pageId: string; snapshotId: string; steps: BatchStep[] };
    };
