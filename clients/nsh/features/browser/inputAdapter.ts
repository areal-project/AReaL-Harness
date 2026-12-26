import type {
  ContextMenuEvent,
  KeyEvent,
  Modifiers,
  MouseButton,
  MouseEvent,
  PasteEvent,
  PressEvent,
  WheelEvent,
} from "nsh";
import type { BrowserDesktopInput } from "../../../gui/packages/client/generated/host-protocol";
import { point, type Picture, type Size } from "./viewport";

type ProtocolButton = "none" | "left" | "middle" | "right";

type HeldKey = {
  key: string;
  code: string;
  keyCode: number;
};

const NAMED_KEY_CODES: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Pause: 19,
  CapsLock: 20,
  Escape: 27,
  " ": 32,
  Space: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  Meta: 91,
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
};

const CODE_KEY_CODES: Record<string, number> = {
  Space: 32,
  Minus: 189,
  Equal: 187,
  BracketLeft: 219,
  BracketRight: 221,
  Backslash: 220,
  Semicolon: 186,
  Quote: 222,
  Backquote: 192,
  Comma: 188,
  Period: 190,
  Slash: 191,
};

export function encodeModifiers(modifiers?: Partial<Modifiers> | null): number {
  if (!modifiers) return 0;
  return (
    Number(Boolean(modifiers.alt)) +
    2 * Number(Boolean(modifiers.control)) +
    4 * Number(Boolean(modifiers.platform)) +
    8 * Number(Boolean(modifiers.shift))
  );
}

export function resolveKeyCode(key: string, code: string): number {
  if (Object.hasOwn(NAMED_KEY_CODES, key)) return NAMED_KEY_CODES[key];
  if (Object.hasOwn(CODE_KEY_CODES, code)) return CODE_KEY_CODES[code];
  if (/^Key([A-Z])$/.test(code)) return code.charCodeAt(3);
  if (/^Digit([0-9])$/.test(code)) return code.charCodeAt(5);
  if (key.length === 1) {
    const upper = key.toUpperCase().charCodeAt(0);
    if ((upper >= 65 && upper <= 90) || (upper >= 48 && upper <= 57)) return upper;
  }
  return 0;
}

function mapMouseButton(button: MouseButton | null | undefined): ProtocolButton {
  if (button === "right") return "right";
  if (button === "middle") return "middle";
  if (button === "left") return "left";
  return "none";
}

function buttonMask(button: ProtocolButton): number {
  if (button === "left") return 1;
  if (button === "right") return 2;
  if (button === "middle") return 4;
  return 0;
}

function clampWheelDelta(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-10000, Math.min(10000, value));
}

function isAppShortcut(e: KeyEvent): boolean {
  const mod = e.modifiers;
  if (mod.alt || !(mod.control || mod.platform)) return false;
  const lower = e.key.toLowerCase();
  if (mod.control && !mod.platform && !mod.shift && e.code === "Backquote") return true;
  if (mod.control && mod.shift && lower === "g") return true;
  return (mod.shift ? ["p", "[", "]"] : ["p", "t", "k", "b", ",", "[", "]", "o", "n"]).includes(
    lower,
  );
}

export type BrowserInputAdapterOptions = {
  isEnabled: () => boolean;
  getBoxSize: () => Size;
  getPicture: () => Picture | undefined;
  submit: (event: BrowserDesktopInput, onSettled?: (acked: boolean) => void) => boolean | void;
  onClearQueue: () => void;
  onClearNonReleaseQueue?: () => void;
  focusInput?: () => void;
};

/**
 * 基于固定 NSH `f82061a` View + 隐藏 `<Input>` 事件面的交互浏览器输入适配器：
 * 1. 中文 IME 严格单次提交（兼容 `onChange` 先于空 `compositionend` 与纯 `compositionend` 两条路径）；
 * 2. 拖出视口离开或按键丢失时自动补发 `mouseReleased`，杜绝拖拽卡死；
 * 3. 按控制代际追踪已派发按下与未 ACK 释放：重复失焦只清非释放输入且绝不取消已在队列中的释放事件，换代绝不跨页释放；
 * 4. 所有指针与滚轮坐标均扣除 letterbox 后映射至帧头 CSS viewport，绝不发送原始屏幕像素。
 */
