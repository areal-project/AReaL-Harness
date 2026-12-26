import { cleanup, Clipboard, effect, keymap, signal } from "nsh";

/** 已展示文本（Timeline / 卡片等 `<TextView>`）的当前选区，用于跨 `NSView` ⌘C 协同。 */
export interface ShownSelection {
  owner: object;
  /** 单调递增序号，用于与编辑器自身选区比较先后顺序。 */
  made: number;
  read: () => string;
}

const current = signal<ShownSelection | undefined>(undefined);
let madeCounter = 0;

/** 生成严格递增的选区序号。 */
export function selectionMade(): number {
  return ++madeCounter;
}

/** 读取当前最新的外部展示文本选区。 */
export function shownSelection(): ShownSelection | undefined {
  return current();
}

/** 由 `<TextView onSelectionChange>` 调用：非空文本记录选区，空文本清除自身选区。 */
export function selectShown(owner: object, text: string, read: () => string): void {
  if (text) {
    current.set({ owner, made: selectionMade(), read });
  } else {
    forgetShown(owner);
  }
}

/** 仅清除属于 `owner` 的展示文本选区。 */
export function forgetShown(owner: object): void {
  if (current()?.owner === owner) {
    current.set(undefined);
  }
}

/**
 * 当焦点不在输入编辑器、但用户刚在对话 `<TextView>` 中拖选文本时，确保 `⌘C` 复制该选区；
 * 当焦点仍在 `<RichEditor>` 时，由 `RichComposer` 内的 `etaCopyAround` 插件拦截并复制，避免抢占焦点。
 */
export function takeShownCopies(
  owner: object,
  writeClipboard: (text: string) => Promise<unknown> = (text) => Clipboard.writeText(text),
): void {
  effect(() => {
    const shown = current();
    if (shown?.owner !== owner) return;
    return keymap.bind(
      "mod+c",
      () => {
        void writeClipboard(shown.read()).catch(() => {});
      },
      { passThrough: true },
    );
  });
  cleanup(() => forgetShown(owner));
}

/** 仅供测试清理全局跨视图选区状态。 */
export function resetShownSelectionForTest(): void {
  current.set(undefined);
}
