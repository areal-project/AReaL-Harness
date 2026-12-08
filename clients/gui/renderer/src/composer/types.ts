import type { ConversationReference } from "../ConversationReferences.js";
import type { ImageAnnotationTarget } from "../imageAnnotations.js";
import type { Data, Action } from "../services.js";

export interface ComposerProps {
  surfaceLayout?: "default" | "compact";
  surfacePlacement?: "thread" | "home";
  inputTestId?: string;
  submitTestId?: string;
  project: Data;
  thread: Data;
  executionBlocked: boolean;
  action: Action;
  readAction?: Action;
  onPanel: (name: string) => void;
  onNew: () => void;
  onOpenTask?: (target: { projectId: string; taskId: string; runId: string }) => void;
  onSide?: (draft: string) => Promise<void>;
  conversationReferences?: readonly ConversationReference[];
  onAnnotate?: (target: ImageAnnotationTarget) => void;
  /** 供同会话对话流上的就地“继续执行”按钮复用唯一提交与 UNKNOWN 回执守卫。 */
  continueRef?: { current: (() => void) | null };
}
export type ComposerContext = ComposerProps & { readAction: Action };

export interface ComposerActions {
  submit: (value: string, invert?: boolean, approvePlan?: boolean) => Promise<void>;
  continueExecution: (ignoreDraft?: boolean) => Promise<void>;
  configure: (values: Data) => Promise<void>;
  runManualCompaction: () => Promise<void>;
}
