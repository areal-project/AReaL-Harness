import { tr } from "../../shared/i18n";
import { cleanup, Clipboard, colorScheme, effect, signal, View } from "nsh";
import {
  createRichEditor,
  RichEditor,
  RichEditorPlugin,
  setTextSelection,
  starterKit,
  undo,
} from "nsh/base";
import { SurfaceButton } from "../../ui-kit/SurfacePrimitives";
import { tokens } from "../../ui-kit/desktopTokens";
import { composerEditorStyle, PASTE_FOLD_LINE_THRESHOLD } from "./composerLook";
import { tokensForDraft } from "./composerState";
import { selectionMade, shownSelection } from "./shownSelection";

export type RichComposerProps = {
  value: () => string;
  change: (value: string, cursor?: number) => void;
  suggestions?: { open: () => boolean; press: (key: string) => boolean; cursor: () => number };
  onSelection?: (range: { start: number; end: number }) => void;
  composing: (active: boolean) => void;
  submit: () => void;
  pick: () => void;
  focus?: number;
  placeholder?: string;
  /** 当外部检测到超过 12 行粘贴时回调折叠为芯片，返回 true 表示已折叠消费。 */
  onFoldPaste?: (text: string) => boolean;
  /** 键盘焦点的聚焦/失焦通知（用于主卡片描边与全局快捷键协同）。 */
  onFocusChange?: (focused: boolean) => void;
  /** 仅在显式探针/演示模式下展示内联 token/Undo 调试条。 */
  showTokenBar?: boolean;
  /** 可注入剪贴板写入函数，供无头测试验证 `etaCopyAround` 跨 `NSView` ⌘C 行为。 */
  writeClipboard?: (text: string) => Promise<void>;
};

/** 判断粘贴文本是否达到自动折叠芯片阈值（>12 行）。 */
export function shouldFoldRichPaste(text: string): boolean {
  return text.split(/\r\n?|\n/).length > PASTE_FOLD_LINE_THRESHOLD;
}

/**
 * 原生 `<RichEditor>`（Rust ProseMirror）主聊天编辑器：
 * - 内置 `etaCopyAround` 跨 `NSView` `⌘C` 焦点守卫：当用户刚在上方 Timeline `<TextView>` 拖选文本时，
 *   按 `⌘C` 直接复制外部选区，不被编辑器吞掉或抢走焦点；
 * - 内置 `arealPaste` 粘贴钩子：`>12` 行粘贴可回调折叠为芯片；
 * - 支持 `@` / `/` 快捷触发、IME 组合态保护与 Stage 2 语义排版样式。
 */
export function RichComposer(props: RichComposerProps) {
  const ownSelection = signal(0);
  const writeClipboard =
    props.writeClipboard ?? ((text: string) => Clipboard.writeText(text));

  const keys = new RichEditorPlugin("candidates");
  const submit = new RichEditorPlugin("send");
  const pastePlugin = new RichEditorPlugin("areal-paste").handlePaste((_slice, clipboard) => {
    const text = clipboard.text ?? "";
    if (!text) return false;
    if (props.onFoldPaste && shouldFoldRichPaste(text)) {
      return props.onFoldPaste(text);
    }
    return false;
  });
  const copyAround = new RichEditorPlugin("eta-copy-around").captureKeys(["Mod-c"], () => {
    const shown = shownSelection();
    if (shown) void writeClipboard(shown.read()).catch(() => {});
  });

  // 与 eta/apps/client/src/components/eta-editor/editor.tsx 保持一致：
  // 仅当 Timeline 外部选区晚于编辑器自身选区产生时接管 Mod-c。
  effect(() => {
    const shown = shownSelection();
    copyAround.capturing = Boolean(shown && shown.made > ownSelection());
  });

  const editor = createRichEditor({
    content: props.value(),
    format: "text",
    // plugins 按序决定优先级：etaCopyAround -> arealPaste -> candidates/send -> starterKit。
    plugins: [copyAround, pastePlugin, keys, submit, starterKit()],
  });

  let marked = false;
  function cursor() {
    return editor.textBetween(0, editor.selection.head, "\n").length;
  }
  keys.captureKeys(["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"], key => {
    if (!marked && !editor.composing) props.suggestions?.press(key);
  });
  submit.captureKeys(["Enter"], () => {
    if (!marked && !editor.composing && !props.suggestions?.open()) {
      props.change(editor.getText(), cursor());
      props.submit();
    }
  });
  const syncKeys = () => {
    const open = Boolean(props.suggestions?.open());
    keys.capturing = !marked && open;
    submit.capturing = !marked && !open;
  };
  effect(syncKeys);

  effect(() => {
    if (props.focus) editor.focus();
  });

  // 输入法提交时，组合态会先于原生文档变更。仅同步外部草稿变更，避免回写旧值。
  let synced = props.value();
  effect(() => {
    const value = props.value();
    if (marked || editor.composing || value === synced) return;
    synced = value;
    if (value !== editor.getText()) {
      editor.setContent(value, "text");
      if (props.suggestions) {
        const prefix = value.slice(0, props.suggestions.cursor());
        editor.run(setTextSelection(prefix.length + prefix.split("\n").length));
      }
    }
  });

  cleanup(() => {
    editor.dispose();
    keys.dispose();
    submit.dispose();
    pastePlugin.dispose();
    copyAround.dispose();
  });

  return (
    <View style={{ width: "100%", gap: 4 }}>
      <RichEditor
        editor={editor}
        testID="composer.input"
        role="textbox"
        accessibilityLabel={tr("Message")}
        placeholder={props.placeholder ?? tr("Describe the task, @ to reference files, / for commands")}
        style={composerEditorStyle(colorScheme())}
        onFocus={() => props.onFocusChange?.(true)}
        onBlur={() => props.onFocusChange?.(false)}
        onSelectionChange={() => {
          const sel = editor.selection;
          if (sel && sel.anchor !== sel.head) {
            ownSelection.set(selectionMade());
          }
          if (sel && !marked && !editor.composing) {
            const end = cursor();
            props.onSelection?.({ start: sel.anchor === sel.head ? end : -1, end });
          }
        }}
        onCompositionChange={(e) => {
          marked = e.composing;
          syncKeys();
          props.composing(marked);
          if (!marked) props.change(editor.getText(), cursor());
        }}
        onChange={() => {
          if (marked || editor.composing) return;
          const text = editor.getText();
          synced = text;
          props.change(text, cursor());
        }}
      />
      {props.showTokenBar ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
          {() =>
            tokensForDraft(props.value()).map((token) => (
              <SurfaceButton
                label={token.label}
                onPress={() => {
                  if (marked || editor.composing) return;
                  const prefix = props.value().slice(0, token.start);
                  const start = 1 + prefix.length + prefix.split("\n").length - 1;
                  editor.run(setTextSelection(start, start + token.label.length));
                  editor.focus();
                }}
              />
            ))
          }
          <SurfaceButton label={tr("Undo")} onPress={() => editor.run(undo())} />
        </View>
      ) : null}
    </View>
  );
}