export class BrowserInputAdapter {
  private composing = false;
  private committedDuringComposition = false;
  private controlGeneration = 0;
  private activeButton: ProtocolButton | null = null;
  private dispatchedButton: ProtocolButton | null = null;
  private pendingButtonRelease = false;
  private activeModifiers = 0;
  private lastCssPoint?: { x: number; y: number };
  private readonly heldKeys = new Map<string, HeldKey>();
  private readonly dispatchedKeys = new Map<string, HeldKey>();
  private readonly pendingKeyReleases = new Set<string>();
  private lastPressUpAt = 0;

  constructor(private readonly options: BrowserInputAdapterOptions) {}

  get isComposing(): boolean {
    return this.composing;
  }

  get pressedButton(): ProtocolButton | null {
    return this.activeButton;
  }

  get heldKeyCount(): number {
    return this.heldKeys.size;
  }

  get unsettledHeldCount(): number {
    return this.dispatchedKeys.size + (this.dispatchedButton ? 1 : 0);
  }

  private mapPoint(x: number, y: number): { x: number; y: number } | undefined {
    const pic = this.options.getPicture();
    if (!pic || pic.captureId) return undefined;
    return point(this.options.getBoxSize(), pic, x, y, pic.viewport);
  }

  private emit(event: BrowserDesktopInput, onSettled?: (acked: boolean) => void): boolean {
    if (!this.options.isEnabled()) {
      onSettled?.(false);
      return false;
    }
    const res = this.options.submit(event, onSettled);
    return res !== false;
  }

  private emitButtonRelease(
    released: ProtocolButton,
    at: { x: number; y: number },
    clickCount: number,
    modifiers: number,
  ): boolean {
    const gen = this.controlGeneration;
    this.activeButton = null;
    if (this.dispatchedButton === released && this.pendingButtonRelease) {
      return false;
    }
    if (this.dispatchedButton === released) {
      this.pendingButtonRelease = true;
    }
    const submitted = this.emit(
      {
        kind: "mouse",
        action: "mouseReleased",
        x: at.x,
        y: at.y,
        button: released,
        buttons: 0,
        clickCount,
        modifiers,
      },
      (acked) => {
        if (this.controlGeneration !== gen) return;
        if (acked) {
          if (this.dispatchedButton === released) {
            this.dispatchedButton = null;
          }
          this.pendingButtonRelease = false;
        } else {
          this.pendingButtonRelease = false;
        }
      },
    );
    if (!submitted && this.controlGeneration === gen) {
      this.pendingButtonRelease = false;
    }
    return submitted;
  }

  private emitKeyRelease(id: string, held: HeldKey, modifiers: number): boolean {
    const gen = this.controlGeneration;
    if (this.dispatchedKeys.has(id) && this.pendingKeyReleases.has(id)) {
      return false;
    }
    if (this.dispatchedKeys.has(id)) {
      this.pendingKeyReleases.add(id);
    }
    const submitted = this.emit(
      {
        kind: "key",
        action: "keyUp",
        key: held.key,
        code: held.code,
        keyCode: held.keyCode,
        modifiers,
        repeat: false,
      },
      (acked) => {
        if (this.controlGeneration !== gen) return;
        if (this.dispatchedKeys.get(id) !== held) return;
        this.pendingKeyReleases.delete(id);
        if (acked) {
          this.heldKeys.delete(id);
          this.dispatchedKeys.delete(id);
        }
      },
    );
    if (!submitted && this.controlGeneration === gen) {
      this.pendingKeyReleases.delete(id);
    }
    return submitted;
  }

