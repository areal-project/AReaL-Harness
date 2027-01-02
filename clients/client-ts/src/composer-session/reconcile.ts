export function nextReceiptDelay(previous: number) {
  return Math.min(3000, previous * 2 + 50);
}

type Cancel = () => void;
type Clock = { now(): number; after(ms: number, run: () => void): Cancel };
type Observer = {
  /** Resolve true only after matching terminal evidence. Check ownership again after awaiting I/O. */
  read(commandId: string, current: () => boolean): Promise<boolean>;
  onSlow(): void;
};
type Entry = {
  observers: Map<Observer, Cancel>;
  reading: boolean;
  wakePending: boolean;
  delay: number;
  cancel?: Cancel;
};

/** One read lane per authority/thread/command, including across overlapping mounts. */
export class ReceiptReconciler {
  private readonly entries = new Map<string, Entry>();
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  watch(scope: string, commandId: string, observer: Observer, since = this.clock.now()) {
    const key = JSON.stringify([scope, commandId]);
    const entry: Entry = this.entries.get(key) ?? {
      observers: new Map(), reading: false, wakePending: false, delay: 0,
    };
    this.entries.set(key, entry);
    const current = () => entry.observers.has(observer);
    const stop = () => {
      if (!current()) return;
      entry.observers.get(observer)?.();
      entry.observers.delete(observer);
      if (!entry.observers.size) {
        entry.cancel?.();
        // Keep the lane until a detached read returns. A remount may already be waiting.
        if (!entry.reading) this.entries.delete(key);
      }
    };
    const wake = () => {
      if (current()) void this.poll(key, commandId, entry);
    };
    entry.observers.set(observer, this.clock.after(Math.max(0, since + 1001 - this.clock.now()), () => {
      if (current()) observer.onSlow();
    }));
    wake();
    return { stop, wake };
  }

  private async poll(key: string, commandId: string, entry: Entry) {
    if (entry.reading) {
      entry.wakePending = true;
      return;
    }
    const observer = [...entry.observers.keys()].at(-1);
    if (!observer) return;
    entry.cancel?.();
    entry.reading = true;
    entry.wakePending = false;
    let settled = false;
    try {
      settled = await observer.read(commandId, () => entry.observers.has(observer));
    } catch {
      // Read failures cannot establish whether the original write was admitted.
    }
    entry.reading = false;
    if (settled || !entry.observers.size) {
      for (const cancel of entry.observers.values()) cancel();
      entry.observers.clear();
      this.entries.delete(key);
      return;
    }
    if (entry.wakePending) return void this.poll(key, commandId, entry);
    entry.delay = nextReceiptDelay(entry.delay);
    entry.cancel = this.clock.after(entry.delay, () => void this.poll(key, commandId, entry));
  }
}
