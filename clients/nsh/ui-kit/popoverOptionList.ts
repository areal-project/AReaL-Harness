import { effect, keymap, linkedSignal, untracked, type ViewRef } from "nsh";
import { createDesktopFocusEnvironment, type FocusEnvironment } from "../shared/focusGuard";

export type PopoverOptionItem = {
  id: string;
  disabled?: boolean;
  onSelect: () => void;
};

export type PopoverNavDirection = "next" | "prev" | "first" | "last";

/** 在可用选项中执行循环步进（ArrowDown/ArrowUp/Home/End），跳过禁用项。 */
export function stepPopoverOption(
  items: readonly PopoverOptionItem[],
  currentId: string | null | undefined,
  direction: PopoverNavDirection,
): string | null {
  const enabled = items.filter((item) => !item.disabled);
  if (enabled.length === 0) return null;
  if (direction === "first") return enabled[0].id;
  if (direction === "last") return enabled[enabled.length - 1].id;
  const idx = currentId ? enabled.findIndex((item) => item.id === currentId) : -1;
  if (direction === "next") {
    return idx < 0 ? enabled[0].id : enabled[(idx + 1) % enabled.length].id;
  }
  return idx < 0
    ? enabled[enabled.length - 1].id
    : enabled[(idx - 1 + enabled.length) % enabled.length].id;
}

/** 仅在应用与主窗口处于激活态且引用支持 `focus()` 时执行安全自动聚焦。 */
export function focusIfWindowActive(
  node: Pick<ViewRef, "focus"> | null | undefined,
  env: FocusEnvironment = createDesktopFocusEnvironment("main"),
): boolean {
  if (!node || typeof node.focus !== "function") return false;
  if (!env.isAppActive() || env.keyWindowId() === null) return false;
  node.focus();
  return true;
}

export type PopoverOptionListOptions = {
  open: () => boolean;
  items: () => readonly PopoverOptionItem[];
  selectedId: () => string | null | undefined;
  isComposing?: () => boolean;
  fallbackFirstOnEnter?: () => boolean;
};

/**
 * 统一弹层选项列表交互助手：
 * - 单一高亮统一态：`hoveredId ?? keyboardId ?? selectedId`（鼠标移出清 `hoveredId`，不双高亮）；
 * - 键盘循环导航：`ArrowDown` / `ArrowUp` / `Home` / `End` + `Enter` 选中，严格避让 IME 与 `LayerStack` Escape；
 * - 支持按 ID 登记行引用并调用 `reveal({ vertical: "nearest", animated: false })`。
 */
export function usePopoverOptionList(options: PopoverOptionListOptions) {
  const hoveredId = linkedSignal<string | null>(() => {
    options.open();
    return null;
  });
  const keyboardId = linkedSignal<string | null>(() => {
    options.open();
    return null;
  });
  const itemRefs = new Map<string, Pick<ViewRef, "reveal">>();

  const revealItem = (id: string | null | undefined): boolean => {
    if (!id) return false;
    const node = itemRefs.get(id);
    if (!node || typeof node.reveal !== "function") return false;
    node.reveal({ vertical: "nearest", animated: false });
    return true;
  };

  const activeId = (): string | null => {
    const items = options.items();
    const hovered = hoveredId();
    if (hovered && items.some((item) => item.id === hovered && !item.disabled)) {
      return hovered;
    }
    const kb = keyboardId();
    if (kb && items.some((item) => item.id === kb && !item.disabled)) {
      return kb;
    }
    const selected = options.selectedId();
    if (selected && items.some((item) => item.id === selected)) {
      return selected;
    }
    return null;
  };

  const move = (direction: PopoverNavDirection): string | null => {
    const items = untracked(options.items);
    const next = stepPopoverOption(items, untracked(activeId), direction);
    if (!next) return null;
    hoveredId.set(null);
    keyboardId.set(next);
    revealItem(next);
    return next;
  };

  const selectActive = (): boolean => {
    const items = untracked(options.items);
    const current = untracked(activeId);
    const target =
      (current ? items.find((item) => item.id === current && !item.disabled) : undefined) ??
      (options.fallbackFirstOnEnter?.() ? items.find((item) => !item.disabled) : undefined);
    if (!target) return false;
    target.onSelect();
    return true;
  };

  const handleKeyDown = (e: { key: string; composing?: boolean; isComposing?: boolean }): boolean => {
    if (!untracked(options.open)) return false;
    if (options.isComposing?.() || e.composing || e.isComposing) return false;
    if (e.key === "ArrowDown") return Boolean(move("next"));
    if (e.key === "ArrowUp") return Boolean(move("prev"));
    if (e.key === "Home") return Boolean(move("first"));
    if (e.key === "End") return Boolean(move("last"));
    if (e.key === "Enter") return selectActive();
    return false;
  };

  effect(() => {
    if (!options.open() || options.isComposing?.()) return;
    return keymap.bind(
      {
        down: () => {
          move("next");
        },
        up: () => {
          move("prev");
        },
        home: () => {
          move("first");
        },
        end: () => {
          move("last");
        },
        enter: () => {
          selectActive();
        },
      },
      { when: "always" },
    );
  });

  return {
    activeId,
    isHighlighted: (id: string) => activeId() === id,
    onHover: (id: string) => {
      keyboardId.set(null);
      hoveredId.set(id);
    },
    onLeave: (id?: string) => {
      if (id === undefined || untracked(hoveredId) === id) {
        hoveredId.set(null);
      }
    },
    registerItemRef: (id: string, node: Pick<ViewRef, "reveal"> | null | undefined) => {
      if (node) itemRefs.set(id, node);
      else itemRefs.delete(id);
    },
    revealItem,
    move,
    selectActive,
    handleKeyDown,
  };
}
