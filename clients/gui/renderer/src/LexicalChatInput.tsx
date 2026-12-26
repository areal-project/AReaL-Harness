import { isImeEvent } from "./shortcuts/bindings.js";
import { useImeEnterGuard } from "./prompt-editor/useImeEnterGuard.js";
import { useComposerFocus } from "./prompt-editor/useComposerFocus.js";
import type { ComposerWorkspaceFiles } from "./lib/workspaceFileComposer.js";
import {
  HISTORY_NAVIGATION_UPDATE_TAG,
  PROGRAMMATIC_UPDATE_TAG,
  SILENT_SYNC_UPDATE_TAG,
} from "./lib/editorUpdateTags.js";
import {
  shouldSubmitLexicalEnter,
  shouldSubmitLexicalModifiedEnter,
  shouldResetLexicalEditorAfterSubmit,
  shouldNormalizeLeadingChineseSlashAliasInput,
  STANDARD_SLASH_TRIGGER,
  type LexicalSubmitResult,
} from "./lib/lexicalInputPolicy.js";
/* eslint-disable max-lines -- Lexical 输入插件与编辑器壳在同一模块内协作，存量体积由 GUI 健康门禁约束。 */
/**
 * LexicalChatInput — 基于 Lexical 的聊天输入框
 *
 * 基于 Lexical 的聊天输入框，支持 slash command 和 mention tag。
 * - Enter 发送，Shift+Enter 换行
 * - 支持 IME 输入
 * - 自动高度（默认显示 3 行，超出后滚动）
 * - disabled 状态
 * - 通过 SlashCommandPlugin / MentionPlugin 支持 `/` / `@` 的触发面板
 *
 * 独立输入展示壳，不承载会话编排逻辑，仅做三处适配：
 * 1. useChatViewActiveTaskProvider 来自 @/v4/activeTaskProvider.js（配置面读取）；
 * 2. ChatComposerPasteEvent 收口为本文件导出的结构类型；
 * 3. mention 面板用 enableMentionPanel 控制；slash command 始终读取 CLI workspace catalog。
 */
import {
  INLINE_PROMPT_MENTION_PATTERN,
  $getPromptMarkdown,
  $appendPromptTextLines,
  $createPromptParagraph,
  createPromptMarkdownReader,
} from "@/mentions/promptSerialization.js";
import { PromptMentionTooltipPlugin } from "@/mentions/PromptMentionTooltipPlugin.js";
import { PromptClipboardPlugin } from "@/mentions/PromptClipboardPlugin.js";
import {
  resolveComposerKeyAction,
  shouldBareEnterFallThroughToNewline,
} from "@/shortcuts/composerShortcuts.js";
import { useEffectiveShortcutBindings } from "@/shortcuts/useShortcutBindings.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { ErrorBoundary } from "./resilience/ErrorBoundary.js";
import { recordRendererError } from "./resilience/rendererErrorBuffer.js";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $createParagraphNode,
  $createTextNode,
  $getSelection,
  $getNodeByKey,
  $setSelection,
  $getRoot,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_BACKSPACE_COMMAND,
  COMMAND_PRIORITY_HIGH,
  KEY_ENTER_COMMAND,
  KEY_TAB_COMMAND,
  SKIP_DOM_SELECTION_TAG,
  type EditorState,
  type LexicalEditor,
} from "lexical";
import { SlashCommandPlugin } from "./SlashCommandPlugin.js";
import type { ComposerCatalogData } from "./prompt-editor/ComposerCatalog.js";
import type { AppSlashCommand } from "./slashCommandHelpers.js";

import {
  $createPromptMentionNode,
  $isPromptMentionNode,
  PromptMentionNode,
} from "./mentions/nodes/PromptMentionNode.js";
import { registerPluginMentionMetadata } from "./mentions/pluginMentionMetadata.js";
import { logger } from "./logger.js";

import { navigatePromptHistory } from "./lib/promptHistory.js";
import type { MentionItemData } from "@/mentions/mentionTypes.js";
import type { ComposerMentionPrefill } from "@/mentions/composerTypes.js";

/** 旧 useChatComposer 已删；粘贴事件收口为最小结构类型（ClipboardEvent 结构兼容）。 */
export interface ChatComposerPasteEvent {
  clipboardData: DataTransfer | null;
  preventDefault: () => void;
  stopPropagation?: () => void;
}

export interface LexicalChatInputHandle {
  blur: () => void;
  clear: () => void;
  focus: () => void;
  isFocused: () => boolean;
  getEditorState: () => EditorState;
  getMarkdown: () => string;
  getText: () => string;
  appendText: (text: string) => void;
  appendFileMention: (
    label: string,
    value: string,
    markdown: string,
    data?: MentionItemData,
    trailingText?: string,
  ) => void;
  prependMentionIfMissing: (mention: ComposerMentionPrefill) => boolean;
  setMention: (mention: ComposerMentionPrefill, trailingText?: string) => void;
  insertMention: (mention: ComposerMentionPrefill, selectionState?: EditorState) => void;
  setText: (text: string, preserveFocus?: boolean) => void;
  /** 静默同步常驻编辑器内容到新所有者草稿，不触发跨会话 onChange。 */
  syncText: (text: string) => void;
  setTextWithPluginMentions: (text: string) => void;
  setEditorStateJson: (editorStateJson: string) => void;
  setSkillMention: (skillName: string, markdown?: string, trailingText?: string) => void;
  setSlashCommandMention: (commandName: string, markdown?: string, trailingText?: string) => void;
}

/** 提取编辑器内容；mention 节点会在这里输出 markdown */
const markdownStates = new WeakMap<EditorState, string>();
function getEditorMarkdown(editorState: EditorState): string {
  const cached = markdownStates.get(editorState);
  if (cached !== undefined) return cached;
  let text = "";
  editorState.read(() => {
    text = $getPromptMarkdown();
  });
  markdownStates.set(editorState, text);
  return text;
}

function replacePlainTextRoot(text: string) {
  const root = $getRoot();
  const paragraph = $createParagraphNode();
  $appendPromptTextLines(paragraph, text);
  root.clear();
  root.append(paragraph);
  paragraph.selectEnd();
}

function replaceEditorText(editor: LexicalEditor, text: string) {
  editor.update(() => replacePlainTextRoot(text), { tag: PROGRAMMATIC_UPDATE_TAG });
}

