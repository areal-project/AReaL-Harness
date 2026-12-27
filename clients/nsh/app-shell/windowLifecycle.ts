import { signal } from "nsh";

export type MainWindowHandle = {
  hide(): void;
  focus(): void;
};

export type MainWindowLifecycleOptions = {
  isMacOS: boolean;
  getWindow: (id: string) => MainWindowHandle | null | undefined;
  onReopen: (listener: () => void) => () => void;
  windowId?: string;
};

/**
 * macOS Hide-on-Close + `Application.on("reopen")` 0ms 瞬时唤醒控制器：
 * - 点击红灯关闭或 `⌘W` 时隐藏窗口（不销毁状态、不断开 Host WebSocket 连接）；
 * - 点击 Dock 图标触发 `reopen` 时直接 `focus()` 已有隐藏窗口，实现 0ms 瞬时恢复；
 * - 仅在窗口句柄已释放时回退重新打开。
 */
export function createMainWindowLifecycle(options: MainWindowLifecycleOptions) {
  const id = options.windowId ?? "main";
  const open = signal(true);
  const hidden = signal(false);
  let windowRef: MainWindowHandle | null = null;
  let reopenCount = 0;
  let hideCount = 0;

  const setWindowRef = (node: MainWindowHandle | null | undefined) => {
    windowRef = node ?? null;
  };

  const handleClosePress = () => {
    if (!options.isMacOS) {
      open.set(false);
      return;
    }
    const target = windowRef ?? options.getWindow(id);
    if (target) {
      hideCount += 1;
      hidden.set(true);
      target.hide();
    } else {
      open.set(false);
    }
  };

  const handleReopen = () => {
    reopenCount += 1;
    const target = windowRef ?? options.getWindow(id);
    if (target) {
      hidden.set(false);
      target.focus();
      return;
    }
    hidden.set(false);
    open.set(true);
  };

  // 0.11.1 在 Windows / Linux 的 secondInstance 之前也发送 reopen，只恢复一次。
  const unbindReopen = options.onReopen(handleReopen);

  return {
    open,
    hidden,
    closeOnPress: !options.isMacOS,
    setWindowRef,
    handleClosePress,
    handleReopen,
    stats: () => ({ hideCount, reopenCount, isHidden: hidden(), isOpen: open() }),
    dispose: unbindReopen,
  };
}
