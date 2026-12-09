import {
  createContext,
  createElement,
  useContext,
  useEffect,
  type ComponentProps,
  type ReactNode,
} from "react";
import type { useConversationHistory } from "../ConversationHistory.js";
import type { SystemNoticeEntry } from "../ConversationTimeline.js";
import type { Data } from "../services.js";
import type { Translate } from "../i18n/IntlProvider.js";
import type { Messages } from "../Messages.js";
import type {
  DisclosureRevealStoreContract,
  TurnPinRegistry,
  TurnPinSource,
} from "./transcriptHandle.js";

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
  viewId?: string;
  pinRegistry?: TurnPinRegistry;
  disclosureRevealStore?: DisclosureRevealStoreContract;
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
  /** 上一轮尾部被合并到本轮开头紧凑通知组里的系统事件，避免跨轮堆叠多道全宽横线分隔符。 */
  leadingExternalNotices?: SystemNoticeEntry[];
  /** 本轮尾部系统事件已由紧邻下一轮开头合并展示，此处不再重复渲染。 */
  tailNoticesAbsorbed?: boolean;
};

const PinTurnContext = createContext<TurnPinRegistry | null>(null);

export function PinTurnProvider({
  registry,
  children,
}: {
  registry: TurnPinRegistry | null;
  children: ReactNode;
}) {
  return createElement(PinTurnContext.Provider, { value: registry }, children);
}

/** 读取当前消息流所属的 ID 固定注册表（供子组件声明交互租约，非虚拟化容器内返回 null）。 */
export function useTurnPinRegistry(): TurnPinRegistry | null {
  return useContext(PinTurnContext);
}

/**
 * 声明交互期间固定目标轮次在 DOM 内（如播放中的 <audio>、打开的浮层/对话框、聚焦中的表单），
 * active 变为 false 或组件卸载时自动释放租约。
 */
export function usePinTurnWhile(
  turnId: string | undefined,
  source: TurnPinSource,
  active: boolean,
): void {
  const registry = useContext(PinTurnContext);
  useEffect(() => {
    if (!registry || !active || !turnId) return;
    const lease = registry.acquirePinLease(source, turnId);
    return () => {
      lease.release();
    };
  }, [registry, turnId, source, active]);
}
