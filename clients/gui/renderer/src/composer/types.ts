import type { ConversationReference } from "../ConversationReferences.js";
import type { ImageAnnotationTarget } from "../imageAnnotations.js";
import type { PersistentEditorBridge } from "../prompt-editor/PersistentEditorBridge.js";
import type { Data, Action, PlatformServices } from "../services.js";

export interface ComposerProps {
  surfaceLayout?: "default" | "compact";
  surfacePlacement?: "thread" | "home";
  inputTestId?: string;
  submitTestId?: string;
  project: Data;
  thread: Data;
  executionBlocked: boolean;
  deferred?: ReturnType<NonNullable<NonNullable<PlatformServices["writes"]>["deferred"]>>;
  stageSend?: NonNullable<PlatformServices["writes"]>["stageSend"];
  action: Action;
  readAction?: Action;
  onPanel: (name: string) => void;
  onNew: () => void;
  onOpenTask?: (target: { projectId: string; taskId: string; runId: string }) => void;
  onSide?: (draft: string) => { accepted: true };
  conversationReferences?: readonly ConversationReference[];
  onAnnotate?: (target: ImageAnnotationTarget) => void;
  persistentEditor?: PersistentEditorBridge;
}
export type ComposerContext = ComposerProps & { readAction: Action };

export interface ComposerActions {
  submit: (value: string, invert?: boolean, approvePlan?: boolean) => Promise<void>;
  continueExecution: () => Promise<void>;
  configure: (values: Data) => Promise<void>;
  runManualCompaction: () => Promise<void>;
}
