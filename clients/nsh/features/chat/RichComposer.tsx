import { cleanup, effect, signal, Text, View } from "nsh";
import { tokensForDraft } from "./composerState";
import {
  setTextSelection,
  createRichEditor,
  RichEditor,
  RichEditorPlugin,
  starterKit,
  undo,
} from "nsh/base";
import { ActionButton } from "../../ui-kit/SurfacePrimitives";

// 仅供显式探针使用。物理输入法和系统 AX 签收前，日常输入保留 Input。
export function RichComposer(props: {
  value: () => string;
  change: (value: string) => void;
  composing: (active: boolean) => void;
  submit: () => void;
  pick: () => void;
  focus?: number;
}) {
  const popup = signal(""),
    index = signal(0);
  const keys = new RichEditorPlugin("candidates");
  const submit = new RichEditorPlugin("send");
  const editor = createRichEditor({
    content: props.value(),
    format: "text",
    plugins: [keys, submit, starterKit()],
  });
  let marked = false;
  const options = () => (popup() === "@" ? ["Choose file…"] : ["/help", "/review"]);
  function show(trigger: string) {
    popup.set(trigger);
    index.set(0);
    keys.capturing = !!trigger && !marked;
    submit.capturing = !trigger && !marked;
  }
  function accept() {
    if (!popup() || marked || editor.composing) return;
    const file = popup() === "@";
    const value = options()[index()];
    show("");
    if (file) props.pick();
    else editor.insertContent(value.slice(1) + " ", "text");
  }
  keys.captureKeys(["ArrowDown", "ArrowUp", "Enter", "Escape"], (key) => {
    if (marked || editor.composing || !popup()) return;
    if (key === "Escape") show("");
    else if (key === "Enter") accept();
    else
      index.set((index() + (key === "ArrowDown" ? 1 : -1) + options().length) % options().length);
  });
  submit.captureKeys(["Enter"], () => {
    if (!marked && !editor.composing && !popup()) {
      props.change(editor.getText());
      props.submit();
    }
  });
  show("");
  effect(() => {
    if (props.focus) editor.focus();
  });
  // 输入法提交时，组合态会先于原生文档变更。仅同步外部草稿变更，避免回写旧值。
  let synced = props.value();
  effect(() => {
    const value = props.value();
    if (marked || editor.composing || value === synced) return;
    synced = value;
    if (value !== editor.getText()) editor.setContent(value, "text");
  });
  cleanup(() => {
    editor.dispose();
    keys.dispose();
    submit.dispose();
  });
  return (
    <View>
      {() =>
        popup() ? (
          <Text>
            {options()
              .map((v, i) => (i === index() ? "› " + v : v))
              .join("   ")}
          </Text>
        ) : null
      }
      <RichEditor
        editor={editor}
        testID="composer.input"
        role="textbox"
        accessibilityLabel="Message"
        style={{ height: 80 }}
        onCompositionChange={(e) => {
          marked = e.composing;
          show("");
          props.composing(marked);
          if (!marked) props.change(editor.getText());
        }}
        onChange={() => {
          if (marked || editor.composing) return;
          const text = editor.getText();
          props.change(text);
          show(/(?:^|\s)[@/]$/.test(text) ? text.slice(-1) : "");
        }}
      />
      <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
        {() =>
          tokensForDraft(props.value()).map((token) => (
            <ActionButton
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
        <ActionButton label="Undo" onPress={() => editor.run(undo())} />
      </View>
    </View>
  );
}