  handlePressDown(e: PressEvent): boolean {
    if (!this.options.isEnabled()) return false;
    const at = this.mapPoint(e.position.x, e.position.y);
    if (!at) return false;
    this.options.focusInput?.();
    const modifiers = encodeModifiers(e.modifiers);
    this.activeButton = "left";
    this.dispatchedButton = "left";
    this.pendingButtonRelease = false;
    this.activeModifiers = modifiers;
    this.lastCssPoint = at;
    const gen = this.controlGeneration;
    const submitted = this.emit(
      {
        kind: "mouse",
        action: "mousePressed",
        x: at.x,
        y: at.y,
        button: "left",
        buttons: 1,
        clickCount: Math.max(1, Math.min(3, e.clickCount || 1)),
        modifiers,
      },
      (acked) => {
        if (this.controlGeneration !== gen) return;
        if (!acked && !this.pendingButtonRelease && this.activeButton === null) {
          this.dispatchedButton = null;
        }
      },
    );
    if (!submitted && this.controlGeneration === gen) {
      this.activeButton = null;
      this.dispatchedButton = null;
    }
    return submitted;
  }

  handleMouseMove(e: MouseEvent): boolean {
    if (!this.options.isEnabled()) return false;
    const at = this.mapPoint(e.position.x, e.position.y);
    const modifiers = encodeModifiers(e.modifiers);
    this.activeModifiers = modifiers;
    const reported = mapMouseButton(e.pressedButton);
    // 若先前在视口外释放了鼠标，回到视口后的首条无按键移动立即补发释放，防止状态卡死。
    if (this.activeButton && reported === "none") {
      const releaseAt = at ?? this.lastCssPoint;
      const released = this.activeButton;
      if (releaseAt) {
        this.emitButtonRelease(released, releaseAt, 1, modifiers);
      } else {
        this.activeButton = null;
      }
    }
    if (!at) return false;
    this.lastCssPoint = at;
    const button = reported !== "none" ? reported : (this.activeButton ?? "none");
    this.emit({
      kind: "mouse",
      action: "mouseMoved",
      x: at.x,
      y: at.y,
      button,
      buttons: buttonMask(button),
      clickCount: 0,
      modifiers,
    });
    return true;
  }

  handlePressUp(e: PressEvent): boolean {
    if (!this.options.isEnabled()) return false;
    const at = this.mapPoint(e.position.x, e.position.y) ?? this.lastCssPoint;
    const released = this.activeButton ?? this.dispatchedButton ?? "left";
    this.lastPressUpAt = Date.now();
    if (!at) {
      this.activeButton = null;
      return false;
    }
    this.lastCssPoint = at;
    return this.emitButtonRelease(
      released,
      at,
      Math.max(1, Math.min(3, e.clickCount || 1)),
      encodeModifiers(e.modifiers),
    );
  }

  handleMouseUp(e: MouseEvent): boolean {
    if (!this.options.isEnabled()) return false;
    const released = mapMouseButton(e.button);
    if (released === "none") return false;
    // 主键释放会同时触发 onPressUp 与 onMouseUp，去重避免向 Host 连发两次 mouseReleased。
    if (released === "left" && this.activeButton === null && Date.now() - this.lastPressUpAt < 50) {
      return false;
    }
    const at = this.mapPoint(e.position.x, e.position.y) ?? this.lastCssPoint;
    if (!at) {
      if (this.activeButton === released) this.activeButton = null;
      return false;
    }
    this.lastCssPoint = at;
    return this.emitButtonRelease(released, at, 1, encodeModifiers(e.modifiers));
  }

  /** 指针移出视口时立即释放尚未松开的拖拽按键，补偿 f82061a 视口外无 MouseUp 保证。 */
  handleMouseLeave(e: MouseEvent): boolean {
    const released = this.activeButton ?? (this.pendingButtonRelease ? null : this.dispatchedButton);
    if (!released) return false;
    const at = this.mapPoint(e.position.x, e.position.y) ?? this.lastCssPoint;
    if (!at || !this.options.isEnabled()) {
      this.activeButton = null;
      return false;
    }
    return this.emitButtonRelease(released, at, 1, encodeModifiers(e.modifiers));
  }