function replaceEditorTextWithMentions(
  editor: LexicalEditor,
  text: string,
  preserveFocus = false,
  silent = false,
) {
  editor.update(
    () => {
      const paragraph = $createPromptParagraph(text);
      $getRoot().clear().append(paragraph);
      paragraph.selectEnd();
    },
    {
      ...(silent ? { discrete: true as const } : {}),
      tag: silent
        ? [PROGRAMMATIC_UPDATE_TAG, SKIP_DOM_SELECTION_TAG, SILENT_SYNC_UPDATE_TAG]
        : preserveFocus
          ? [PROGRAMMATIC_UPDATE_TAG, SKIP_DOM_SELECTION_TAG]
          : PROGRAMMATIC_UPDATE_TAG,
    },
  );
}

function replaceEditorWithMention(
  editor: LexicalEditor,
  mention: ComposerMentionPrefill,
  trailingText = " ",
) {
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      const paragraph = $createParagraphNode();
      // 预填后保留空格供用户直接继续输入；选区正确性由 TextNode 文本/DOM 契约保证。
      const trailing = $createTextNode(trailingText || " ");
      paragraph.append($createPromptMentionNode(mention), trailing);
      root.append(paragraph);
      trailing.selectEnd();
    },
    { tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

/**
 * 在草稿开头插入结构化 mention，同时保留已有 Lexical 节点和段落。
 *
 * 不能通过 getMarkdown → setMention 重建：setMention 是替换型预填，会把旧 mention
 * 序列化后作为普通 TextNode 放回编辑器，导致已有 Plugin / 文件 / Skill chip 降级。
 */
function prependEditorMentionIfMissing(
  editor: LexicalEditor,
  mention: ComposerMentionPrefill,
): boolean {
  let inserted = false;
  editor.update(
    () => {
      const root = $getRoot();
      const alreadyPresent = root
        .getAllTextNodes()
        .some(
          (node) =>
            $isPromptMentionNode(node) &&
            node.getMention().category === mention.category &&
            node.getMention().value === mention.value,
        );
      if (alreadyPresent) return;

      const mentionNode = $createPromptMentionNode(mention);
      const separator = $createTextNode(" ");
      const firstBlock = root.getFirstChild();
      if ($isParagraphNode(firstBlock)) {
        const firstInline = firstBlock.getFirstChild();
        if (firstInline) {
          firstInline.insertBefore(mentionNode);
          mentionNode.insertAfter(separator);
        } else {
          firstBlock.append(mentionNode, separator);
        }
      } else {
        const paragraph = $createParagraphNode().append(mentionNode, separator);
        if (firstBlock) firstBlock.insertBefore(paragraph);
        else root.append(paragraph);
      }
      separator.selectEnd();
      inserted = true;
    },
    { discrete: true, tag: PROGRAMMATIC_UPDATE_TAG },
  );
  return inserted;
}

function replaceEditorStateJson(editor: LexicalEditor, editorStateJson: string) {
  const editorState = editor.parseEditorState(editorStateJson);
  editor.setEditorState(editorState, { tag: PROGRAMMATIC_UPDATE_TAG });
}

function resetEditor(editor: LexicalEditor) {
  replaceEditorText(editor, "");
}

function replaceEditorWithSkillMention(
  editor: LexicalEditor,
  skillName: string,
  markdown = `$${skillName}`,
  trailingText = " ",
) {
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      const paragraph = $createParagraphNode();
      paragraph.append(
        $createPromptMentionNode({
          id: `prefill-skill:${skillName}`,
          category: "skills",
          // 预填入口之前虽然会插入 skill node，但节点里保存的 markdown 仍固定成 `$slug`，
          // 导致像 New Skill 这种入口即使理论上有完整转译内容，进入输入框后也会被悄悄降级。
          // 这里显式透传原始 markdown，并直接显示 frontmatter name，避免 UI 再加工 skill 标题。
          label: skillName,
          value: skillName,
          markdown,
        }),
        $createTextNode(trailingText),
      );
      root.append(paragraph);
      root.getLastChild()?.selectEnd();
    },
    { tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

function replaceEditorWithSlashCommandMention(
  editor: LexicalEditor,
  commandName: string,
  markdown = `/${commandName}`,
  trailingText = " ",
) {
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      const paragraph = $createParagraphNode();
      paragraph.append(
        $createPromptMentionNode({
          id: `prefill-slash:${commandName}`,
          category: "commands",
          label: commandName,
          value: commandName,
          markdown,
        }),
        $createTextNode(trailingText),
      );
      root.append(paragraph);
      root.getLastChild()?.selectEnd();
    },
    { tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

function appendEditorFileMention(
  editor: LexicalEditor,
  label: string,
  value: string,
  markdown: string,
  data?: MentionItemData,
  trailingText = " ",
) {
  editor.update(
    () => {
      const root = $getRoot();
      const lastChild = root.getLastChild();
      const paragraph = $isParagraphNode(lastChild) ? lastChild : $createParagraphNode();
      if (!$isParagraphNode(lastChild)) {
        root.append(paragraph);
      }

      const currentText = paragraph.getTextContent();
      if (currentText.length > 0 && !/\s$/.test(currentText)) {
        paragraph.append($createTextNode(" "));
      }

      paragraph.append(
        $createPromptMentionNode({
          id: `dropped-file:${value}`,
          category: "files",
          label,
          value,
          markdown,
          data,
        }),
        $createTextNode(trailingText),
      );
      paragraph.selectEnd();
    },
    { tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

function appendEditorPlainText(editor: LexicalEditor, text: string) {
  editor.update(
    () => {
      const root = $getRoot();
      const lastChild = root.getLastChild();
      const paragraph = $isParagraphNode(lastChild) ? lastChild : $createParagraphNode();
      if (!$isParagraphNode(lastChild)) {
        root.append(paragraph);
      }

      const currentText = paragraph.getTextContent();
      if (currentText.length > 0 && !/\s$/.test(currentText)) {
        paragraph.append($createTextNode(" "));
      }

      paragraph.append(...$createPromptParagraph(text).getChildren());
      paragraph.selectEnd();
    },
    { tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

function getPromptMentionIdAfterDomSelection(rootElement: HTMLElement): string | null {
  const selection = window.getSelection();
  if (!selection?.isCollapsed || !selection.anchorNode) {
    return null;
  }

  const anchorNode = selection.anchorNode;
  if (!rootElement.contains(anchorNode)) {
    return null;
  }

  if (anchorNode.nodeType === Node.ELEMENT_NODE) {
    const child = anchorNode.childNodes.item(selection.anchorOffset);
    return getPromptMentionIdFromBoundaryNode(child);
  }

  if (anchorNode.nodeType !== Node.TEXT_NODE) {
    return null;
  }

  if (selection.anchorOffset !== (anchorNode.textContent ?? "").length) {
    return null;
  }

  return getPromptMentionIdFromBoundaryNode(anchorNode.nextSibling);
}

function getPromptMentionIdFromBoundaryNode(node: Node | null): string | null {
  if (!(node instanceof HTMLElement) || !node.matches("[data-mention-id]")) {
    return null;
  }
  return node.dataset.mentionId ?? null;
}

function selectAfterPromptMentionById(mentionId: string): boolean {
  const mentionNode = $getRoot()
    .getAllTextNodes()
    .find(
      (node): node is PromptMentionNode =>
        $isPromptMentionNode(node) && node.getMention().id === mentionId,
    );
  if (!mentionNode) {
    return false;
  }

  const nextSibling = mentionNode.getNextSibling();
  if ($isTextNode(nextSibling)) {
    const text = nextSibling.getTextContent();
    const offset = /^\s/.test(text) ? Math.min(1, text.length) : 0;
    nextSibling.select(offset, offset);
    return true;
  }

  mentionNode.selectNext(0, 0);
  return true;
}

/**
 * 键盘行为插件：Enter 发送，Shift+Enter 换行
 *
 * 用 COMMAND_PRIORITY_HIGH 截获 Enter 按键，
 * 阻止 Lexical 默认的段落插入行为。
 */
function KeyboardPlugin({
  onSubmit,
  onBlockedSubmit,
  onModifiedSubmit,
  disabled,
  submitDisabled,
  allowSubmitWhenEmpty,
  enterSubmits,
}: {
  onSubmit: (text: string) => LexicalSubmitResult;
  onBlockedSubmit?: "prevent" | (() => void);
  onModifiedSubmit?: (text: string) => LexicalSubmitResult;
  disabled?: boolean;
  submitDisabled?: boolean;
  allowSubmitWhenEmpty?: boolean;
  enterSubmits: boolean;
}) {
  const [editor] = useLexicalComposerContext();
  // 作用域改绑层：读生效表的 composer 命令切片；ref 透传避免按键监听重挂。
  const effectiveShortcutBindings = useEffectiveShortcutBindings();
  const composerEffectiveRef = useRef({
    composerSend: effectiveShortcutBindings.composerSend ?? [],
    composerInsertNewline: effectiveShortcutBindings.composerInsertNewline ?? [],
  });
  composerEffectiveRef.current = {
    composerSend: effectiveShortcutBindings.composerSend ?? [],
    composerInsertNewline: effectiveShortcutBindings.composerInsertNewline ?? [],
  };

  useEffect(() => {
    let composing = false;
    let compositionEndedRecently = false;
    let clearEndedRaf = 0;
    const onCompositionStart = () => {
      composing = true;
      compositionEndedRecently = false;
      if (clearEndedRaf) {
        cancelAnimationFrame(clearEndedRaf);
        clearEndedRaf = 0;
      }
    };
    const onCompositionEnd = () => {
      composing = false;
      // macOS 中文输入法在 compositionend 同 tick / 同帧派发的 Enter 必须拦截，防止候选确认误发。
      compositionEndedRecently = true;
      if (clearEndedRaf) cancelAnimationFrame(clearEndedRaf);
      clearEndedRaf = requestAnimationFrame(() => {
        compositionEndedRecently = false;
        clearEndedRaf = 0;
      });
    };
    const unregisterCompositionRoot = editor.registerRootListener((root, prev) => {
      prev?.removeEventListener("compositionstart", onCompositionStart, true);
      prev?.removeEventListener("compositionend", onCompositionEnd, true);
      root?.addEventListener("compositionstart", onCompositionStart, true);
      root?.addEventListener("compositionend", onCompositionEnd, true);
    });
    const unregisterEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event: KeyboardEvent | null) => {
        if (!event) return false;

        if (disabled) {
          event.preventDefault();
          return true;
        }

        // 留给输入法确认候选，不让后续 Lexical 命令插入换行或误触发发送。
        if (isImeEvent(event) || composing || compositionEndedRecently || editor.isComposing()) {
          return true;
        }

        const text = getEditorMarkdown(editor.getEditorState());

        // 作用域改绑层：用户键位表优先于内置默认。
        // 命中换行 → 放行 Lexical 插段落；命中发送 → 走与主链等价的门禁分支；
        // 未命中 → 落到下方主链（含反转投递 / 修饰组合换行 / 视口门禁）。
        const composerEffective = composerEffectiveRef.current;
        const scopedAction = resolveComposerKeyAction(event, composerEffective);
        if (scopedAction === "newline") {
          return false;
        }
        const explainBlockedSubmit = () => {
          if (!onBlockedSubmit || (onBlockedSubmit !== "prevent" && !text.trim())) return false;
          event.preventDefault();
          if (onBlockedSubmit !== "prevent") onBlockedSubmit();
          return true;
        };
        if (scopedAction === "send") {
          const modifiedScopedEnter = event.shiftKey || event.ctrlKey || event.metaKey;
          // 反转投递开启时带修饰组合让位主链（Ctrl+Enter = 反向 delivery，交付语义比键位更具体）
          if (!(modifiedScopedEnter && onModifiedSubmit)) {
            // 与主链裸 Enter 等价的门禁：无修饰组合受 submitDisabled / 手机视口 enterSubmits；
            // 带修饰组合不受视口门禁（与主链 onModifiedSubmit 路径一致）。
            if (!modifiedScopedEnter && !enterSubmits) return false;
            if (submitDisabled) {
              if (!modifiedScopedEnter && !text.trim()) {
                event.preventDefault();
                return true;
              }
              return explainBlockedSubmit();
            }
            event.preventDefault();
            if (
              shouldSubmitLexicalEnter({
                allowSubmitWhenEmpty,
                enterSubmits: modifiedScopedEnter ? true : enterSubmits,
                text,
              })
            ) {
              const submitResult = onSubmit(text);
              if (shouldResetLexicalEditorAfterSubmit(submitResult)) {
                resetEditor(editor);
              }
            }
            return true;
          }
        }

        // 主链前置检查：composerSend 已改绑走（生效绑定不含裸 Enter）时，
        // 裸 Enter 不再代表发送，放行 Lexical 换行（"Ctrl+Enter 党"改绑后的预期行为）。
        if (
          !event.shiftKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          shouldBareEnterFallThroughToNewline(composerEffective)
        ) {
          return false;
        }

        if (
          onModifiedSubmit &&
          shouldSubmitLexicalModifiedEnter({
            allowSubmitWhenEmpty,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            modifiedEnterSubmits: true,
            shiftKey: event.shiftKey,
            text,
          })
        ) {
          if (submitDisabled) return explainBlockedSubmit();
          event.preventDefault();
          const submitResult = onModifiedSubmit(text);
          if (shouldResetLexicalEditorAfterSubmit(submitResult)) {
            resetEditor(editor);
          }
          return true;
        }

        // Shift+Enter，以及未启用反转投递时的 Ctrl/Meta+Enter 继续换行。
        if (event.shiftKey || event.ctrlKey || event.metaKey) {
          return false;
        }

        // 当前请求进行中时，输入框仍允许继续编辑草稿，但此时不能再次提交。
        // 之前把状态直接映射成 disabled，导致输入和联想面板一起失效；如果只去掉 disabled，
        // Enter 又会误触发 submit 并清空草稿。这里在 submitDisabled 时把 Enter 退回给 Lexical 处理换行。
        if (!enterSubmits) return false;
        if (submitDisabled) {
          // 空输入框按裸 Enter 不得插空行污染草稿恢复存储（换行使用 Shift+Enter）。
          if (!text.trim()) {
            event.preventDefault();
            return true;
          }
          return explainBlockedSubmit();
        }

        event.preventDefault();

        if (
          shouldSubmitLexicalEnter({
            allowSubmitWhenEmpty,
            enterSubmits,
            text,
          })
        ) {
          const submitResult = onSubmit(text);
          // 业务层可能拒绝本次提交并要求草稿留在输入框。
          // Enter 键盘层不能无条件 reset，否则即使业务层未发送，用户输入也会被吃掉。
          if (shouldResetLexicalEditorAfterSubmit(submitResult)) {
            resetEditor(editor);
          }
        }
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const unregisterBackspace = editor.registerCommand(
      KEY_BACKSPACE_COMMAND,
      (event: KeyboardEvent | null) => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
          return false;
        }

        const anchor = selection.anchor;
        if (anchor.type !== "text") {
          return false;
        }

        const node = anchor.getNode();
        if (!$isTextNode(node)) {
          return false;
        }

        const text = node.getTextContent();
        if (anchor.offset !== 1 || text !== " ") {
          return false;
        }

        const previousSibling = node.getPreviousSibling();
        if (!$isPromptMentionNode(previousSibling)) {
          return false;
        }

        // mention 插入时会自动补一个空格用于继续输入，
        // 之前 Backspace 会先删这个空格，再删 token，用户体感是“要按两次才删掉标签”。
        // 这里在“光标正好位于补位空格后”时，直接一次性删除空格 + mention token。
        event?.preventDefault();
        previousSibling.remove();
        node.remove();
        node.getParent()?.selectEnd();
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const handleRootKeyDownCapture = (event: KeyboardEvent) => {
      if (
        disabled ||
        event.key !== "ArrowRight" ||
        !event.altKey ||
        event.shiftKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing
      ) {
        return;
      }

      const rootElement = editor.getRootElement();
      if (!rootElement) {
        return;
      }

      const mentionId = getPromptMentionIdAfterDomSelection(rootElement);
      if (!mentionId) {
        return;
      }

      // macOS Option+ArrowRight 会按 DOM 文本做词级跳转，之前会把光标落进
      // mention token 内部的文件名文本；下一次输入时 Lexical 会把 token 当作被替换内容删除。
      // 在 token 左边界显式把 selection 移到 token 后侧，保持 mention 的原子编辑语义。
      event.preventDefault();
      event.stopImmediatePropagation();
      editor.update(
        () => {
          selectAfterPromptMentionById(mentionId);
        },
        { tag: PROGRAMMATIC_UPDATE_TAG },
      );
    };

    // 作用域改绑层·非 Enter 分发（统一开放策略）：KEY_ENTER_COMMAND 只对 Enter
    // 派发，用户把发送/换行绑成非 Enter 键（如 F9）时由 root keydown capture 分发，
    // 否则改绑是死绑定，且裸 Enter 回退换行会让键盘发送能力整体丢失。
    // 非 Enter 物理键不存在手机软键盘误发问题，send 不受 enterSubmits 视口门禁；
    // 与反转投递（仅响应 Ctrl/Meta+Enter）无交集，无需让位。
    const handleNonEnterScopedKeydown = (event: KeyboardEvent) => {
      if (disabled || event.repeat || isImeEvent(event) || event.key === "Enter") {
        return;
      }
      const scopedAction = resolveComposerKeyAction(event, composerEffectiveRef.current);
      if (!scopedAction) {
        return;
      }
      if (scopedAction === "newline") {
        event.preventDefault();
        editor.update(() => {
          const selection = $getSelection();
          if ($isRangeSelection(selection)) {
            selection.insertLineBreak();
          }
        });
        return;
      }
      if (submitDisabled) {
        return;
      }
      event.preventDefault();
      const text = getEditorMarkdown(editor.getEditorState());
      if (shouldSubmitLexicalEnter({ allowSubmitWhenEmpty, enterSubmits: true, text })) {
        const submitResult = onSubmit(text);
        if (shouldResetLexicalEditorAfterSubmit(submitResult)) {
          resetEditor(editor);
        }
      }
    };

    const unregisterRootListener = editor.registerRootListener(
      (rootElement, previousRootElement) => {
        previousRootElement?.removeEventListener("keydown", handleRootKeyDownCapture, {
          capture: true,
        });
        rootElement?.addEventListener("keydown", handleRootKeyDownCapture, {
          capture: true,
        });
        previousRootElement?.removeEventListener("keydown", handleNonEnterScopedKeydown, {
          capture: true,
        });
        rootElement?.addEventListener("keydown", handleNonEnterScopedKeydown, {
          capture: true,
        });
      },
    );

    return () => {
      unregisterCompositionRoot();
      if (clearEndedRaf) cancelAnimationFrame(clearEndedRaf);
      editor.getRootElement()?.removeEventListener("compositionstart", onCompositionStart, true);
      editor.getRootElement()?.removeEventListener("compositionend", onCompositionEnd, true);
      unregisterEnter();
      unregisterBackspace();
      unregisterRootListener();
      editor.getRootElement()?.removeEventListener("keydown", handleRootKeyDownCapture, {
        capture: true,
      });
      editor.getRootElement()?.removeEventListener("keydown", handleNonEnterScopedKeydown, {
        capture: true,
      });
    };
  }, [
    allowSubmitWhenEmpty,
    disabled,
    editor,
    enterSubmits,
    onModifiedSubmit,
    onBlockedSubmit,
    onSubmit,
    submitDisabled,
  ]);

  return null;
}

/**
 * 文本变化插件
 *
 * 直接用 Lexical 自带的 OnChangePlugin 时，第一次从空编辑器输入字符会被内部的
 * `prevEditorState.isEmpty()` 直接跳过，父组件的 input 状态拿不到首字符，发送按钮和输入内容会错位。
 * 这里改成自己监听 update，只在序列化后的 markdown 真正变化时同步，首字符输入也能稳定回传。
 */
function TextContentPlugin({
  onChange,
  touchInput,
}: {
  onChange?: (text: string) => void;
  touchInput: boolean;
}) {
  const [editor] = useLexicalComposerContext();
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    let composing = false;
    let disposed = false;
    const reader = createPromptMarkdownReader();
    let previousText = reader.read(editor.getEditorState());
    const publish = (editorState: EditorState) => {
      if (disposed || composing || !onChangeRef.current) return;
      const nextText = reader.read(editorState);
      markdownStates.set(editorState, nextText);
      if (nextText === previousText) return;
      previousText = nextText;
      onChangeRef.current(nextText);
    };
    const handleCompositionStart = () => {
      composing = true;
    };
    const handleCompositionEnd = () => {
      // 等 Lexical 完成最终 DOM/选区同步；最后一个候选与确认文字相同时也必须发布。
      queueMicrotask(() => {
        if (disposed) return;
        composing = false;
        publish(editor.getEditorState());
      });
    };
    // 捕获阶段先于 Lexical 的临时节点更新，避免首个零宽字符进入草稿。
    const unregisterRoot = editor.registerRootListener((rootElement, previousRootElement) => {
      previousRootElement?.removeEventListener("compositionstart", handleCompositionStart, true);
      previousRootElement?.removeEventListener("compositionend", handleCompositionEnd);
      rootElement?.addEventListener("compositionstart", handleCompositionStart, true);
      rootElement?.addEventListener("compositionend", handleCompositionEnd);
    });
    const unregisterUpdate = editor.registerUpdateListener(
      ({ dirtyElements, dirtyLeaves, editorState, prevEditorState, tags }) => {
        reader.invalidate(prevEditorState, dirtyElements.keys());
        reader.invalidate(editorState, dirtyElements.keys());
        if (tags.has(SILENT_SYNC_UPDATE_TAG) || (touchInput && tags.has(SKIP_DOM_SELECTION_TAG))) {
          previousText = reader.read(editorState);
          return;
        }
        // 组词中间态由 Lexical/输入法即时展示，不序列化、保存草稿或刷新外层 Composer。
        if (dirtyElements.size || dirtyLeaves.size) publish(editorState);
      },
    );
    return () => {
      disposed = true;
      unregisterUpdate();
      unregisterRoot();
      editor
        .getRootElement()
        ?.removeEventListener("compositionstart", handleCompositionStart, true);
      editor.getRootElement()?.removeEventListener("compositionend", handleCompositionEnd);
    };
  }, [editor, touchInput]);

  return null;
}

function PluginMentionMetadataPlugin({ catalog }: { catalog?: ComposerCatalogData }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    if (!catalog) return;
    return registerPluginMentionMetadata(
      editor,
      catalog.entries.flatMap((entry) => (entry.mention ? [entry.mention] : [])),
    );
  }, [editor, catalog?.entries]);
  return null;
}

/** 编辑器可编辑状态控制插件 */
function EditablePlugin({ editable }: { editable: boolean }) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const restoreSelection =
      editable && !editor.isEditable() && editor.getRootElement() === document.activeElement;
    editor.setEditable(editable);
    // Clearing while read-only skips Lexical's DOM selection reconciliation.
    // Restore the text-line caret only when this editor still owns focus.
    if (restoreSelection) editor.focus();
  }, [editor, editable]);

  return null;
}

function E2ELexicalInputBridgePlugin({ inputTestId }: { inputTestId?: string }) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    if (!inputTestId || typeof document === "undefined") {
      return;
    }

    const bridge = {
      focus: () => editor.focus(),
      getEditorState: () => editor.getEditorState(),
      getText: () => getEditorMarkdown(editor.getEditorState()),
      setText: (text: string) => replaceEditorTextWithMentions(editor, text),
      setTextWithPluginMentions: (text: string) => replaceEditorTextWithMentions(editor, text),
      setEditorStateJson: (editorStateJson: string) =>
        replaceEditorStateJson(editor, editorStateJson),
    };

    let attachedInput: HTMLElement | null = null;
    const detachBridge = (input: HTMLElement | null) => {
      if (
        input &&
        (input as { __arealLexicalInputE2E?: typeof bridge }).__arealLexicalInputE2E === bridge
      ) {
        delete (input as { __arealLexicalInputE2E?: typeof bridge }).__arealLexicalInputE2E;
      }
      input?.removeAttribute("data-e2e-lexical-bridge");
    };
    const attachBridge = (input: HTMLElement | null) => {
      if (attachedInput && attachedInput !== input) {
        detachBridge(attachedInput);
      }
      attachedInput = input;
      if (!input) {
        return;
      }

      // E2E 需要驱动真实 Lexical state；只改 DOM contenteditable 会绕过 editor update，
      // 容易把文本误打到主输入框，导致测试结论和产品行为脱节。
      Object.defineProperty(input, "__arealLexicalInputE2E", {
        configurable: true,
        value: bridge,
      });
      input.setAttribute("data-e2e-lexical-bridge", "ready");
    };

    const resolveInput = (rootElement: HTMLElement | null) => {
      if (rootElement?.getAttribute("data-testid") === inputTestId) {
        return rootElement;
      }
      return document.querySelector<HTMLElement>(`[data-testid="${inputTestId}"]`);
    };

    let retryTimer: number | null = null;
    const tryAttachBridge = () => {
      const nextInput = resolveInput(editor.getRootElement());
      attachBridge(nextInput);
      if (nextInput && retryTimer !== null) {
        window.clearInterval(retryTimer);
        retryTimer = null;
      }
    };
    const unregisterRoot = editor.registerRootListener((rootElement, previousRootElement) => {
      if (previousRootElement !== rootElement) {
        detachBridge(previousRootElement);
      }
      // E2E bridge 之前只在 effect 里查询一次 DOM。
      // 编辑器 root 如果比插件晚挂载或被 Lexical 重挂载，bridge 会永久缺失。
      attachBridge(resolveInput(rootElement));
    });

    tryAttachBridge();
    // edit 场景里 ChatPromptEditor 的 initialValue 回填、Lexical root 注册、
    // React DOM 提交顺序可能跨多个帧。短轮询只负责补挂测试 bridge，不参与产品行为。
    retryTimer = window.setInterval(tryAttachBridge, 100);

    return () => {
      unregisterRoot();
      if (retryTimer !== null) {
        window.clearInterval(retryTimer);
      }
      detachBridge(attachedInput);
    };
  }, [editor, inputTestId]);

  return null;
}

