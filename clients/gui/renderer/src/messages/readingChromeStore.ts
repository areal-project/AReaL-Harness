import { useSyncExternalStore } from "react";

export type ReadingChromeSnapshot = {
  readonly readingHistory: boolean;
  readonly overflowBelow: boolean;
};

/**
 * 轻量级阅读状态订阅存储（供 TimelineChrome 等局部组件通过 useSyncExternalStore 消费）。
 * 仅在 readingHistory 或 overflowBelow 的布尔值实际翻转时创建新快照并通知订阅者，
 * 避免普通滚动帧触发父级 Messages 重渲染。
 */
export class ReadingChromeStore {
  private snapshot: ReadingChromeSnapshot;
  private readonly listeners = new Set<() => void>();

  constructor(initial?: Partial<ReadingChromeSnapshot>) {
    this.snapshot = {
      readingHistory: Boolean(initial?.readingHistory),
      overflowBelow: Boolean(initial?.overflowBelow),
    };
  }

  getSnapshot = (): ReadingChromeSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  update = (patch: Partial<ReadingChromeSnapshot>): boolean => {
    const nextReadingHistory =
      patch.readingHistory !== undefined ? patch.readingHistory : this.snapshot.readingHistory;
    const nextOverflowBelow =
      patch.overflowBelow !== undefined ? patch.overflowBelow : this.snapshot.overflowBelow;

    if (
      nextReadingHistory === this.snapshot.readingHistory &&
      nextOverflowBelow === this.snapshot.overflowBelow
    ) {
      return false;
    }

    this.snapshot = {
      readingHistory: nextReadingHistory,
      overflowBelow: nextOverflowBelow,
    };
    for (const listener of this.listeners) {
      listener();
    }
    return true;
  };

  setReadingHistory = (readingHistory: boolean): boolean => this.update({ readingHistory });

  setOverflowBelow = (overflowBelow: boolean): boolean => this.update({ overflowBelow });

  reset = (): boolean => this.update({ readingHistory: false, overflowBelow: false });
}

export function createReadingChromeStore(
  initial?: Partial<ReadingChromeSnapshot>,
): ReadingChromeStore {
  return new ReadingChromeStore(initial);
}

/** 订阅 readingHistory / overflowBelow 布尔状态，仅在布尔值翻转时触发当前消费者重渲染。 */
export function useReadingChrome(store: ReadingChromeStore): ReadingChromeSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
