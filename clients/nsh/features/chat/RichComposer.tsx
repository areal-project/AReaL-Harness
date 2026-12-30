import { cleanup, Clipboard, effect, signal } from "nsh";
import {
  baseKeymap, command, createRichEditor, history, keymap, redo, RichEditor, RichEditorPlugin,
  setTextSelection, undo, type RichEditorRef,
} from "nsh/base";
import { tr } from "../../shared/i18n";
import { layerStack } from "../../ui-kit/layerStack";
import { paste } from "./composer/catalog";
import { enterAction } from "./composer/controller";
import type { ComposerFiles } from "./composer/fileInput";
import { MAX_ATTACHMENT_BYTES } from "./composer/uiHelpers";
import { selectionMade, shownSelection } from "./shownSelection";

export type ComposerRef = {
  focus(): void;
  blur(): void;
  setSelection(start: number, end?: number): void;
};

export type RichComposerProps = {
  ref?: (ref: ComposerRef | undefined) => void;
  value: () => string;
  change: (value: string, cursor: number) => void;
  suggestions?: { open: () => boolean; press: (key: string) => boolean; cursor: () => number; submitOnEnter?: () => boolean };
  onSelection?: (range: { start: number; end: number }) => void;
  composing: (active: boolean) => void;
  submit: (busy?: "queue" | "steer") => void;
  busy?: "queue" | "steer";
  sendShortcut?: "enter" | "modifier" | "mod+enter";
  testID?: string;
  accessibilityLabel?: string;
  placeholder?: string;
  editable?: boolean;
  disabled?: boolean;
  onEscape?: () => void;
  onHistory?: (direction: "up" | "down") => void;
  onFiles?: (event: ComposerFiles) => void;
  onFoldPaste?: (text: string) => boolean;
  onFocusChange?: (focused: boolean) => void;
  writeClipboard?: (text: string) => Promise<unknown>;
};

export function shouldFoldRichPaste(text: string) {
  return paste(text).kind === "pasted-text";
}

// 组合结束和同一次确认键可能分两次到达。吞掉尾随 Enter，也不把它回交给默认换行命令。
export function imeGuard(now = () => performance.now()) {
  let marked = false;
  let ended = -Infinity;
  return {
    update(active: boolean) {
      if (marked && !active) ended = now();
      marked = active;
    },
    blocked(native: boolean, enter = false) {
      return native || marked || (enter && now() - ended < 30);
    },
  };
}

// 纯文本的每个换行在文档里对应前后两个段落边界。
function position(text: string, offset: number) {
  const prefix = text.slice(0, Math.max(0, offset));
  return prefix.length + prefix.split("\n").length;
}

