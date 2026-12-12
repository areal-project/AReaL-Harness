import { mount, signal, Text, View } from "nsh";
import { createRichEditor, RichEditor, RichEditorPlugin } from "nsh/base";

function Probe() {
  const captured = signal("waiting");
  const keys = new RichEditorPlugin("suggestions");
  keys.captureKeys(["Enter"], (key) => captured.set(`captured ${key}`));
  keys.capturing = true;
  const editor = createRichEditor({ plugins: [keys] });
  return (
    <View>
      <RichEditor editor={editor} testID="fixture.editor" style={{ height: 120 }} />
      <Text>{captured()}</Text>
    </View>
  );
}

mount(Probe);
