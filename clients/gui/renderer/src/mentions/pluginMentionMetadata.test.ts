import { describe, expect, it } from "vite-plus/test";
import { $getRoot, $getSelection, $isRangeSelection, createEditor } from "lexical";
import { PromptMentionNode, $isPromptMentionNode } from "./nodes/PromptMentionNode.js";
import { $createPromptParagraph, $getPromptMarkdown } from "./promptSerialization.js";
import { buildPluginMentionMarkdown } from "./mentionMarkdown.js";
import { PROGRAMMATIC_UPDATE_TAG } from "../lib/editorUpdateTags.js";
import { registerPluginMentionMetadata } from "./pluginMentionMetadata.js";

const mention = (name: string) => ({
  id: "plugin:tool@market",
  category: "plugins" as const,
  label: name,
  value: "tool@market",
  markdown: buildPluginMentionMarkdown(name, "tool@market"),
  description: `${name} description`,
});

describe("plugin reference metadata", () => {
  it("keeps a catalog refresh out of the next input after a plain-text selection change", async () => {
    const editor = createEditor({ nodes: [PromptMentionNode] });
    editor.update(() => $getRoot().append($createPromptParagraph("before")), { discrete: true });
    // 关闭技能菜单会先恢复选区，同一轮刷新目录时草稿里还没有引用节点。
    editor.update(() => $getRoot().selectEnd());
    const stop = registerPluginMentionMetadata(editor, [mention("Current name")]);
    await Promise.resolve();
    const tags = new Set<string>();
    const listen = editor.registerUpdateListener((update) => {
      for (const tag of update.tags) tags.add(tag);
    });
    editor.update(() => $getRoot().getAllTextNodes()[0]!.setTextContent("before $fixture"), {
      discrete: true,
      tag: "user-input",
    });
    listen();
    stop();
    expect(tags.has("user-input")).toBe(true);
    expect(tags.has(PROGRAMMATIC_UPDATE_TAG)).toBe(false);
  });

  it.each([true, false])("normalizes pasted references with a catalog loaded first=%s", (first) => {
    const editor = createEditor({
      nodes: [PromptMentionNode],
      onError(error) {
        throw error;
      },
    });
    const current = mention("Current name");
    let stop = first ? registerPluginMentionMetadata(editor, [current]) : () => {};
    let caretKey: string;
    editor.update(
      () => {
        const paragraph = $createPromptParagraph(
          `before ${buildPluginMentionMarkdown("Old label", current.value)} after [file](./file.ts)`,
        );
        $getRoot().append(paragraph);
        const tail = paragraph.getLastChild()!;
        tail.selectEnd();
        caretKey = tail.getKey();
      },
      { discrete: true },
    );
    if (!first) stop = registerPluginMentionMetadata(editor, [current]);
    editor.update(() => {}, { discrete: true });
    const read = () =>
      editor.getEditorState().read(() => {
        const selection = $getSelection();
        return {
          markdown: $getPromptMarkdown(),
          mentions: $getRoot()
            .getAllTextNodes()
            .filter($isPromptMentionNode)
            .map((node) => node.getMention()),
          caret: $isRangeSelection(selection) ? selection.anchor.key : null,
        };
      });
    expect(read().markdown).toBe(`before ${current.markdown} after [file](./file.ts)`);
    expect(read().mentions[0]).toMatchObject(current);
    expect(read().caret).toBe(caretKey!);
    stop();
    const renamed = mention("Renamed tool");
    stop = registerPluginMentionMetadata(editor, [renamed]);
    editor.update(() => {}, { discrete: true });
    expect(read().markdown).toBe(`before ${renamed.markdown} after [file](./file.ts)`);
    expect(read().mentions[0]).toMatchObject(renamed);
    expect(read().caret).toBe(caretKey!);
    stop();
  });
});