export function RichComposer(props: RichComposerProps) {
  const ime = imeGuard();
  const editable = () => props.editable !== false && !props.disabled;
  const ownSelection = signal(0);
  const copyAround = new RichEditorPlugin("eta-copy-around").captureKeys(["Mod-c"], () => {
    const shown = shownSelection();
    if (!shown || shown.made <= ownSelection()) return false;
    const write = props.writeClipboard ?? ((text: string) => Clipboard.writeText(text));
    void write(shown.read()).catch(() => {});
  });
  effect(() => {
    const shown = shownSelection();
    copyAround.capturing = Boolean(shown && shown.made > ownSelection());
  });
  const fold = new RichEditorPlugin("areal-paste").handlePaste((_slice, clipboard) => {
    if (!editable() || ime.blocked(editor.composing)) return true;
    const text = clipboard.text ?? "";
    return shouldFoldRichPaste(text) && Boolean(props.onFoldPaste?.(text));
  });
  const keys = new RichEditorPlugin("submit-keys");
  let synced = props.value();
  const end = position(synced, synced.length);
  const editor = createRichEditor({
    content: synced,
    selection: { type: "text", anchor: end, head: end },
    format: "text",
    // 消息按纯文本发送，避免 Markdown 输入规则吞掉用户输入的列表符和代码围栏。
    plugins: [copyAround, fold, keys, keymap({
      "Shift-Enter": command("splitBlock"), "Mod-z": undo(), "Mod-Shift-z": redo(),
    }), baseKeymap(), history()],
  });
  const cursor = () => editor.textBetween(0, editor.selection.head, "\n").length;
  function publish() {
    if (ime.blocked(editor.composing)) return;
    const text = editor.getText();
    if (text === synced) return;
    synced = text;
    props.change(text, cursor());
  }
  keys.captureKeys(["Enter", "Mod-Enter", "Tab", "Escape", "ArrowUp", "ArrowDown"], key => {
    if (!editable() || ime.blocked(editor.composing, key.endsWith("Enter"))) return true;
    if (key === "Escape" && layerStack.top()) {
      layerStack.dismissTop("escape-key");
      return true;
    }
    if (props.suggestions?.open() && !(key.endsWith("Enter") && props.suggestions.submitOnEnter?.()))
      return props.suggestions.press(key === "Mod-Enter" ? "Enter" : key);
    if (key === "Escape") {
      if (!props.onEscape) return false;
      props.onEscape();
      return true;
    }
    if (key === "ArrowUp" || key === "ArrowDown") {
      if (!props.onHistory || editor.getText().includes("\n")) return false;
      props.onHistory(key === "ArrowUp" ? "up" : "down");
      return true;
    }
    if (key === "Tab") return false;
    const action = enterAction({ key: "Enter", metaKey: key === "Mod-Enter" },
      props.sendShortcut === "mod+enter" ? "modifier" : props.sendShortcut ?? "enter", props.busy);
    if (action === "newline") return editor.run(command("splitBlock"));
    publish();
    if (action !== "ignore") props.submit(action === "send" ? undefined : action);
    return true;
  });
  keys.capturing = true;
  // 切换会话时回焦请求可能和视图一起挂载。通过视图引用发送命令，此时编辑会话尚未关联原生视图。
  let view: RichEditorRef | undefined;
  const ref: ComposerRef = {
    focus: () => view?.focus(),
    blur: () => view?.blur(),
    setSelection(start, end = start) {
      const text = editor.getText();
      editor.run(setTextSelection(position(text, start), position(text, end)));
    },
  };
  props.ref?.(ref);
  effect(() => {
    const value = props.value();
    if (value === synced || ime.blocked(editor.composing)) return;
    synced = value;
    if (value !== editor.getText()) {
      editor.setContent(value, "text");
      ref.setSelection(props.suggestions?.cursor() ?? value.length);
    }
  });
  cleanup(() => {
    props.ref?.(undefined);
    editor.dispose();
    keys.dispose();
    fold.dispose();
    copyAround.dispose();
  });
  return (
    <RichEditor
      ref={node => { view = node; }}
      editor={editor}
      testID={props.testID ?? "composer.input"}
      role="textbox"
      accessibilityLabel={props.accessibilityLabel ?? tr("Message")}
      accessibilityState={{ disabled: !editable() }}
      editable={editable()}
      placeholder={props.placeholder ?? tr("Describe the task, @ to reference files, / for commands")}
      class="w-full min-h-[40px] max-h-[168px] py-1"
      pasteMaxSize={MAX_ATTACHMENT_BYTES}
      onPasteFiles={({ paste }) => {
        if (editable() && !ime.blocked(editor.composing)) props.onFiles?.(paste);
      }}
      onFocus={() => props.onFocusChange?.(true)}
      onBlur={() => props.onFocusChange?.(false)}
      onSelectionChange={() => {
        const sel = editor.selection;
        if (sel.anchor !== sel.head) ownSelection.set(selectionMade());
        if (!ime.blocked(editor.composing)) {
          const end = cursor();
          props.onSelection?.({ start: sel.anchor === sel.head ? end : -1, end });
        }
      }}
      onCompositionChange={({ composing }) => {
        ime.update(composing);
        props.composing(composing);
        if (!composing) publish();
      }}
      onChange={publish}
    />
  );
}
