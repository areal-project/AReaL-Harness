import type { IpcMainEvent, WebContents, WebFrameMain } from "electron";

type Attempt = {
  id: number;
  owner: WebContents;
  frame: WebFrameMain;
  promise: Promise<boolean>;
  cancelTimeout(): void;
  finish(allowed: boolean): void;
};

// 只等待原窗口主 frame 的生命周期确认，不在 Main 执行业务清理。
export class WindowCloseGate {
  private sequence = 0;
  private pending?: Attempt;

  constructor(
    private readonly send: (owner: WebContents, id: number) => void,
    private readonly timeout = 30000,
    private readonly trustedOrigin = "areal-ui://app/",
  ) {}

  request(owner: WebContents, quitDeadline = false): Promise<boolean> {
    // ⌘Q 接管已发出的普通关窗请求，沿用同一个回执。原 30 秒超时不能打断用户选择。
    if (this.pending) {
      if (this.pending.owner !== owner) return Promise.resolve(false);
      if (quitDeadline) this.pending.cancelTimeout();
      return this.pending.promise;
    }
    if (owner.isDestroyed() || !owner.mainFrame.url.startsWith(this.trustedOrigin))
      return Promise.resolve(false);
    const frame = owner.mainFrame;
    let resolve!: (allowed: boolean) => void;
    const promise = new Promise<boolean>((done) => {
      resolve = done;
    });
    const cancel = () => attempt.finish(false);
    const navigate = (_event: unknown, _url: string, _inPlace: boolean, main: boolean) => {
      if (main) cancel();
    };
    const attempt: Attempt = {
      id: ++this.sequence,
      owner,
      frame,
      promise,
      cancelTimeout: () => clearTimeout(timer),
      finish: (allowed) => {
        if (this.pending !== attempt) return;
        this.pending = undefined;
        clearTimeout(timer);
        owner.removeListener("destroyed", cancel);
        owner.removeListener("render-process-gone", cancel);
        owner.removeListener("did-start-navigation", navigate);
        resolve(allowed);
      },
    };
    this.pending = attempt;
    const timer = quitDeadline ? undefined : setTimeout(cancel, this.timeout);
    owner.once("destroyed", cancel);
    owner.once("render-process-gone", cancel);
    owner.on("did-start-navigation", navigate);
    try {
      this.send(owner, attempt.id);
    } catch {
      cancel();
    }
    return promise;
  }

  decide(event: Pick<IpcMainEvent, "sender" | "senderFrame">, value: unknown): void {
    const attempt = this.pending;
    if (
      !attempt ||
      !value ||
      typeof value !== "object" ||
      !("id" in value) ||
      value.id !== attempt.id ||
      !("allowed" in value) ||
      typeof value.allowed !== "boolean" ||
      event.sender !== attempt.owner ||
      event.senderFrame !== attempt.frame ||
      event.senderFrame !== event.sender.mainFrame ||
      !event.senderFrame.url.startsWith(this.trustedOrigin)
    )
      return;
    attempt.finish(value.allowed);
  }
}
