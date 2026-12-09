import type { useConversationHistory } from "../ConversationHistory.js";
import type { ComponentProps, ReactNode } from "react";
import type { Data } from "../services.js";
import type { Translate } from "../i18n/IntlProvider.js";
import type { Messages } from "../Messages.js";

type MessagesProps = ComponentProps<typeof Messages>;
type TurnCallbacks = Pick<
  MessagesProps,
  | "onFork"
  | "onContinue"
  | "onFile"
  | "onAgent"
  | "readTurnReview"
  | "onReview"
  | "responseActions"
  | "onLink"
> & {
  reloadGap: (gap: Data, trigger: HTMLElement | null) => void;
  readHere: () => void;
  onRevealCollapsed?: (element: HTMLElement) => void;
  loadHistory: ReturnType<typeof useConversationHistory>["load"];
  renderAgentMessage: (
    entry: Data,
    turn: Data,
    deferActions?: boolean,
    collapsible?: boolean,
    lastInteractiveItemId?: string,
  ) => ReactNode;
};
export type TurnContext = Pick<MessagesProps, "project" | "action" | "dark"> & {
  t: Translate;
  live: TurnCallbacks;
  owner: string;
  thread: Data;
  localThread: Data;
  readOnly: boolean;
  decisionShown: boolean;
  ordinary: boolean;
  canFork: boolean;
  forking: boolean;
  setForking: (forking: boolean) => void;
  forkError: { turnId: string; message: string } | null;
  setForkError: (error: TurnContext["forkError"]) => void;
  latestTurnId?: string;
  latestSchedules: Set<string>;
  editable?: string;
  creationAnchor?: string;
  continuableTurnId?: string;
  history: ReturnType<typeof useConversationHistory>;
  matchesFailedGap: (gap: Data) => boolean;
  retryHistory: ReactNode;
  onExpandUserMessage: () => void;
};
export type TurnLocation = {
  turn: Data;
  isInherited: boolean;
  forkPreTurnCompaction: boolean;
  inspectTurn: string;
  turnStartIncomplete: boolean;
  turnIndex?: number;
  totalTurns?: number;
  anchorTurnIndex?: number;
  forceEager?: boolean;
  measuredHeight?: number;
};
