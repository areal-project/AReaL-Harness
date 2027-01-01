import { enterAction } from "./controller";

/** 组合结束和同一次确认键可能分两次到达。吞掉尾随 Enter，也不把它回交给默认换行命令。 */
export function imeGuard(now = () => performance.now()) {
  let marked = false;
  let ended = -Infinity;
  return {
    update(active: boolean) {
      if (marked && !active) ended = now();
      marked = active;
    },
    blocked(native: boolean, enter = false) {
      return native || marked || (enter && now() - ended < 30);
    },
  };
}

/** 同一次未变更草稿修订上的快速双击 Enter 防重窗口（ms）。 */
export const RAPID_ENTER_GUARD_MS = 150;

export type SendKeyDecision =
  | { kind: "newline" }
  | { kind: "submit"; busy?: "queue" | "steer" }
  | { kind: "ignore"; reason: "ime" | "disabled" | "reentrant" | "duplicate" | "ignored" };

export type SendKeyInput = {
  key: "Enter" | "Mod-Enter" | "Shift-Enter" | string;
  shiftKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  nativeComposing: boolean;
  editable: boolean;
  shortcut: "enter" | "modifier";
  busy?: "queue" | "steer";
};

/**
 * Alma 风格单入口 `SendKey` 防闪断与防重复提交守卫：
 * - 统一收口 IME 组合保护（含结束 30ms 尾随回车吞噬）；
 * - 统一判定 `Enter` / `Shift-Enter` / `Mod-Enter` 语义；
 * - 按编辑修订号 (`editRevision`) + 可重入锁 (`inFlight`) + 150ms 防抖窗口杜绝快速双敲 Enter 重复派发，
 *   同时在草稿清空或用户继续输入新内容时立即放行下一次合法发送。
 */
export function createSendKeyGuard(options: {
  now?: () => number;
  rapidWindowMs?: number;
} = {}) {
  const now = options.now ?? (() => performance.now());
  const rapidWindowMs = options.rapidWindowMs ?? RAPID_ENTER_GUARD_MS;
  const ime = imeGuard(now);
  let editRevision = 0;
  let inFlight = false;
  let lastSubmittedRevision = -1;
  let lastSubmittedAt = -Infinity;

  return {
    ime,
    get revision() {
      return editRevision;
    },
    noteComposition(active: boolean) {
      ime.update(active);
    },
    noteEdit() {
      editRevision += 1;
    },
    blocked(nativeComposing: boolean, enter = false) {
      return ime.blocked(nativeComposing, enter);
    },
    dispatch(
      input: SendKeyInput,
      handlers: {
        onNewline: () => void;
        onSubmit: (busy?: "queue" | "steer") => void;
      },
    ): SendKeyDecision {
      if (!input.editable) return { kind: "ignore", reason: "disabled" };
      const isEnter = input.key === "Enter" || input.key === "Mod-Enter" || input.key === "Shift-Enter";
      if (ime.blocked(input.nativeComposing, isEnter)) {
        return { kind: "ignore", reason: "ime" };
      }
      const action = enterAction(
        {
          key: isEnter ? "Enter" : input.key,
          shiftKey: input.shiftKey || input.key === "Shift-Enter",
          metaKey: input.metaKey || input.key === "Mod-Enter",
          ctrlKey: input.ctrlKey,
          isComposing: false,
        },
        input.shortcut,
        input.busy,
      );
      if (action === "ignore") return { kind: "ignore", reason: "ignored" };
      if (action === "newline") {
        handlers.onNewline();
        return { kind: "newline" };
      }
      if (inFlight) return { kind: "ignore", reason: "reentrant" };
      const timestamp = now();
      if (
        lastSubmittedRevision === editRevision &&
        timestamp - lastSubmittedAt < rapidWindowMs
      ) {
        return { kind: "ignore", reason: "duplicate" };
      }
      inFlight = true;
      lastSubmittedRevision = editRevision;
      lastSubmittedAt = timestamp;
      const busyMode = action === "send" ? undefined : action;
      try {
        handlers.onSubmit(busyMode);
      } finally {
        inFlight = false;
      }
      return { kind: "submit", busy: busyMode };
    },
  };
}
