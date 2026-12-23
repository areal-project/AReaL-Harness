import timers from "node:timers";

// 每次退出只有一个自动等待预算。选择等待后续期，继续原请求，不重发任何操作。
export class QuitDeadline {
  private timer?: NodeJS.Timeout;
  private remaining: number;
  private started = 0;
  private dialog?: Promise<void>;
  private finished = false;

  constructor(
    private readonly onTimeout: () => Promise<void>,
    private readonly now = () => performance.now(),
    private readonly budget = 4000,
  ) {
    this.remaining = budget;
    this.resume();
  }

  private resume() {
    if (this.finished) return;
    this.started = this.now();
    this.timer = timers.setTimeout(() => {
      this.timer = undefined;
      this.remaining = this.budget;
      void this.confirm(this.onTimeout);
    }, this.remaining);
    this.timer.unref?.();
  }

  get paused() {
    return !!this.dialog;
  }

  async confirm<T>(ask: () => Promise<T>): Promise<T> {
    if (this.dialog) await this.dialog;
    if (this.finished) throw new Error("Quit attempt ended");
    if (this.timer) {
      timers.clearTimeout(this.timer);
      this.remaining = Math.max(0, this.remaining - (this.now() - this.started));
      this.timer = undefined;
    }
    let done!: () => void;
    this.dialog = new Promise<void>((resolve) => {
      done = resolve;
    });
    try {
      return await ask();
    } finally {
      this.dialog = undefined;
      done();
      this.resume();
    }
  }

  // 迟到的回执也必须等用户选择，不能在弹窗仍打开时推进停机或退出。
  async wait<T>(operation: Promise<T>) {
    let result: T;
    try {
      result = await operation;
    } finally {
      if (this.dialog) await this.dialog;
    }
    if (this.finished) throw new Error("Quit attempt ended");
    return result;
  }

  close() {
    this.finished = true;
    timers.clearTimeout(this.timer);
  }
}
