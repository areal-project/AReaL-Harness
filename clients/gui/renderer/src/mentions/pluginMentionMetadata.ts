import { $nodesOfType, type LexicalEditor, SKIP_DOM_SELECTION_TAG } from "lexical";
import { PROGRAMMATIC_UPDATE_TAG } from "../lib/editorUpdateTags.js";
import {
  $createPromptMentionNode,
  PromptMentionNode,
  type PromptMentionPayload,
} from "./nodes/PromptMentionNode.js";

export function registerPluginMentionMetadata(
  editor: LexicalEditor,
  mentions: readonly PromptMentionPayload[],
) {
  const stop = editor.registerNodeTransform(PromptMentionNode, (node) => {
    if (node.getMention().category !== "plugins") return;
    const mention = mentions.find((entry) => entry.value === node.getMention().value);
    if (
      mention &&
      (node.getMarkdown() !== mention.markdown ||
        (node.getMention().description ?? "") !== (mention.description ?? ""))
    )
      node.replace($createPromptMentionNode(mention));
  });
  // 没有引用时注册转换不会标脏节点。此时额外的更新会把跳过选区同步的标记留给下一次输入。
  if (!editor.getEditorState().read(() => $nodesOfType(PromptMentionNode).length)) return stop;
  // 注册转换会标脏所有引用节点（包括文件）。后台刷新元数据不能把选区带回编辑器。
  const root = editor.getRootElement();
  editor.update(() => {}, {
    tag:
      root && !root.contains(root.ownerDocument.activeElement)
        ? [PROGRAMMATIC_UPDATE_TAG, SKIP_DOM_SELECTION_TAG]
        : PROGRAMMATIC_UPDATE_TAG,
  });
  return stop;
}