function PromptHistoryPlugin({
  entries,
  disabled,
  onRecallQueued,
}: {
  entries: readonly string[];
  disabled?: boolean;
  onRecallQueued?: () => boolean;
}) {
  const [editor] = useLexicalComposerContext();
  const historyIndexRef = useRef<number | null>(null);
  const applyingHistoryRef = useRef(false);

  useEffect(() => {
    if (historyIndexRef.current !== null && entries[historyIndexRef.current] === undefined) {
      historyIndexRef.current = null;
    }
  }, [entries]);

  useEffect(() => {
    return editor.registerUpdateListener(({ dirtyElements, dirtyLeaves, editorState }) => {
      if (dirtyElements.size === 0 && dirtyLeaves.size === 0) {
        return;
      }

      if (applyingHistoryRef.current) {
        applyingHistoryRef.current = false;
        return;
      }

      const currentIndex = historyIndexRef.current;
      if (currentIndex === null) {
        return;
      }

      if (entries[currentIndex] === undefined) {
        historyIndexRef.current = null;
        return;
      }

      if (getEditorMarkdown(editorState) !== entries[currentIndex]) {
        historyIndexRef.current = null;
      }
    });
  }, [editor, entries]);

  const applyHistoryEntry = useCallback(
    (nextIndex: number | null, nextValue: string) => {
      historyIndexRef.current = nextIndex;
      applyingHistoryRef.current = true;
      // 使用专用 HISTORY_NAVIGATION_UPDATE_TAG 而非通用 PROGRAMMATIC_UPDATE_TAG，
      // 使 SlashCommandPlugin 能区分"历史回填"与"用户正在输入 slash 查询"，
      // 防止回填含 / 的历史条目时面板重新打开并以 COMMAND_PRIORITY_CRITICAL 吞掉后续方向键。
      editor.update(() => replacePlainTextRoot(nextValue), { tag: HISTORY_NAVIGATION_UPDATE_TAG });
    },
    [editor],
  );

  const handleHistoryNavigation = useCallback(
    (direction: "up" | "down") => (event: KeyboardEvent | null) => {
      if (!event) return false;

      if (
        disabled ||
        event.shiftKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.isComposing
      ) {
        return false;
      }

      const text = getEditorMarkdown(editor.getEditorState());
      const currentIndex = historyIndexRef.current;

      // 历史导航只在“空输入”或“已经进入历史浏览态”时接管上下键，
      // 避免抢走多行输入原本的光标移动行为。
      if (currentIndex === null && text.length > 0) {
        return false;
      }

      if (direction === "up" && currentIndex === null && text.length === 0 && onRecallQueued?.()) {
        event.preventDefault();
        return true;
      }

      const result = navigatePromptHistory(entries, currentIndex, direction);
      if (!result.shouldHandle) {
        return false;
      }

      event.preventDefault();
      applyHistoryEntry(result.nextIndex, result.nextValue);
      return true;
    },
    [applyHistoryEntry, disabled, editor, entries, onRecallQueued],
  );

  useEffect(() => {
    const unregisterUp = editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      handleHistoryNavigation("up"),
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterDown = editor.registerCommand(
      KEY_ARROW_DOWN_COMMAND,
      handleHistoryNavigation("down"),
      COMMAND_PRIORITY_HIGH,
    );

    return () => {
      unregisterUp();
      unregisterDown();
    };
  }, [editor, handleHistoryNavigation]);

  return null;
}

