import timers from "node:timers";

// 每次退出只有一个自动等待预算。选择等待后续期，继续原请求，不重发任何操作。
export class QuitDeadline {
  private timer?: NodeJS.Timeout;
  private remaining: number;
  private started = 0;
  private dialog?: Promise<void>;
  private rendererPrompt = false;
  private finished = false;
  private readonly onTimeout: () => Promise<void>;
  private readonly now: () => number;
  private readonly budget: number;

  constructor(onTimeout: () => Promise<void>, now = () => performance.now(), budget = 4000) {
    this.onTimeout = onTimeout;
    this.now = now;
    this.budget = budget;
    this.remaining = budget;
    this.resume();
  }

  private resume() {
    if (this.finished || this.dialog || this.rendererPrompt || this.timer) return;
    this.started = this.now();
    this.timer = timers.setTimeout(() => {
      this.timer = undefined;
      this.remaining = this.budget;
      void this.confirm(this.onTimeout).catch(() => {
        if (!this.finished) console.warn("Quit deadline confirmation unavailable");
      });
    }, this.remaining);
    this.timer.unref?.();
  }

  private pause() {
    if (!this.timer) return;
    timers.clearTimeout(this.timer);
    this.remaining = Math.max(0, this.remaining - (this.now() - this.started));
    this.timer = undefined;
  }

  // 页面弹窗只暂停时钟，不占用原生弹窗队列。页面冻结时仍能弹出原生确认。
  setRendererPrompt(open: boolean) {
    this.rendererPrompt = open;
    if (open) this.pause();
    else this.resume();
  }

  renew() {
    this.pause();
    this.remaining = this.budget;
    this.resume();
  }

  get paused() {
    return !!this.dialog;
  }

  async confirm<T>(ask: () => Promise<T>): Promise<T> {
    while (this.dialog) await this.dialog;
    if (this.finished) throw new Error("Quit attempt ended");
    this.pause();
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
      while (this.dialog) await this.dialog;
    }
    if (this.finished) throw new Error("Quit attempt ended");
    return result;
  }

  close() {
    this.finished = true;
    timers.clearTimeout(this.timer);
  }
}