  handleContextMenu(e: ContextMenuEvent): boolean {
    if (!this.options.isEnabled()) return false;
    const at = this.mapPoint(e.position.x, e.position.y) ?? this.lastCssPoint;
    if (!at) return false;
    this.options.focusInput?.();
    this.lastCssPoint = at;
    const modifiers = encodeModifiers(e.modifiers);
    this.emit({
      kind: "mouse",
      action: "mousePressed",
      x: at.x,
      y: at.y,
      button: "right",
      buttons: 2,
      clickCount: 1,
      modifiers,
    });
    this.emit({
      kind: "mouse",
      action: "mouseReleased",
      x: at.x,
      y: at.y,
      button: "right",
      buttons: 0,
      clickCount: 1,
      modifiers,
    });
    return true;
  }

  handleWheel(e: WheelEvent): boolean {
    if (!this.options.isEnabled()) return false;
    const at = this.mapPoint(e.position.x, e.position.y);
    if (!at) return false;
    this.lastCssPoint = at;
    const factor = e.deltaMode === "lines" ? 16 : 1;
    this.emit({
      kind: "wheel",
      x: at.x,
      y: at.y,
      deltaX: clampWheelDelta(e.delta.x * factor),
      deltaY: clampWheelDelta(e.delta.y * factor),
      modifiers: encodeModifiers(e.modifiers),
    });
    return true;
  }

  handleCompositionChange(e: { composing: boolean; text: string }): void {
    if (e.composing) {
      this.composing = true;
      this.committedDuringComposition = false;
      return;
    }
    const text = e.text;
    const alreadyCommitted = this.committedDuringComposition;
    this.composing = false;
    this.committedDuringComposition = false;
    if (!alreadyCommitted && text && this.options.isEnabled()) {
      this.emit({ kind: "insertText", text });
    }
  }

  handleInputChange(e: { value: string }): void {
    if (!e.value || !this.options.isEnabled()) return;
    if (this.composing) {
      // f82061a 在 compositionend 之前先经 onChange 送出已提交中文文本；仅此一次发 insertText。
      this.committedDuringComposition = true;
      this.emit({ kind: "insertText", text: e.value });
      return;
    }
    this.emit({ kind: "insertText", text: e.value });
  }

  handlePaste(e: PasteEvent): void {
    if (!e.text || !this.options.isEnabled()) return;
    this.emit({ kind: "insertText", text: e.text });
  }

  /** 捕获隐藏 `<Input>` 消费掉的编辑键（Backspace），Enter 由 onSubmit 统一发出避免重复。 */
  handleInputKeyPress(e: { key: string }): void {
    if (this.composing || !this.options.isEnabled()) return;
    if (e.key === "Backspace") {
      const base = {
        kind: "key" as const,
        key: "Backspace",
        code: "Backspace",
        keyCode: 8,
        modifiers: 0,
        repeat: false,
      };
      this.emit({ ...base, action: "rawKeyDown" });
      this.emit({ ...base, action: "keyUp" });
    }
  }

  handleInputSubmit(): void {
    if (this.composing || !this.options.isEnabled()) return;
    const base = {
      kind: "key" as const,
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      modifiers: 0,
      repeat: false,
    };
    this.emit({ ...base, action: "rawKeyDown" });
    this.emit({ ...base, action: "char" });
    this.emit({ ...base, action: "keyUp" });
  }

