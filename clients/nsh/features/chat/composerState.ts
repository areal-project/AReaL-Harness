export type ComposerKeyEvent = {
  key: string;
  shiftKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  /** 原生或输入法层上报的组合态标志，为 true 时禁止把 Enter 误判为发送。 */
  isComposing?: boolean;
};

export type ComposerKeyOutcome =
  | "noop"
  | "cancelComposition"
  | "insertNewline"
  | "submit"
  | "dismiss";

export type Token = { kind: "file" | "slash"; label: string; start: number; end: number };

export function tokensForDraft(draft: string): Token[] {
  const found: Token[] = [];
  const token = /(?:^|\s)([@/])([^\s]+)/g;
  let match: RegExpExecArray | null;
  while ((match = token.exec(draft))) {
    const label = match[1] + match[2];
    found.push({
      kind: match[1] === "@" ? "file" : "slash",
      label,
      start: token.lastIndex - label.length,
      end: token.lastIndex,
    });
  }
  return found;
}

export type ComposerStateSnapshot = {
  tokens: Token[];
  draft: string;
  isComposing: boolean;
  compositionBuffer: string;
  lineCount: number;
};

/**
 * 多行输入与 IME 组合态状态机：
 * 严格隔离中文/日文/韩文输入法组合态下的 Enter/Esc 优先级，避免未选词误发或误关面板。
 */
export class ComposerController {
  private draft: string;
  private composing = false;
  private compositionBuffer = "";

  constructor(initialDraft = "") {
    this.draft = initialDraft;
  }

  snapshot(): ComposerStateSnapshot {
    const combined = this.composing ? `${this.draft}${this.compositionBuffer}` : this.draft;
    return {
      draft: this.draft,
      tokens: tokensForDraft(this.draft),
      isComposing: this.composing,
      compositionBuffer: this.compositionBuffer,
      lineCount: Math.max(1, combined.split("\n").length),
    };
  }

  setDraft(next: string): ComposerStateSnapshot {
    this.draft = next;
    return this.snapshot();
  }

  compositionStart(): ComposerStateSnapshot {
    this.composing = true;
    this.compositionBuffer = "";
    return this.snapshot();
  }

  compositionUpdate(text: string): ComposerStateSnapshot {
    this.composing = true;
    this.compositionBuffer = text;
    return this.snapshot();
  }

  compositionEnd(committedText: string): ComposerStateSnapshot {
    this.composing = false;
    this.compositionBuffer = "";
    this.draft = `${this.draft}${committedText}`;
    return this.snapshot();
  }

  handleKeyDown(event: ComposerKeyEvent): {
    outcome: ComposerKeyOutcome;
    snapshot: ComposerStateSnapshot;
  } {
    const activeComposition = this.composing || event.isComposing === true;
    if (activeComposition) {
      if (event.key === "Escape") {
        this.composing = false;
        this.compositionBuffer = "";
        return { outcome: "cancelComposition", snapshot: this.snapshot() };
      }
      return { outcome: "noop", snapshot: this.snapshot() };
    }

    if (event.key === "Enter") {
      if (event.shiftKey) {
        this.draft = `${this.draft}\n`;
        return { outcome: "insertNewline", snapshot: this.snapshot() };
      }
      if (this.draft.trim().length === 0) {
        return { outcome: "noop", snapshot: this.snapshot() };
      }
      return { outcome: "submit", snapshot: this.snapshot() };
    }

    if (event.key === "Escape") {
      return { outcome: "dismiss", snapshot: this.snapshot() };
    }

    return { outcome: "noop", snapshot: this.snapshot() };
  }
}
