type Evidence = {
  before: number;
  after: number;
  expected: number;
  masked: boolean;
  matches?: boolean;
  unchanged?: boolean;
};

export function classifyTypeOutcome(state?: Evidence) {
  if (!state) return "unavailable";
  const { before, after, expected, masked, matches, unchanged } = state;
  if (!masked && matches) return "matched";
  if (masked ? before === after : unchanged) return "unchanged";
  if (masked && after === expected) return "length_verified";
  return after < expected ? "partial" : "mismatch";
}

// 仅在 CDP 隔离世界执行。敏感控件只访问长度，普通控件的内容也不跨出页面。
export async function edit(
  this: HTMLElement,
  op: string,
  text: string,
  focused: boolean,
): Promise<Evidence | undefined> {
  const field =
    this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement ? this : null;
  const editable = () =>
    this.isConnected &&
    !this.matches(":disabled,[readonly],[aria-disabled=true],[aria-readonly=true]") &&
    (field
      ? field instanceof HTMLTextAreaElement ||
        /^(text|search|url|email|tel|password)$/.test(field.type)
      : this.isContentEditable);
  const sensitive = () =>
    this.matches("input[type=password i]") ||
    getComputedStyle(this).getPropertyValue("-webkit-text-security") !== "none" ||
    /password|passcode|secret|token|otp|one.?time|verification|credit.?card|cc-|cvv|cvc|credential|authorization|api.?key/i.test(
      ["id", "name", "autocomplete", "placeholder", "aria-label", "aria-labelledby"]
        .map((key) => this.getAttribute(key))
        .join(" "),
    );
  if (!editable() || (focused && !this.matches(":focus"))) return;
  let masked = sensitive();
  this.focus();
  const active = () => editable() && this.matches(":focus");
  if (!active()) return;
  masked ||= sensitive();
  const length = () => {
    if (field) {
      // Chromium 的 input 没有 textLength，选区端点会被限制在实际长度。
      if (field.selectionEnd === null) return;
      field.setSelectionRange(0x7fffffff, 0x7fffffff);
      return field.selectionEnd;
    }
    const walker = document.createTreeWalker(this, NodeFilter.SHOW_TEXT);
    let count = 0;
    while (walker.nextNode()) count += (walker.currentNode as Text).length;
    return count;
  };
  const read = () => (field ? field.value : this.innerText);
  if (!field || field instanceof HTMLTextAreaElement) text = text.replace(/\r\n?/g, "\n");
  const append = op === "type";
  const prior = masked ? "" : read();
  const before = masked ? length() : prior.length;
  if (before === undefined) return;
  const expected = (append ? before : 0) + text.length;
  if (field) {
    if (!append) field.select();
    else if (field.selectionStart !== null) field.setSelectionRange(before, before);
    else window.getSelection()?.modify("move", "forward", "documentboundary");
  } else {
    const selection = window.getSelection()!;
    selection.selectAllChildren(this);
    if (append) selection.collapseToEnd();
  }
  if (!active()) return;
  document.execCommand("insertText", false, text);
  if (field) this.dispatchEvent(new Event("change", { bubbles: true }));
  await Promise.resolve();
  if (!active()) return;
  if (masked || sensitive()) {
    const after = length();
    if (after !== undefined) return { before, after, expected, masked: true };
    return;
  }
  const current = read();
  return {
    before,
    after: current.length,
    expected,
    masked: false,
    matches: current === (append ? prior + text : text),
    unchanged: current === prior,
  };
}
