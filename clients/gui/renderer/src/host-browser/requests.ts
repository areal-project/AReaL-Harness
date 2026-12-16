export type PreviewViewport = { mode: "auto" } | { mode: "device"; width: number; height: number };

export type OwnedPreviewOperation =
  | "input"
  | "setViewport"
  | "show"
  | "navigate"
  | "back"
  | "forward"
  | "reload"
  | "stop"
  | "state"
  | "external"
  | "standalone"
  | "devtools"
  | "openLink"
  | "release"
  | "claim"
  | "takeover"
  | "captureRegion"
  | "captureElement"
  | "selectElement"
  | "cancelElementSelection"
  | "checkElement"
  | "endRegion"
  | "beginStyleTrial"
  | "applyStyleTrial"
  | "undoStyleTrial"
  | "redoStyleTrial"
  | "styleTrialState"
  | "captureStyleTrialAfter"
  | "clearStyleTrial"
  | "newPage"
  | "selectPage"
  | "subscribe"
  | "unsubscribe"
  | "allowNextDownload"
  | "discoverFrames"
  | "registerDocument"
  | "openDocument"
  | "fileHandoff"
  | "cancelFileHandoff"
  | "cancelDownload"
  | "authorizeFrameOrigin"
  | "reloadFrameOrigin"
  | "revokeFrameOrigin";

export type PreviewOwner = {
  projectId: string;
  threadId: string;
  pageId?: string;
  captureId?: string;
  downloadId?: string;
  url?: string;
  userIntent?: boolean;
  visible?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
  [key: string]: unknown;
};

export type OwnedPreviewRequest = PreviewOwner &
  (
    | {
        operation:
          | "show"
          | "back"
          | "forward"
          | "reload"
          | "stop"
          | "external"
          | "standalone"
          | "devtools"
          | "claim"
          | "takeover"
          | "captureRegion"
          | "captureElement"
          | "cancelElementSelection"
          | "subscribe"
          | "unsubscribe";
      }
    | { operation: "state"; reconcile?: "explicit" }
    | {
        operation: "input";
        pageId: string;
        event: import("@areal/client/protocol").BrowserDesktopInput;
        documentGeneration: number;
        pageGeneration: number;
      }
    | { operation: "setViewport"; pageId: string; viewport: PreviewViewport }
    | { operation: "newPage"; signal?: AbortSignal }
    | { operation: "openLink"; url: string }
    | {
        operation: "navigate";
        url: string;
        signal?: AbortSignal;
        sessionId?: string;
        pageGeneration?: number;
        documentGeneration?: number;
      }
    | { operation: "release"; userIntent: true }
    | { operation: "selectPage" | "cancelFileHandoff"; pageId: string }
    | {
        operation:
          | "discoverFrames"
          | "registerDocument"
          | "openDocument"
          | "fileHandoff"
          | "authorizeFrameOrigin"
          | "reloadFrameOrigin"
          | "revokeFrameOrigin"
          | "allowNextDownload";
        pageId: string;
        userIntent: true;
      }
    | { operation: "cancelDownload"; pageId: string; downloadId: string; userIntent: true }
    | { operation: "endRegion"; pageId: string; captureId: string }
    | {
        operation: "checkElement" | "beginStyleTrial";
        pageId: string;
        captureId: string;
        elementId: string;
      }
    | { operation: "selectElement"; pageId: string; captureId: string; x: number; y: number }
    | {
        operation: "applyStyleTrial";
        pageId: string;
        trialId: string;
        property: string;
        value: string;
      }
    | {
        operation:
          | "undoStyleTrial"
          | "redoStyleTrial"
          | "styleTrialState"
          | "captureStyleTrialAfter"
          | "clearStyleTrial";
        pageId: string;
        trialId: string;
      }
  );

export type PreviewRequest =
  | OwnedPreviewRequest
  | {
      operation: "hide";
      captureId: string;
      projectId: string;
      threadId: string;
      pageId: string;
      [key: string]: unknown;
    }
  | {
      operation: "hide";
      captureId?: undefined;
      projectId?: unknown;
      threadId?: unknown;
      pageId?: unknown;
      [key: string]: unknown;
    };
