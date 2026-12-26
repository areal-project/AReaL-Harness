import { Clipboard, type ClipboardWrite } from "nsh";

export type CopyResult =
  | { ok: true; label: "Copied" }
  | { ok: false; label: "Copy failed"; error: string };

export type CopyFeedbackState = {
  key: string;
  label: string;
  ok: boolean;
};

export type ClipboardWriter = (text: string) => Promise<ClipboardWrite>;

const DEFAULT_WRITER: ClipboardWriter = (text) => Clipboard.writeText(text);

/**
 * 写入系统剪贴板：仅当平台明确返回 `"written"` 时才返回 `"Copied"`；
 * 拒绝、未确认或异常时一律返回冷静失败态，严禁假报复制成功。
 */
export async function copyToClipboard(
  text: string,
  writer: ClipboardWriter = DEFAULT_WRITER,
): Promise<CopyResult> {
  try {
    const outcome = await writer(text);
    if (outcome === "written") {
      return { ok: true, label: "Copied" };
    }
    return {
      ok: false,
      label: "Copy failed",
      error: "Could not copy to clipboard. Message content is unchanged; try again.",
    };
  } catch {
    return {
      ok: false,
      label: "Copy failed",
      error: "Clipboard access failed. Message content is unchanged; try again.",
    };
  }
}

/**
 * 带单调请求序号的复制反馈控制器：
 * - 新复制开始时立即清除旧 `"Copied"` 与旧定时器；
 * - 乱序返回的旧请求（包括旧成功覆盖新失败）一律按序号丢弃；
 * - 定时器仅在序号仍匹配时复位状态。
 */
export class CopyFeedbackController {
  private seq = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly onUpdate: (state: CopyFeedbackState | null) => void,
    private readonly onError?: (message: string) => void,
    private readonly resetMs = 1800,
  ) {}

  dispose(): void {
    this.disposed = true;
    this.seq += 1;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  async copy(
    key: string,
    text: string,
    writer: ClipboardWriter = DEFAULT_WRITER,
  ): Promise<CopyResult | null> {
    const reqSeq = ++this.seq;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    // 发起新复制前立即清除旧反馈，防止过时的 Copied 误导用户。
    this.onUpdate(null);
    const result = await copyToClipboard(text, writer);
    if (this.disposed || reqSeq !== this.seq) return null;
    this.onUpdate({ key, label: result.label, ok: result.ok });
    if (!result.ok) this.onError?.(result.error);
    this.timer = setTimeout(() => {
      if (!this.disposed && reqSeq === this.seq) {
        this.onUpdate(null);
        this.timer = undefined;
      }
    }, this.resetMs);
    return result;
  }
}
