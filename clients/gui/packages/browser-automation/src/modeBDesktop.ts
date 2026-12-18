import type { CDPSession } from "playwright-core";
import type { BrowserDesktopInput } from "../../remote-client/generated/host-protocol.js";
import type { Viewport } from "./modeBPages.js";

// 只映射固定事件，不透传任意 CDP 方法、编辑命令或参数。
export async function sendInput(
  cdp: CDPSession,
  event: Exclude<BrowserDesktopInput, { kind: "resize" }>,
) {
  switch (event.kind) {
    case "mouse": {
      const { action, x, y, button, buttons, clickCount, modifiers } = event;
      await cdp.send("Input.dispatchMouseEvent", {
        type: action,
        x,
        y,
        button,
        buttons,
        clickCount,
        modifiers,
      });
      break;
    }
    case "wheel": {
      const { x, y, deltaX, deltaY, modifiers } = event;
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x,
        y,
        deltaX,
        deltaY,
        modifiers,
      });
      break;
    }
    case "insertText":
      await cdp.send("Input.insertText", { text: event.text });
      break;
    case "key": {
      const { action, key, code, modifiers, keyCode, repeat } = event;
      const command =
        action === "rawKeyDown" && modifiers & 6
          ? new Map([
              ["KeyA", "selectAll"],
              ["KeyC", "copy"],
              ["KeyX", "cut"],
              ["KeyZ", modifiers & 8 ? "redo" : "undo"],
            ]).get(code)
          : undefined;
      await cdp.send("Input.dispatchKeyEvent", {
        type: action,
        key,
        code,
        modifiers,
        windowsVirtualKeyCode: keyCode,
        autoRepeat: repeat,
        ...(action === "char" ? { text: key === "Enter" ? "\r" : key } : {}),
        ...(command ? { commands: [command] } : {}),
      });
      break;
    }
    default:
      throw Error("INVALID_PARAMS");
  }
}

// 每个页面只保留最新帧。停止拉取时释放侦听器和像素，迟到的截图不能覆盖新动作。
export class DesktopCast {
  private active?: { cdp: CDPSession; stop: () => void; key: string; pull: (id: string) => object };
  private pendingCapture = Promise.resolve();
  stop() {
    this.active?.stop();
    this.active = undefined;
    // Chromium 截图结束时会恢复旧视口。即使流已过期，切换尺寸前也须等在途截图完成。
    return this.pendingCapture;
  }
  async pull(cdp: CDPSession, viewport: Viewport, epoch: number, streamId: string) {
    const key = JSON.stringify([viewport, epoch]);
    if (this.active?.cdp === cdp && this.active.key === key) return this.active.pull(streamId);
    await this.stop();
    const { width, height, scale } = viewport;
    const maxWidth = Math.round(width * scale),
      maxHeight = Math.round(height * scale);
    let latest: { bytes: string; codec: "jpeg" | "png"; width: number; height: number } | undefined;
    let revision = 0,
      lastMotion: string | undefined;
    let settle: ReturnType<typeof setTimeout>, expiry: ReturnType<typeof setTimeout>;
    const sent = new Map<string, number>();
    const publish = (bytes: string, codec: "jpeg" | "png") => {
      if (bytes.length > 11184812) return;
      const data = Buffer.from(bytes.slice(0, 4096), "base64");
      let w = 0,
        h = 0;
      if (codec === "png") {
        w = data.readUInt32BE(16);
        h = data.readUInt32BE(20);
      } else {
        for (let i = 2; i + 9 < data.length && data[i] === 255;) {
          if ([192, 193, 194].includes(data[i + 1])) {
            w = data.readUInt16BE(i + 7);
            h = data.readUInt16BE(i + 5);
            break;
          }
          i += 2 + data.readUInt16BE(i + 2);
        }
      }
      if (!w || !h || w > 3840 || h > 2160 || Math.abs(w / width - h / height) > 0.02) return;
      latest = { bytes, codec, width: w, height: h };
      revision++;
    };
    // 首批帧可能连续切换预览和目标尺寸。启动阶段只合并一帧内的变化，持续运动仍等静止再截图。
    const settleMs = 140;
    let startupUntil = 0;
    const schedule = () => {
      clearTimeout(settle);
      const version = revision;
      settle = setTimeout(
        () => {
          this.pendingCapture = this.pendingCapture
            .then(async () => {
              if (version !== revision) return;
              const { data } = await cdp.send("Page.captureScreenshot", {
                format: "png",
                optimizeForSpeed: true,
                fromSurface: true,
                captureBeyondViewport: false,
              });
              if (version === revision) publish(data, "png");
            })
            .catch(() => {});
        },
        performance.now() < startupUntil ? 16 : settleMs,
      );
    };
    const frame = ({ data, sessionId }: { data: string; sessionId: number }) => {
      void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
      if (lastMotion === data) return;
      lastMotion = data;
      publish(data, "jpeg");
      schedule();
    };
    cdp.on("Page.screencastFrame", frame);
    this.active = {
      cdp,
      key,
      stop: () => {
        clearTimeout(expiry);
        clearTimeout(settle);
        cdp.off("Page.screencastFrame", frame);
        revision++;
        latest = undefined;
        void cdp.send("Page.stopScreencast").catch(() => {});
      },
      pull: (id) => {
        clearTimeout(expiry);
        expiry = setTimeout(() => this.stop(), 1500);
        if (!latest || sent.get(id) === revision) return { idle: true };
        if (sent.size >= 32) sent.clear();
        sent.set(id, revision);
        return { ...latest, viewport };
      },
    };
    try {
      await cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: 82,
        maxWidth,
        maxHeight,
        everyNthFrame: 1,
      });
      startupUntil = performance.now() + settleMs;
      schedule();
      return this.active.pull(streamId);
    } catch (e) {
      await this.stop();
      throw e;
    }
  }
}
