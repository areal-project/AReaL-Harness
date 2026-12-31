import { cleanup, effect, signal, untracked } from "nsh";

export type LayerKind = "popover" | "menu" | "dialog" | "sheet" | "palette";

export type LayerDismissReason =
  | "escape-key"
  | "outside-press"
  | "programmatic"
  | "unmount";

export type LayerEntry = {
  readonly id: string;
  readonly kind: LayerKind;
  readonly dismissible: () => boolean;
  readonly onDismiss: (reason: LayerDismissReason) => void;
  readonly restoreFocus?: () => void;
};

export type LayerStackController = {
  push(entry: LayerEntry): () => void;
  remove(id: string, options?: { restoreFocus?: boolean }): boolean;
  top(): LayerEntry | undefined;
  isTop(id: string): boolean;
  size(): number;
  ids(): string[];
  dismissTop(reason: LayerDismissReason): boolean;
  dismissOutside(targetId?: string): boolean;
  clear(): void;
};

/**
 * 创建单一无头浮层栈：统一管理 Popover / Menu / Dialog / Sheet / Command Palette 的
 * LIFO `ESC` 退场、非可关闭顶层阻断、外部点击退场与焦点归还。
 */
export function createHeadlessLayerStack(): LayerStackController {
  const entries: LayerEntry[] = [];
  const revision = signal(0);
  let bumpPending = false;
  const bump = () => {
    if (bumpPending) return;
    bumpPending = true;
    queueMicrotask(() => {
      bumpPending = false;
      revision.set(untracked(revision) + 1);
    });
  };

  const remove = (id: string, options?: { restoreFocus?: boolean }): boolean => {
    const idx = entries.findIndex((item) => item.id === id);
    if (idx === -1) return false;
    const [removed] = entries.splice(idx, 1);
    bump();
    if (options?.restoreFocus !== false) {
      try {
        removed.restoreFocus?.();
      } catch {
        // 触发控件可能已卸载，忽略焦点归还异常。
      }
    }
    return true;
  };

  const dismissEntry = (entry: LayerEntry, reason: LayerDismissReason): boolean => {
    if (!entry.dismissible()) {
      // 不可关闭的顶层（如忙碌确认窗）明确阻断下层退场，绝不穿透关闭底下的浮层。
      return false;
    }
    remove(entry.id, { restoreFocus: false });
    entry.onDismiss(reason);
    try {
      entry.restoreFocus?.();
    } catch {
      // 触发控件可能已卸载，忽略焦点归还异常。
    }
    return true;
  };

  return {
    push(entry) {
      const existing = entries.findIndex((item) => item.id === entry.id);
      if (existing !== -1) {
        entries.splice(existing, 1);
      }
      entries.push(entry);
      bump();
      return () => {
        remove(entry.id, { restoreFocus: false });
      };
    },
    remove,
    top() {
      revision();
      return entries.length > 0 ? entries[entries.length - 1] : undefined;
    },
    isTop(id) {
      revision();
      return entries.length > 0 && entries[entries.length - 1].id === id;
    },
    size() {
      revision();
      return entries.length;
    },
    ids() {
      revision();
      return entries.map((item) => item.id);
    },
    dismissTop(reason) {
      const topEntry = entries[entries.length - 1];
      if (!topEntry) return false;
      return dismissEntry(topEntry, reason);
    },
    dismissOutside(targetId) {
      const topEntry = entries[entries.length - 1];
      if (!topEntry) return false;
      if (targetId && topEntry.id !== targetId) {
        return false;
      }
      return dismissEntry(topEntry, "outside-press");
    },
    clear() {
      if (entries.length === 0) return;
      entries.length = 0;
      bump();
    },
  };
}

/** 全局单一无头浮层栈实例，供全应用 Popover / Menu / Dialog / Sheet / Palette 复用。 */
export const layerStack = createHeadlessLayerStack();

let nextLayerSeq = 0;

/**
 * 声明式浮层绑定：当 `open()` 变为 true 时自动压栈，关闭或组件卸载时自动退栈并归还触发器焦点。
 */
export function useLayerEntry(options: {
  id?: string;
  kind: LayerKind;
  open: () => boolean;
  dismissible?: () => boolean;
  onDismiss: (reason: LayerDismissReason) => void;
  restoreFocus?: () => void;
  stack?: LayerStackController;
}) {
  const stack = options.stack ?? layerStack;
  const id = options.id ?? `${options.kind}-${++nextLayerSeq}`;
  const dismissible = options.dismissible ?? (() => true);
  let attached = false;

  const entry: LayerEntry = {
    id,
    kind: options.kind,
    dismissible,
    onDismiss: options.onDismiss,
    restoreFocus: options.restoreFocus,
  };

  const attach = () => {
    if (attached) return;
    attached = true;
    stack.push(entry);
  };

  const detach = (restore: boolean) => {
    if (!attached) return;
    attached = false;
    stack.remove(id, { restoreFocus: restore });
  };

  if (untracked(options.open)) attach();
  effect(() => {
    if (options.open()) attach();
    else detach(true);
  });
  cleanup(() => detach(false));

  return {
    id,
    isTop: () => stack.isTop(id),
    dismiss: (reason: LayerDismissReason = "programmatic") => {
      if (!attached) return false;
      attached = false;
      const removed = stack.remove(id, { restoreFocus: false });
      if (removed) {
        options.onDismiss(reason);
        try {
          options.restoreFocus?.();
        } catch {
          // 触发控件可能已卸载，忽略焦点归还异常。
        }
      }
      return removed;
    },
  };
}