function isCollapsedSelectionAtEditorStart(): boolean {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return false;
  }

  const [startPoint] = selection.getStartEndPoints() ?? [];
  if (!startPoint || startPoint.offset !== 0) {
    return false;
  }

  const root = $getRoot();
  const startNode = startPoint.getNode();
  if (startPoint.type === "text") {
    const firstTextNode = root.getAllTextNodes()[0] ?? null;
    return firstTextNode?.is(startNode) ?? root.getTextContentSize() === 0;
  }

  if (startNode.is(root)) {
    return true;
  }

  const firstDescendant = root.getFirstDescendant();
  return firstDescendant?.is(startNode) ?? root.getTextContentSize() === 0;
}

function LeadingChineseSlashAliasPlugin({ disabled }: { disabled?: boolean }) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    if (disabled) {
      return;
    }

    const handleBeforeInput = (event: InputEvent) => {
      let shouldNormalize = false;
      editor.getEditorState().read(() => {
        shouldNormalize = shouldNormalizeLeadingChineseSlashAliasInput({
          data: event.data,
          inputType: event.inputType,
          isAtEditorStart: isCollapsedSelectionAtEditorStart(),
          isComposing: event.isComposing,
        });
      });

      if (!shouldNormalize) {
        return;
      }

      // 中文输入法下用户在输入框第一位想打 `/` 唤起命令时，
      // 可能会实际输入顿号 `、`。这里只拦截真实手输且位于全文开头的顿号，
      // 立即归一成标准 `/`，避免把顿号扩散成 slash command 的另一套匹配语法。
      event.preventDefault();
      editor.update(
        () => {
          if (!isCollapsedSelectionAtEditorStart()) {
            return;
          }

          const selection = $getSelection();
          if (!$isRangeSelection(selection)) {
            return;
          }

          selection.insertText(STANDARD_SLASH_TRIGGER);
        },
        { tag: PROGRAMMATIC_UPDATE_TAG },
      );
    };

    return editor.registerRootListener((rootElement, previousRootElement) => {
      previousRootElement?.removeEventListener("beforeinput", handleBeforeInput as EventListener);
      rootElement?.addEventListener("beforeinput", handleBeforeInput as EventListener);
    });
  }, [disabled, editor]);

  return null;
}

