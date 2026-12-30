import { untracked } from "nsh";
import { Window, focusedWindow, windows } from "nsh/desktop";

export type FirstResponderKind = "composer" | "side" | "find" | "palette" | "transcript" | "other";

export type ShellActionId = "search" | "create" | "find" | "findNext" | "findPrev";

export type FocusToken = {
  windowId: string;
  windowGeneration: number;
  threadGeneration: number;
  threadKey: string | null;
};

export type FocusRequest = {
  id: number;
  token: FocusToken;
  targetResponder?: FirstResponderKind;
};

export type FocusDecision =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | "app_inactive"
        | "window_unfocused"
        | "ime_composing"
        | "window_generation_mismatch"
        | "thread_generation_mismatch"
        | "first_responder_blocked";
    };

export type FocusEnvironment = {
  /** 返回当前激活窗口 ID；无激活窗口时返回 `null`。 */
  keyWindowId(): string | null;
  /** 返回应用当前是否有激活窗口（桌面多窗读原生焦点，无头单面返回 `true`）。 */
  isAppActive(): boolean;
};

/**
 * 以非响应式（`untracked`）方式读取当前窗口焦点，
 * 避免守卫在 `effect` 中订阅 `focusedWindow()` 而在失焦/重焦或缩放时重复触发回焦。
 */
export function createDesktopFocusEnvironment(fallbackWindowId = "main"): FocusEnvironment {
  return {
    keyWindowId() {
      return untracked(() => {
        try {
          const focused = focusedWindow();
          if (focused) return focused.id;
          // 无头单面测试环境没有桌面窗口管理器，回落到默认窗口标识。
          if (windows().length === 0 && !Window.get(fallbackWindowId)) return fallbackWindowId;
          return null;
        } catch {
          return fallbackWindowId;
        }
      });
    },
    isAppActive() {
      return untracked(() => {
        try {
          if (focusedWindow()) return true;
          if (windows().length === 0 && !Window.get(fallbackWindowId)) return true;
          return false;
        } catch {
          return true;
        }
      });
    },
  };
}

/**
 * 多窗菜单、快捷键与异步回焦守卫：
 * - 路由快捷键与菜单命令时同时核验 key window、first responder、IME 组合态与预期窗口代次；
 * - 任意异步回焦前强制复核应用激活、非 IME 组合态、当前第一响应者及原窗口/线程代次一致。
 */
export class WindowFocusGuard {
  readonly windowId: string;
  private readonly env: FocusEnvironment;
  private windowGeneration = 1;
  private threadGeneration = 0;
  private threadKey: string | null = null;
  private composingOwners = new Set<FirstResponderKind>();
  private composingSlots = new Set<string>();
  private responder: FirstResponderKind = "other";

  constructor(windowId = "main", env: FocusEnvironment = createDesktopFocusEnvironment(windowId)) {
    this.windowId = windowId;
    this.env = env;
  }

  getWindowGeneration(): number {
    return this.windowGeneration;
  }

  getThreadGeneration(): number {
    return this.threadGeneration;
  }

  getThreadKey(): string | null {
    return this.threadKey;
  }

  isComposing(owner?: FirstResponderKind): boolean {
    if (owner !== undefined) return this.composingOwners.has(owner);
    return this.composingOwners.size > 0 || this.composingSlots.size > 0;
  }

  isSlotComposing(scopeId: string): boolean {
    return this.composingSlots.has(scopeId);
  }

  setSlotComposing(scopeId: string, active: boolean): void {
    if (active) this.composingSlots.add(scopeId);
    else this.composingSlots.delete(scopeId);
  }

  getFirstResponder(): FirstResponderKind {
    return this.responder;
  }

  isAppActive(): boolean {
    return this.env.isAppActive();
  }

  setComposing(active: boolean, owner: FirstResponderKind = "composer"): void {
    if (active) this.composingOwners.add(owner);
    else this.composingOwners.delete(owner);
  }

  clearComposingOwner(owner: FirstResponderKind): void {
    this.composingOwners.delete(owner);
  }

  setFirstResponder(kind: FirstResponderKind): void {
    this.responder = kind;
  }

  bumpWindowGeneration(): number {
    this.windowGeneration += 1;
    return this.windowGeneration;
  }

  setActiveThread(threadKey: string | null): number {
    if (this.threadKey !== threadKey) {
      this.threadKey = threadKey;
      this.threadGeneration += 1;
    }
    return this.threadGeneration;
  }

  invalidateThread(): number {
    this.threadKey = null;
    this.threadGeneration += 1;
    return this.threadGeneration;
  }

  captureToken(): FocusToken {
    return {
      windowId: this.windowId,
      windowGeneration: this.windowGeneration,
      threadGeneration: this.threadGeneration,
      threadKey: this.threadKey,
    };
  }

  /** 判断当前快捷键或菜单动作是否应路由到本窗口（强制核验调用方携带的预期窗口代次）。 */
  canDispatchAction(action: ShellActionId, expectedWindowGeneration: number): FocusDecision {
    if (!this.env.isAppActive()) {
      return { allowed: false, reason: "app_inactive" };
    }
    if (this.env.keyWindowId() !== this.windowId) {
      return { allowed: false, reason: "window_unfocused" };
    }
    if (expectedWindowGeneration !== this.windowGeneration) {
      return { allowed: false, reason: "window_generation_mismatch" };
    }
    if (this.isComposing()) {
      return { allowed: false, reason: "ime_composing" };
    }
    if (this.responder === "palette" && (action === "findNext" || action === "findPrev")) {
      return { allowed: false, reason: "first_responder_blocked" };
    }
    return { allowed: true };
  }

  /** 异步回焦前置守卫：校验应用激活、key window、非 IME、当前第一响应者以及窗口与线程代次均未变化。 */
  canRestoreFocus(
    token: FocusToken,
    targetResponder: FirstResponderKind | "terminal" = "composer",
  ): FocusDecision {
    if (!this.env.isAppActive()) {
      return { allowed: false, reason: "app_inactive" };
    }
    if (this.env.keyWindowId() !== token.windowId || token.windowId !== this.windowId) {
      return { allowed: false, reason: "window_unfocused" };
    }
    if (this.isComposing()) {
      return { allowed: false, reason: "ime_composing" };
    }
    if (targetResponder === "terminal" && this.responder !== "other") {
      return { allowed: false, reason: "first_responder_blocked" };
    }
    // Find、Palette 或 Side-chat 正持有焦点时，绝不允许异步回焦把焦点抢回主 composer。
    if (
      targetResponder === "composer" &&
      (this.responder === "find" || this.responder === "palette" || this.responder === "side")
    ) {
      return { allowed: false, reason: "first_responder_blocked" };
    }
    if (token.windowGeneration !== this.windowGeneration) {
      return { allowed: false, reason: "window_generation_mismatch" };
    }
    if (token.threadGeneration !== this.threadGeneration || token.threadKey !== this.threadKey) {
      return { allowed: false, reason: "thread_generation_mismatch" };
    }
    return { allowed: true };
  }

  /** 仅在全部前置守卫通过时执行回焦回调。 */
  restoreIfSafe(
    token: FocusToken,
    applyFocus: () => void,
    targetResponder: FirstResponderKind | "terminal" = "composer",
  ): FocusDecision {
    const decision = this.canRestoreFocus(token, targetResponder);
    if (decision.allowed) applyFocus();
    return decision;
  }
}