  handleKeyDown(e: KeyEvent): boolean {
    if (!this.options.isEnabled()) return false;
    if (this.composing || e.isComposing || e.key === "Process" || e.key === "Dead") return false;
    if (isAppShortcut(e)) return false;
    if ((e.modifiers.platform || e.modifiers.control) && e.code === "KeyV") return false;
    const keyCode = resolveKeyCode(e.key, e.code);
    const modifiers = encodeModifiers(e.modifiers);
    const id = e.code || e.key;
    const held: HeldKey = { key: e.key, code: e.code, keyCode };
    if (id) {
      this.heldKeys.set(id, held);
      this.dispatchedKeys.set(id, held);
      this.pendingKeyReleases.delete(id);
    }
    const base = {
      kind: "key" as const,
      key: e.key,
      code: e.code,
      keyCode,
      modifiers,
      repeat: e.repeat,
    };
    const gen = this.controlGeneration;
    const submitted = this.emit({ ...base, action: "rawKeyDown" }, (acked) => {
      if (this.controlGeneration !== gen) return;
      if (!acked && id && !this.pendingKeyReleases.has(id) && !this.heldKeys.has(id)) {
        this.dispatchedKeys.delete(id);
      }
    });
    if (!submitted && id && this.controlGeneration === gen) {
      this.heldKeys.delete(id);
      this.dispatchedKeys.delete(id);
      return false;
    }
    if (
      !e.modifiers.platform &&
      !e.modifiers.control &&
      (Array.from(e.key).length === 1 || e.key === "Enter")
    ) {
      this.emit({ ...base, action: "char" });
    }
    return true;
  }

  handleKeyUp(e: KeyEvent): boolean {
    const id = e.code || e.key;
    const tracked = id ? (this.heldKeys.get(id) ?? this.dispatchedKeys.get(id)) : undefined;
    if (!this.options.isEnabled()) return false;
    if (this.composing || e.isComposing || e.key === "Process" || e.key === "Dead") return false;
    const held: HeldKey = tracked ?? {
      key: e.key,
      code: e.code,
      keyCode: resolveKeyCode(e.key, e.code),
    };
    return this.emitKeyRelease(id || `${held.code}:${held.key}`, held, encodeModifiers(e.modifiers));
  }

  /**
   * 失焦 / 切窗 / 切权 / 断连清理：
   * - `emitReleases === true`（窗口/视口/输入框失焦）：仅丢弃非释放输入，绝不抹除已排队释放；
   *   对仍未排释放的按下键/按键幂等补发释放，连续多次失焦零丢失、零重复。
   * - `emitReleases === false`（换代、切权、切页、断连）：硬清队列并递增代际，绝不跨页释放。
   */
  reset(emitReleases: boolean): void {
    this.composing = false;
    this.committedDuringComposition = false;
    if (!emitReleases) {
      this.controlGeneration += 1;
      this.options.onClearQueue();
      this.heldKeys.clear();
      this.dispatchedKeys.clear();
      this.pendingKeyReleases.clear();
      this.activeButton = null;
      this.dispatchedButton = null;
      this.pendingButtonRelease = false;
      this.activeModifiers = 0;
      return;
    }

    if (this.options.onClearNonReleaseQueue) {
      this.options.onClearNonReleaseQueue();
    } else {
      this.options.onClearQueue();
    }
    this.activeModifiers = 0;
    if (!this.options.isEnabled()) {
      this.activeButton = null;
      return;
    }

    const buttonToRelease = this.activeButton ?? this.dispatchedButton;
    this.activeButton = null;
    if (buttonToRelease && !this.pendingButtonRelease && this.lastCssPoint) {
      this.emitButtonRelease(buttonToRelease, this.lastCssPoint, 1, 0);
    }

    const keysToRelease = new Map<string, HeldKey>();
    for (const [id, held] of this.heldKeys) keysToRelease.set(id, held);
    for (const [id, held] of this.dispatchedKeys) {
      if (!keysToRelease.has(id)) keysToRelease.set(id, held);
    }
    for (const [id, held] of keysToRelease) {
      if (!this.pendingKeyReleases.has(id)) {
        this.emitKeyRelease(id, held, 0);
      }
    }
  }
}