function PasteCapturePlugin({
  disabled,
  onPaste,
}: {
  disabled?: boolean;
  onPaste?: (event: ChatComposerPasteEvent) => void;
}) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const handlePaste = (event: ClipboardEvent) => {
      if (disabled) {
        return;
      }

      const wasDefaultPrevented = event.defaultPrevented;
      onPaste?.(event);
      if (event.defaultPrevented) {
        if (!wasDefaultPrevented) event.stopImmediatePropagation();
        return;
      }
      const text = event.clipboardData?.getData("text/plain") ?? "";
      if (text.match(INLINE_PROMPT_MENTION_PATTERN)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        editor.update(() => {
          const selection = $getSelection();
          if ($isRangeSelection(selection))
            selection.insertNodes($createPromptParagraph(text).getChildren());
        });
        return;
      }
    };

    return editor.registerRootListener((rootElement, previousRootElement) => {
      previousRootElement?.removeEventListener("paste", handlePaste, {
        capture: true,
      });
      rootElement?.addEventListener("paste", handlePaste, { capture: true });
    });
  }, [disabled, editor, onPaste]);

  return null;
}

/** 暴露 focus / clear / getText 给外部 */
function insertEditorMention(
  editor: LexicalEditor,
  mention: ComposerMentionPrefill,
  selectionState?: EditorState,
) {
  const selection = selectionState?.read(() => $getSelection()?.clone() ?? null);
  editor.update(
    () => {
      // 浮层获取焦点后 Lexical 选区会丢失，恢复打开菜单前的光标，避免覆盖整份草稿。
      // 草稿可能在菜单打开期间被替换；旧节点不存在时不能恢复选区，否则 Lexical 会抛错。
      if ($isRangeSelection(selection)) {
        if ($getNodeByKey(selection.anchor.key) && $getNodeByKey(selection.focus.key)) {
          $setSelection(selection);
        } else {
          $getRoot().selectEnd();
        }
      }
      let target = $getSelection();
      if (!$isRangeSelection(target)) target = $getRoot().selectEnd();
      const trailing = $createTextNode(" ");
      target.insertNodes([$createPromptMentionNode(mention), trailing]);
      trailing.selectEnd();
    },
    { tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

function EditorApiPlugin({
  editorApiRef,
  touchInput,
}: {
  editorApiRef?: React.MutableRefObject<LexicalChatInputHandle | null>;
  touchInput: boolean;
}) {
  const [editor] = useLexicalComposerContext();

  const focus = useComposerFocus(editor);
  useEffect(() => {
    if (!editorApiRef) {
      return;
    }

    editorApiRef.current = {
      blur: () => {
        if (editor.getRootElement() === document.activeElement) editor.blur();
      },
      clear: () => resetEditor(editor),
      focus,
      isFocused: () => editor.getRootElement() === document.activeElement,
      getEditorState: () => editor.getEditorState(),
      getMarkdown: () => getEditorMarkdown(editor.getEditorState()),
      getText: () => getEditorMarkdown(editor.getEditorState()),
      appendText: (text: string) => appendEditorPlainText(editor, text),
      appendFileMention: (
        label: string,
        value: string,
        markdown: string,
        data?: MentionItemData,
        trailingText = " ",
      ) => appendEditorFileMention(editor, label, value, markdown, data, trailingText),
      insertMention: (mention, selectionState) =>
        insertEditorMention(editor, mention, selectionState),
      prependMentionIfMissing: (mention) => prependEditorMentionIfMissing(editor, mention),
      setMention: (mention, trailingText) =>
        replaceEditorWithMention(editor, mention, trailingText),
      setText: (text, preserveFocus) =>
        replaceEditorTextWithMentions(editor, text, touchInput || preserveFocus),
      syncText: (text) => replaceEditorTextWithMentions(editor, text, true, true),
      setTextWithPluginMentions: (text: string) => replaceEditorTextWithMentions(editor, text),
      setEditorStateJson: (editorStateJson: string) =>
        replaceEditorStateJson(editor, editorStateJson),
      setSkillMention: (skillName: string, markdown = `$${skillName}`, trailingText = " ") =>
        replaceEditorWithSkillMention(editor, skillName, markdown, trailingText),
      setSlashCommandMention: (
        commandName: string,
        markdown = `/${commandName}`,
        trailingText = " ",
      ) => replaceEditorWithSlashCommandMention(editor, commandName, markdown, trailingText),
    };

    return () => {
      editorApiRef.current = null;
    };
  }, [editor, editorApiRef, focus, touchInput]);

  return null;
}

function PromptPredictionPlugin({ text, disabled }: { text?: string; disabled: boolean }) {
  const [editor] = useLexicalComposerContext();
  const [empty, setEmpty] = useState(false);
  const [composing, setComposing] = useState(false);
  const composition = useRef(false);
  useEffect(() => {
    const readEmpty = () =>
      editor.getEditorState().read(() => setEmpty($getRoot().getTextContent() === ""));
    readEmpty();
    return editor.registerUpdateListener(({ editorState }) =>
      editorState.read(() => setEmpty($getRoot().getTextContent() === "")),
    );
  }, [editor]);
  useEffect(() => {
    const start = () => {
      composition.current = true;
      setComposing(true);
    };
    const end = () => {
      composition.current = false;
      setComposing(false);
    };
    const cleanup = editor.registerRootListener((root, previous) => {
      previous?.removeEventListener("compositionstart", start, true);
      previous?.removeEventListener("compositionend", end);
      root?.addEventListener("compositionstart", start, true);
      root?.addEventListener("compositionend", end);
    });
    return () => {
      cleanup();
      editor.getRootElement()?.removeEventListener("compositionstart", start, true);
      editor.getRootElement()?.removeEventListener("compositionend", end);
    };
  }, [editor]);
  useEffect(
    () =>
      editor.registerCommand(
        KEY_TAB_COMMAND,
        (event) => {
          if (
            !text ||
            disabled ||
            event.repeat ||
            event.shiftKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.altKey ||
            event.isComposing ||
            composition.current ||
            editor.isComposing() ||
            editor.getRootElement() !== document.activeElement ||
            $getRoot().getTextContent() !== ""
          )
            return false;
          event.preventDefault();
          event.stopPropagation();
          const paragraph = $createParagraphNode().append($createTextNode(text));
          $getRoot().clear().append(paragraph);
          paragraph.selectEnd();
          return true;
        },
        COMMAND_PRIORITY_HIGH,
      ),
    [editor, text, disabled],
  );
  if (!text || disabled || !empty || composing) return null;
  return (
    <div
      data-testid="composer-prediction"
      aria-hidden="true"
      className="composer-prediction pointer-events-none col-start-1 row-start-1 min-w-0 self-start whitespace-pre-wrap break-words text-foreground-subtle"
    >
      {text}
    </div>
  );
}

interface LexicalChatInputProps {
  onBlockedSubmit?: "prevent" | (() => void);
  nextPrompt?: string;
  placeholder?: string;
  hidePlaceholder?: boolean;
  disabled?: boolean;
  submitDisabled?: boolean;
  allowSubmitWhenEmpty?: boolean;
  enterSubmits?: boolean;
  onSubmit: (text: string) => LexicalSubmitResult;
  onModifiedSubmit?: (text: string) => LexicalSubmitResult;
  onChange?: (text: string) => void;
  onFocus?: () => void;
  triggerPanelContainer?: HTMLElement | null;
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string | null;
  /** 仅影响 Skill 引用目录；草稿可使用 prewarm Session runtime。 */
  skillCatalogSessionId?: string | null;
  inputTestId?: string;
  editorApiRef?: React.MutableRefObject<LexicalChatInputHandle | null>;
  promptHistory?: readonly string[];
  onRecallQueued?: () => boolean;
  compactPlaceholder?: boolean;
  touchInput?: boolean;
  onWhiteboardMentionSelected?: (boardId: string) => void | Promise<void>;
  onPaste?: (event: ChatComposerPasteEvent) => void;
  excludedSlashCommandNames?: readonly string[];
  composerCatalog?: ComposerCatalogData;
  pluginMentionCatalog?: ComposerCatalogData;
  workspaceFiles?: ComposerWorkspaceFiles;
  /** App 层本地斜杠命令（如 `/side`），选中即执行 UI 行为，不发送。 */
  appSlashCommands?: readonly AppSlashCommand[];
  /** mention（@/#）面板开关。v4 数据面未就绪时显式关闭，入口保留。 */
  enableMentionPanel?: boolean;
}

const EDITOR_THEME = {
  paragraph: "m-0",
};

export function LexicalChatInput({
  placeholder,
  hidePlaceholder = false,
  nextPrompt,
  disabled = false,
  submitDisabled = false,
  onBlockedSubmit,
  allowSubmitWhenEmpty = false,
  enterSubmits = true,
  onSubmit,
  onModifiedSubmit,
  onChange,
  onFocus,
  triggerPanelContainer,
  workspacePath,
  workspaceIdentity,
  taskId,
  skillCatalogSessionId,
  inputTestId,
  editorApiRef,
  promptHistory = [],
  onRecallQueued,
  compactPlaceholder = false,
  touchInput = false,
  onPaste,
  excludedSlashCommandNames,
  appSlashCommands,
  composerCatalog,
  pluginMentionCatalog,
  workspaceFiles,
}: LexicalChatInputProps) {
  const activeTaskProvider = "areal";
  const handleSubmit = useCallback(
    (text: string) => {
      const submitResult = onSubmit(text);
      if (!touchInput) {
        requestAnimationFrame(() => {
          const api = editorApiRef?.current;
          if (api?.isFocused()) api.focus();
        });
      }
      return submitResult;
    },
    [editorApiRef, onSubmit, touchInput],
  );
  // Lexical 的 ContentEditable props 是一个互斥联合类型，
  // aria-placeholder 一旦出现就要求 placeholder 同时存在。
  // 之前直接写三元 JSX，TypeScript 在合并两条分支时没有正确保留这组联动约束，导致误报缺少 placeholder。
  const contentEditableProps: React.ComponentProps<typeof ContentEditable> = placeholder
    ? {
        "aria-placeholder": placeholder,
        placeholder: () =>
          nextPrompt || hidePlaceholder ? null : (
            <div
              className={`pointer-events-none absolute left-0 top-0 ${compactPlaceholder ? "line-clamp-2" : ""} ${touchInput ? "text-ui-xl" : "text-ui-base"} leading-5 text-foreground-subtle`}
            >
              {placeholder}
            </div>
          ),
      }
    : {
        placeholder: null,
      };

  const imeGuard = useImeEnterGuard();
  const contentEditable = (
    <ContentEditable
      // mention node 使用固定行高的 inline-flex chip，普通正文如果继承浏览器 normal line-height，
      // 在 token 后继续输入文字时会按不同 line box 计算基线；这里显式收口正文行高。
      className={`lexical-chat-input col-start-1 row-start-1 min-w-0 min-h-10 max-h-40 overflow-y-auto ${touchInput ? "text-ui-xl" : "text-ui-base"} leading-5 text-foreground outline-none`}
      tabIndex={0}
      data-testid={inputTestId}
      data-touch-input={touchInput || undefined}
      aria-label={placeholder || "消息输入"}
      onFocus={onFocus}
      {...contentEditableProps}
      {...imeGuard}
    />
  );

  const initialConfig = useMemo(
    () => ({
      namespace: "ChatInput",
      theme: EDITOR_THEME,
      nodes: [PromptMentionNode],
      // LexicalComposer initialConfig 每次 render 新建会让输入区子树被记录为 props 变化；
      // 配置内容本身是静态的，固定引用能避免无关状态更新触发 composer 子树冒泡。
      onError: (error: Error) => {
        recordRendererError({
          source: "error-boundary",
          level: "editor",
          scope: "composer.lexical.internal",
          cause: error,
        });
        logger.error("[LexicalChatInput] editor error:", error);
      },
    }),
    [],
  );

  return (
    <div className="relative flex-1">
      <LexicalComposer initialConfig={initialConfig}>
        <div className="relative grid">
          <PlainTextPlugin contentEditable={contentEditable} ErrorBoundary={LexicalErrorBoundary} />
          <PromptPredictionPlugin text={nextPrompt} disabled={disabled} />
          <HistoryPlugin />
          <PromptClipboardPlugin />
          <PromptMentionTooltipPlugin workspacePath={workspacePath} />
          <PluginMentionMetadataPlugin catalog={pluginMentionCatalog} />
          <TextContentPlugin onChange={onChange} touchInput={touchInput} />
          <KeyboardPlugin
            onSubmit={handleSubmit}
            onBlockedSubmit={onBlockedSubmit}
            onModifiedSubmit={onModifiedSubmit}
            disabled={disabled}
            submitDisabled={submitDisabled}
            allowSubmitWhenEmpty={allowSubmitWhenEmpty}
            enterSubmits={enterSubmits}
          />
          <PromptHistoryPlugin
            entries={promptHistory}
            disabled={disabled}
            onRecallQueued={onRecallQueued}
          />
          <EditablePlugin editable={!disabled} />
          <E2ELexicalInputBridgePlugin inputTestId={inputTestId} />
          <EditorApiPlugin editorApiRef={editorApiRef} touchInput={touchInput} />
          <LeadingChineseSlashAliasPlugin disabled={disabled} />
          <PasteCapturePlugin disabled={disabled} onPaste={onPaste} />
        </div>
        <SlashCommandPlugin
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          sessionId={skillCatalogSessionId ?? taskId}
          provider={activeTaskProvider}
          container={triggerPanelContainer}
          disabled={disabled}
          excludedCommandNames={excludedSlashCommandNames}
          appCommands={appSlashCommands}
          catalog={composerCatalog}
          mentionCatalog={pluginMentionCatalog}
          workspaceFiles={workspaceFiles}
        />
      </LexicalComposer>
    </div>
  );
}

/** 真正的 React Class 错误边界：输入框异常时局部降级并保留原草稿，绝不白屏。 */
function LexicalErrorBoundary({
  children,
}: {
  children: React.ReactElement;
  onError?: (error: Error) => void;
}) {
  return (
    <ErrorBoundary level="editor" scope="composer.lexical">
      {children}
    </ErrorBoundary>
  );
}
