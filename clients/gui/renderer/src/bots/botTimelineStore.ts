import { useSyncExternalStore } from "react";
import type { BotActivityState, StepSummary, StreamingDraft } from "./botTypes.js";

export interface BotLiveTimelineSnapshot {
  streaming: StreamingDraft | null;
  activity: BotActivityState | null;
}

const EMPTY_SNAPSHOT: BotLiveTimelineSnapshot = Object.freeze({
  streaming: null,
  activity: null,
});

export interface BotTimelineStore {
  getSnapshot(botId: string): BotLiveTimelineSnapshot;
  subscribe(botId: string, listener: () => void): () => void;
  setActivity(botId: string, activity: BotActivityState | null): void;
  appendDelta(botId: string, messageId: string | undefined, delta: string): void;
  setSteps(botId: string, messageId: string | undefined, steps: StepSummary[]): void;
  clearStreaming(botId: string): void;
  clearForeground(botId: string): void;
  reset(): void;
}

/**
 * 按 botId 隔离高频流式文本（message.delta / message.step）与运行态（bot.activity）的外部 Store。
 * 通过 useSyncExternalStore 仅通知订阅了对应 botId 的消息列与输入框，避免每次 token 增量触发侧栏、收件箱与右侧工作台全树重渲染。
 */
export function createBotTimelineStore(): BotTimelineStore {
  const snapshots = new Map<string, BotLiveTimelineSnapshot>();
  const listenersByBot = new Map<string, Set<() => void>>();

  const emit = (botId: string) => {
    const listeners = listenersByBot.get(botId);
    if (!listeners || listeners.size === 0) return;
    for (const listener of listeners) listener();
  };

  const getSnapshot = (botId: string): BotLiveTimelineSnapshot => {
    if (!botId) return EMPTY_SNAPSHOT;
    return snapshots.get(botId) ?? EMPTY_SNAPSHOT;
  };

  const updateBot = (
    botId: string,
    updater: (cur: BotLiveTimelineSnapshot) => BotLiveTimelineSnapshot,
  ) => {
    if (!botId) return;
    const prev = snapshots.get(botId) ?? EMPTY_SNAPSHOT;
    const next = updater(prev);
    if (next.streaming === prev.streaming && next.activity === prev.activity) return;
    if (next.streaming === null && next.activity === null) {
      snapshots.delete(botId);
    } else {
      snapshots.set(botId, next);
    }
    emit(botId);
  };

  return {
    getSnapshot,
    subscribe(botId, listener) {
      if (!botId) return () => {};
      let set = listenersByBot.get(botId);
      if (!set) {
        set = new Set();
        listenersByBot.set(botId, set);
      }
      set.add(listener);
      return () => {
        const cur = listenersByBot.get(botId);
        if (!cur) return;
        cur.delete(listener);
        if (cur.size === 0) listenersByBot.delete(botId);
      };
    },
    setActivity(botId, activity) {
      updateBot(botId, (prev) => ({
        streaming: prev.streaming,
        activity,
      }));
    },
    appendDelta(botId, messageId, delta) {
      if (!delta) return;
      updateBot(botId, (prev) => {
        const cur = prev.streaming;
        const msgId = messageId || cur?.messageId || "stream";
        return {
          activity: prev.activity,
          streaming: {
            messageId: msgId,
            text: (cur && cur.messageId === msgId ? cur.text : "") + delta,
            steps: cur && cur.messageId === msgId ? cur.steps : [],
          },
        };
      });
    },
    setSteps(botId, messageId, steps) {
      updateBot(botId, (prev) => {
        const cur = prev.streaming;
        const msgId = messageId || cur?.messageId || "stream";
        return {
          activity: prev.activity,
          streaming: {
            messageId: msgId,
            text: cur && cur.messageId === msgId ? cur.text : "",
            steps,
          },
        };
      });
    },
    clearStreaming(botId) {
      updateBot(botId, (prev) => ({
        activity: prev.activity,
        streaming: null,
      }));
    },
    clearForeground(botId) {
      updateBot(botId, () => EMPTY_SNAPSHOT);
    },
    reset() {
      const affected = new Set<string>([...snapshots.keys(), ...listenersByBot.keys()]);
      snapshots.clear();
      for (const botId of affected) emit(botId);
    },
  };
}

export function useBotLiveTimeline(
  store: BotTimelineStore | undefined,
  botId: string,
): BotLiveTimelineSnapshot {
  return useSyncExternalStore(
    (onStoreChange) => (store && botId ? store.subscribe(botId, onStoreChange) : () => {}),
    () => (store && botId ? store.getSnapshot(botId) : EMPTY_SNAPSHOT),
    () => (store && botId ? store.getSnapshot(botId) : EMPTY_SNAPSHOT),
  );
}
