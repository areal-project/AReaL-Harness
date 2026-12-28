import { ComposerActionButton } from "@areal/harness-ui/compositions";
import { currentErrorText } from "../errors/currentErrorText.js";
import type {
  ComposerWorkspaceFiles,
  ComposerFileReferenceInput,
} from "../lib/workspaceFileComposer.js";
import { FeedbackNotice } from "../FeedbackNotice.js";
/* oxlint-disable eslint(max-lines) -- 输入壳同时收口 Lexical 同步、拖拽和工具栏插槽，暂不拆组件。 */
// 输入展示壳：纯 props 组件、无 store/协议依赖；mention 面板通过 enableMentionPanel 透传。
import type {
  KeyboardEventHandler,
  DragEventHandler,
  FormEventHandler,
  MutableRefObject,
  ReactNode,
} from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ComposerSurface, ComposerToolbar } from "./ComposerSurface.js";
const TID_CHAT_SEND_BUTTON = "chat-send-button";
import { AskPermissionIcon as Hand } from "../permissionIcons.js";
import { DismissIcon as XIcon } from "../interfaceIcons.js";
import { SendMessageIcon } from "@/interfaceIcons.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@areal/ui-web";
import { cn } from "@/components/lib/utils.js";
import {
  LexicalChatInput,
  type ChatComposerPasteEvent,
  type LexicalChatInputHandle,
} from "@/LexicalChatInput.js";
import { UiMessageError, useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import {
  hasWorkspaceFileDragPayload,
  readWorkspaceFileDragPayload,
  WORKSPACE_FILE_ADD_TO_CHAT_EVENT,
  isWorkspaceFileAddToChatEvent,
  type ComposerFileMention,
} from "@/lib/workspaceFileDrag.js";
import { appendWorkspaceFileMentionToComposer } from "@/lib/workspaceFileComposer.js";
import { usePromptEditorDragState } from "@/prompt-editor/usePromptEditorDragState.js";
import { ChatPromptActionMenu } from "@/prompt-editor/ChatPromptActionMenu.js";
import { ComposerCatalogTrigger } from "./ComposerCatalogTrigger.js";
import type { ComposerCatalogData } from "./ComposerCatalog.js";
import { useSendClickGuard } from "./useSendClickGuard.js";
import { useComposerToolbarFit } from "@/prompt-editor/useComposerToolbarFit.js";

function runAfterFrame(callback: () => void) {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(callback);
    return;
  }
  callback();
}

export function ChatPromptEditor({
  workspacePath,
  workspaceIdentity,
  referenceScope = "",
  editorOwnerKey,
  taskId,
  skillCatalogSessionId,
  initialValue,
  nextPrompt,
  syncInitialValueOnMount = true,
  placeholder,
  hasDraftContent = false,
  disabled = false,
  disabledReason,
  submitting = false,
  guardPendingSubmit = false,
  submitDisabled = false,
  submitPending = false,
  submitDisabledReason,
  blockedSubmitMessage,
  allowSubmitWhenEmpty = false,
  enterSubmits = true,
  submitLabel,
  cancelLabel,
  showMentionButton = false,
  showSlashButton = false,
  enableWorkspaceFileDrop = false,
  enableExternalFileDrop = false,
  validateWorkspaceFile,
  resolveWorkspaceDirectory,
  onFileDrop,
  onWorkspaceReferencePendingChange,
  isDraggingOver = false,
  dragAttachmentHint,
  topContent,
  leadingActions,
  attachmentAction,
  menuActions,
  composerCatalog,
  pluginMentionCatalog,
  workspaceFiles,
  betweenCancelAndSubmitAction,
  submitControl,
  inputTestId,
  submitTestId,
  cancelTestId,
  inputApiRef,
  onModeSwitchContainerChange,
  triggerPanelContainer,
  promptHistory,
  onRecallQueued,
  className,
  shellClassName,
  surfaceLayout = "default",
  surfacePlacement,
  compactPlaceholder = false,
  touchInput = false,
  onChange,
  onSubmit,
  onModifiedSubmit,
  onCancel,
  onFocus,
  onWhiteboardMentionSelected,
  onPaste,
  onDragOver,
  onDragLeave,
  onDrop,
  excludedSlashCommandNames,
  appSlashCommands,
  enableMentionPanel,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  referenceScope?: string;
  /** 常驻编辑器复用场景下用于区分当前所有者（如草稿键 / 会话键），切换时重新同步 initialValue。 */
  editorOwnerKey?: string;
  taskId: string | null;
  /** 仅供 Composer Skill catalog；可为草稿的 prewarm Session。 */
  skillCatalogSessionId?: string | null;
  initialValue?: string;
  syncInitialValueOnMount?: boolean;
  placeholder?: string;
  hasDraftContent?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  submitting?: boolean;
  guardPendingSubmit?: boolean;
  submitDisabled?: boolean;
  /** 仅阻止键盘提交并向辅助技术标示忙碌，不给发送按钮套原生 disabled 避免配置保存时闪烁。 */
  submitPending?: boolean;
  submitDisabledReason?: string;
  blockedSubmitMessage?: string;
  allowSubmitWhenEmpty?: boolean;
  enterSubmits?: boolean;
  submitLabel: string;
  cancelLabel?: string;
  showMentionButton?: boolean;
  showSlashButton?: boolean;
  enableWorkspaceFileDrop?: boolean;
  enableExternalFileDrop?: boolean;
  validateWorkspaceFile?: (input: ComposerFileReferenceInput) => Promise<ComposerFileMention>;
  onFileDrop?: (files: File[]) => void;
  resolveWorkspaceDirectory?: (file: File | null) => ComposerFileReferenceInput;
  onWorkspaceReferencePendingChange?: (pending: boolean) => void;
  isDraggingOver?: boolean;
  dragAttachmentHint?: string;
  topContent?: ReactNode;
  leadingActions?: ReactNode;
  attachmentAction?: {
    label: string;
    onSelect: () => void;
    testId?: string;
    menuItemTestId?: string;
  };
  composerCatalog?: ComposerCatalogData;
  pluginMentionCatalog?: ComposerCatalogData;
  workspaceFiles?: ComposerWorkspaceFiles;
  menuActions?: readonly import("./ChatPromptActionMenu.js").ComposerMenuAction[];
  /** 行内编辑专用：固定插在取消与主提交之间的第二动作。 */
  betweenCancelAndSubmitAction?: ReactNode;
  submitControl?: ReactNode;
  inputTestId?: string;
  submitTestId?: string;
  cancelTestId?: string;
  inputApiRef?: MutableRefObject<LexicalChatInputHandle | null>;
  onModeSwitchContainerChange?: (container: HTMLSpanElement | null) => void;
  triggerPanelContainer?: HTMLElement | null;
  nextPrompt?: string;
  promptHistory?: readonly string[];
  onRecallQueued?: () => boolean;
  className?: string;
  shellClassName?: string;
  surfaceLayout?: "default" | "compact" | "decision";
  surfacePlacement?: "thread" | "home" | "inline";
  compactPlaceholder?: boolean;
  touchInput?: boolean;
  onChange?: (value: string) => void;
  // 适配：返回 false 表示业务层拒绝/延迟本次提交，Lexical 不自行 reset（草稿保留）。
  onSubmit: (value: string) => boolean | void;
  onModifiedSubmit?: (value: string) => boolean | void;
  onCancel?: () => void;
  onFocus?: () => void;
  onWhiteboardMentionSelected?: (boardId: string) => void | Promise<void>;
  onPaste?: (event: ChatComposerPasteEvent) => void;
  onDragOver?: DragEventHandler<HTMLDivElement>;
  onDragLeave?: DragEventHandler<HTMLDivElement>;
  onDrop?: DragEventHandler<HTMLDivElement>;
  excludedSlashCommandNames?: readonly string[];
  /** App 层本地斜杠命令（透传 LexicalChatInput）。 */
  appSlashCommands?: readonly AppSlashCommand[];
  /** mention 面板开关（透传 LexicalChatInput）。 */
  enableMentionPanel?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const submitDescriptionId = useId();
  const [blockedAttempt, setBlockedAttempt] = useState(false);
  useEffect(() => {
    if (!blockedSubmitMessage) setBlockedAttempt(false);
  }, [blockedSubmitMessage]);
  const submitBlockedReason = submitDisabled
    ? (submitDisabledReason ?? (blockedAttempt ? blockedSubmitMessage : undefined))
    : undefined;
  const toolbarRef = useComposerToolbarFit();
  const sendClickGuard = useSendClickGuard(toolbarRef, submitControl);
  const internalInputApiRef = useRef<LexicalChatInputHandle | null>(null);
  const resolvedInputApiRef = inputApiRef ?? internalInputApiRef;
  const catalogSelection = useRef<ReturnType<LexicalChatInputHandle["getEditorState"]> | undefined>(
    undefined,
  );
  const [internalTriggerPanelContainer, setInternalTriggerPanelContainer] =
    useState<HTMLDivElement | null>(null);
  const resolvedTriggerPanelContainer = triggerPanelContainer ?? internalTriggerPanelContainer;
  const latestTextRef = useRef(initialValue ?? "");
  const formRef = useRef<HTMLFormElement | null>(null);
  const [dropError, setDropError] = useState("");
  const [pendingReferences, setPendingReferences] = useState(0);
  const pendingReferencesRef = useRef(0);
  const inputScope = `${editorOwnerKey ?? ""}\n${workspaceFiles?.owner ?? ""}\n${workspacePath}\n${workspaceIdentity ?? ""}\n${taskId ?? ""}\n${referenceScope}`;
  const scopeRef = useRef({ key: inputScope });
  if (scopeRef.current.key !== inputScope) {
    pendingReferencesRef.current = 0;
    scopeRef.current = { key: inputScope };
  }
  useEffect(() => {
    setPendingReferences(0);
    setDropError("");
    onWorkspaceReferencePendingChange?.(false);
    return () => onWorkspaceReferencePendingChange?.(false);
  }, [inputScope, onWorkspaceReferencePendingChange]);
  const acceptsInputRef = useRef(!disabled);
  acceptsInputRef.current = !disabled;
  useEffect(
    () => () => {
      scopeRef.current = { key: "" };
    },
    [],
  );

  const syncedScopeRef = useRef<string | null>(null);
  const userEditedSinceMount = useRef(false);
  const {
    externalFileDragging,
    internalDragging,
    setExternalFileDragging,
    setInternalDragging,
    setWorkspaceFileDragging,
    workspaceFileDragging,
  } = usePromptEditorDragState({
    enableExternalFileDrop,
    enableWorkspaceFileDrop,
  });
  const actionMenuTitle = intl.formatMessage({
    id: "chat.composer.actionMenu",
  });
  const workspaceFileDragHint = intl.formatMessage({
    id: "chat.composer.workspaceFileDragHint",
  });
  const hasActionMenu =
    Boolean(attachmentAction) || !!menuActions?.length || showMentionButton || showSlashButton;

  // 常驻编辑器切换会话/回到新草稿时同步新所有者的 initialValue，防止残留上一会话的 Lexical 文本。
  useLayoutEffect(() => {
    if (!syncInitialValueOnMount || initialValue === undefined) {
      return;
    }
    if (syncedScopeRef.current === null || syncedScopeRef.current === inputScope) {
      return;
    }
    syncedScopeRef.current = inputScope;
    userEditedSinceMount.current = false;
    latestTextRef.current = initialValue;
    if (resolvedInputApiRef.current && resolvedInputApiRef.current.getMarkdown() !== initialValue) {
      resolvedInputApiRef.current.syncText(initialValue);
    }
  }, [inputScope, initialValue, resolvedInputApiRef, syncInitialValueOnMount]);

  useEffect(() => {
    if (!syncInitialValueOnMount) {
      return;
    }
    if (initialValue === undefined) {
      return;
    }
    if (syncedScopeRef.current === inputScope) {
      return;
    }
    syncedScopeRef.current = inputScope;
    userEditedSinceMount.current = false;

    latestTextRef.current = initialValue;
    let disposed = false;
    runAfterFrame(() => {
      if (disposed || userEditedSinceMount.current) return;
      // task 草稿恢复时外层 input state 已经更新，但 Lexical 内部文本不会自动跟随 props。
      // 同时普通打字也会更新 input prop，必须先比较当前编辑器文本，避免每个字符都程序化重写编辑器。
      if (resolvedInputApiRef.current?.getMarkdown() === initialValue) {
        return;
      }
      resolvedInputApiRef.current?.setText(initialValue, !resolvedInputApiRef.current.isFocused());
    });
    return () => {
      disposed = true;
    };
  }, [inputScope, initialValue, resolvedInputApiRef, syncInitialValueOnMount]);

  const { reset: resetSendClickGuard } = sendClickGuard;
  useEffect(() => {
    const form = formRef.current;
    if (!form) return;
    // Lexical 在 beforeinput 阶段 preventDefault 并自行更新 DOM，不会触发原生 input 事件。
    // 捕获原生 beforeinput 才能在用户输入、IME 提交或自动化 fill 后立即标记已编辑并解除 post-Stop 防误点锁。
    const handleBeforeInput = () => {
      userEditedSinceMount.current = true;
      resetSendClickGuard();
    };
    form.addEventListener("beforeinput", handleBeforeInput, true);
    return () => form.removeEventListener("beforeinput", handleBeforeInput, true);
  }, [resetSendClickGuard]);

  const handleTextChange = useCallback(
    (value: string) => {
      latestTextRef.current = value;
      onChange?.(value);
    },
    [onChange],
  );

  const submissionBlocked = useCallback(
    () => pendingReferencesRef.current > 0 || !!formRef.current?.closest("[inert]"),
    [],
  );
  const handleSubmit: FormEventHandler<HTMLFormElement> = useCallback(
    (event) => {
      event.preventDefault();
      if (!submissionBlocked())
        onSubmit(resolvedInputApiRef.current?.getMarkdown() ?? latestTextRef.current);
    },
    [onSubmit, resolvedInputApiRef, submissionBlocked],
  );

  const handleKeyDown: KeyboardEventHandler<HTMLFormElement> = useCallback(
    (event) => {
      if (
        event.key !== "Escape" ||
        event.repeat ||
        !onCancel ||
        submitting ||
        event.nativeEvent.isComposing ||
        event.nativeEvent.keyCode === 229
      ) {
        return;
      }

      // Portal 弹层初始焦点尚未转移时，Esc 仍可能发给编辑器。
      // 本 form 的已展开触发器优先关闭弹层，不能再取消编辑或停止任务。
      if (
        event.defaultPrevented ||
        event.currentTarget.querySelector('[aria-haspopup][aria-expanded="true"]') ||
        (event.target instanceof Element && event.target.closest('[role="dialog"]'))
      ) {
        return;
      }

      // 交互说明：用户消息 edit 是临时编辑态，Esc 应等价于点击取消，方便键盘流快速退出。
      event.preventDefault();
      onCancel();
    },
    [onCancel, submitting],
  );

  const handleEditorSubmit = useCallback(
    // 适配：透传业务层返回值（false = 不 reset 编辑器，草稿保留），
    // 吞掉返回值会让 Enter 路径总是清空。
    (value: string) => (submissionBlocked() ? false : onSubmit(value)),
    [onSubmit, submissionBlocked],
  );

  const handleDragOver: DragEventHandler<HTMLDivElement> = useCallback(
    (event) => {
      const hasWorkspaceFilePayload =
        enableWorkspaceFileDrop && hasWorkspaceFileDragPayload(event.dataTransfer);
      if (hasWorkspaceFilePayload) {
        // 浏览器在 dragover 阶段通常只暴露 dataTransfer.types，不保证能读到 getData 内容。
        // 之前用完整 payload 判断，导致编辑输入框 drop 可用但 hover 状态不亮。
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setWorkspaceFileDragging(true);
        setInternalDragging(true);
        return;
      }
      if (enableExternalFileDrop && Array.from(event.dataTransfer.types).includes("Files")) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setExternalFileDragging(true);
      }

      onDragOver?.(event);
    },
    [enableExternalFileDrop, enableWorkspaceFileDrop, onDragOver],
  );

  const handleDragLeave: DragEventHandler<HTMLDivElement> = useCallback(
    (event) => {
      const nextTarget = event.relatedTarget;
      if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) {
        return;
      }

      setInternalDragging(false);
      onDragLeave?.(event);
    },
    [onDragLeave],
  );

  const insertWorkspaceFile = useCallback(
    async (inputs: readonly ComposerFileReferenceInput[]) => {
      if (
        !enableWorkspaceFileDrop ||
        !validateWorkspaceFile ||
        disabled ||
        !formRef.current?.getClientRects().length
      )
        return;
      const scope = scopeRef.current;
      setDropError("");
      pendingReferencesRef.current += 1;
      setPendingReferences(pendingReferencesRef.current);
      onWorkspaceReferencePendingChange?.(true);
      try {
        for (const input of inputs) {
          if (scope !== scopeRef.current || !acceptsInputRef.current) return;
          try {
            const validated = await validateWorkspaceFile(input);
            if (
              scope !== scopeRef.current ||
              !acceptsInputRef.current ||
              !formRef.current?.getClientRects().length
            )
              return;
            appendWorkspaceFileMentionToComposer({
              inputApiRef: resolvedInputApiRef,
              currentMarkdown: resolvedInputApiRef.current?.getMarkdown() ?? latestTextRef.current,
              mention: validated,
              onTextChange: handleTextChange,
            });
          } catch (error) {
            if (scope === scopeRef.current)
              setDropError(
                error instanceof UiMessageError
                  ? intl.formatMessage(error.descriptor)
                  : currentErrorText(error),
              );
          }
        }
      } finally {
        if (scope === scopeRef.current) {
          pendingReferencesRef.current -= 1;
          setPendingReferences(pendingReferencesRef.current);
          onWorkspaceReferencePendingChange?.(pendingReferencesRef.current > 0);
        }
      }
    },
    [
      enableWorkspaceFileDrop,
      validateWorkspaceFile,
      disabled,
      resolvedInputApiRef,
      handleTextChange,
      onWorkspaceReferencePendingChange,
      intl,
    ],
  );

  useEffect(() => {
    if (!enableWorkspaceFileDrop || disabled) return;
    const add = (event: Event) => {
      if (
        !isWorkspaceFileAddToChatEvent(event) ||
        event.defaultPrevented ||
        !formRef.current?.getClientRects().length
      )
        return;
      event.preventDefault();
      void insertWorkspaceFile([{ source: "workspace", payload: event.detail }]);
    };
    window.addEventListener(WORKSPACE_FILE_ADD_TO_CHAT_EVENT, add);
    return () => window.removeEventListener(WORKSPACE_FILE_ADD_TO_CHAT_EVENT, add);
  }, [enableWorkspaceFileDrop, disabled, insertWorkspaceFile]);

  const handleTransferredFiles = useCallback(
    (dataTransfer: DataTransfer, onFiles: (files: File[]) => void) => {
      // 原生传输条目只在事件存活期间可读，先快照再进入异步的工作区校验。
      const files = Array.from(dataTransfer.files);
      const entries = Array.from(dataTransfer.items)
        .filter((item) => item.kind === "file")
        .map((item) => ({ entry: item.webkitGetAsEntry?.(), file: item.getAsFile() }));
      if (disabled) return true;
      if (entries.some(({ entry }) => entry?.isDirectory)) {
        const ordinaryFiles = entries.flatMap(({ entry, file }) =>
          !entry?.isDirectory && file ? [file] : [],
        );
        if (ordinaryFiles.length) onFileDrop?.(ordinaryFiles);
        if (!resolveWorkspaceDirectory) {
          setDropError(intl.formatMessage({ id: "chat.composer.directoryDropUnavailable" }));
          return true;
        }
        const inputs = entries
          .filter(({ entry }) => entry?.isDirectory)
          .map(({ file }) => resolveWorkspaceDirectory(file));
        void insertWorkspaceFile(inputs);
        return true;
      }
      if (!files.length) {
        setDropError(intl.formatMessage({ id: "chat.composer.externalFolderUnsupported" }));
        return true;
      }
      setDropError("");
      onFiles(files);
      return false;
    },
    [disabled, insertWorkspaceFile, resolveWorkspaceDirectory, onFileDrop, intl],
  );

  const handlePaste = useCallback(
    (event: ChatComposerPasteEvent) => {
      userEditedSinceMount.current = true;
      resetSendClickGuard();
      if (
        enableExternalFileDrop &&
        event.clipboardData &&
        Array.from(event.clipboardData.types).includes("Files")
      ) {
        if (handleTransferredFiles(event.clipboardData, () => onPaste?.(event))) {
          event.preventDefault();
          event.stopPropagation?.();
        }
        return;
      }
      onPaste?.(event);
    },
    [enableExternalFileDrop, handleTransferredFiles, onPaste, resetSendClickGuard],
  );

  const handleDrop: DragEventHandler<HTMLDivElement> = useCallback(
    (event) => {
      setInternalDragging(false);
      setWorkspaceFileDragging(false);
      setExternalFileDragging(false);
      if (hasWorkspaceFileDragPayload(event.dataTransfer)) {
        event.preventDefault();
        event.stopPropagation();
        if (disabled || !enableWorkspaceFileDrop) return;
        userEditedSinceMount.current = true;
        resetSendClickGuard();
        const payload = readWorkspaceFileDragPayload(event.dataTransfer);
        if (!payload)
          setDropError(intl.formatMessage({ id: "chat.composer.workspaceReferenceInvalid" }));
        else void insertWorkspaceFile([{ source: "workspace", payload }]);
        return;
      }
      if (enableExternalFileDrop && Array.from(event.dataTransfer.types).includes("Files")) {
        event.preventDefault();
        event.stopPropagation();
        userEditedSinceMount.current = true;
        resetSendClickGuard();
        handleTransferredFiles(event.dataTransfer, (files) => onFileDrop?.(files));
        return;
      }
      onDrop?.(event);
    },
    [
      disabled,
      enableWorkspaceFileDrop,
      enableExternalFileDrop,
      insertWorkspaceFile,
      handleTransferredFiles,
      onFileDrop,
      onDrop,
      intl,
      resetSendClickGuard,
    ],
  );

  // file tree 拖进编辑框时走的是 mention 插入，不是附件上传。
  // 这里单独使用 workspace file 文案，并从拖拽开始事件就点亮可投放状态，避免必须 over 到输入框才有反馈。
  const isWorkspaceFileDropActive = workspaceFileDragging || internalDragging;
  const isExternalFileDropActive = externalFileDragging || isDraggingOver;
  const draggingOverlayHint = isWorkspaceFileDropActive
    ? workspaceFileDragHint
    : isExternalFileDropActive
      ? dragAttachmentHint
      : undefined;

  return (
    <form
      ref={formRef}
      onInputCapture={() => {
        userEditedSinceMount.current = true;
        sendClickGuard.reset();
      }}
      onSubmit={handleSubmit}
      onKeyDown={handleKeyDown}
      className={cn("relative", className)}
    >
      {triggerPanelContainer ? null : (
        <div
          ref={setInternalTriggerPanelContainer}
          className="absolute inset-x-0 bottom-full z-20"
        />
      )}
      <ComposerSurface
        layout={surfaceLayout}
        placement={surfacePlacement}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={shellClassName}
        dragging={isWorkspaceFileDropActive || isExternalFileDropActive}
        overlay={
          draggingOverlayHint ? (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-[inherit] bg-accent/55 backdrop-blur-sm">
              <div className="flex items-center gap-2 rounded-full border border-border bg-accent px-4 py-2 text-ui-base text-foreground shadow-sm">
                <Hand className="size-4 text-foreground" />
                <span>{draggingOverlayHint}</span>
              </div>
            </div>
          ) : null
        }

        context={
          <>
            {topContent}
            {submitBlockedReason && (
              <p
                id={submitDescriptionId}
                className={
                  blockedSubmitMessage
                    ? "text-ui-sm text-foreground-subtle"
                    : "composer-submit-feedback"
                }
                role="status"
              >
                {submitBlockedReason}
              </p>
            )}
            {dropError && (
              <FeedbackNotice tone="error" message={dropError} onDismiss={() => setDropError("")} />
            )}
          </>
        }
        editor={
          <LexicalChatInput
            touchInput={touchInput}
            placeholder={placeholder}
            hidePlaceholder={hasDraftContent}
            nextPrompt={nextPrompt}
            disabled={disabled}
            submitDisabled={submitDisabled || submitPending || pendingReferences > 0}
            allowSubmitWhenEmpty={allowSubmitWhenEmpty}
            enterSubmits={enterSubmits}
            onSubmit={handleEditorSubmit}
            onBlockedSubmit={
              guardPendingSubmit
                ? "prevent"
                : blockedSubmitMessage && !submitPending && !pendingReferences && !submitting
                  ? () => setBlockedAttempt(true)
                  : undefined
            }
            onModifiedSubmit={
              onModifiedSubmit
                ? (value) => (submissionBlocked() ? false : onModifiedSubmit(value))
                : undefined
            }
            onChange={handleTextChange}
            onFocus={onFocus}
            triggerPanelContainer={resolvedTriggerPanelContainer}
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            taskId={taskId}
            skillCatalogSessionId={skillCatalogSessionId}
            inputTestId={inputTestId}
            editorApiRef={resolvedInputApiRef}
            promptHistory={promptHistory}
            onRecallQueued={onRecallQueued}
            compactPlaceholder={compactPlaceholder}
            onWhiteboardMentionSelected={onWhiteboardMentionSelected}
            onPaste={handlePaste}
            excludedSlashCommandNames={excludedSlashCommandNames}
            appSlashCommands={appSlashCommands}
            composerCatalog={composerCatalog}
            pluginMentionCatalog={pluginMentionCatalog}
            workspaceFiles={workspaceFiles}
            enableMentionPanel={enableMentionPanel}
          />
        }
        toolbar={
          <ComposerToolbar
            ref={toolbarRef}
            onMouseDown={(event) => {
              if (
                event.button === 0 &&
                event.target instanceof Element &&
                (event.target === event.currentTarget ||
                  event.target.closest("button") ||
                  event.target.matches(
                    "[data-composer-leading-actions], [data-composer-leading-content], [data-composer-trailing-actions], .composer-model-controls",
                  ))
              ) {
                event.preventDefault();
              }
            }}
            onClickCapture={sendClickGuard.onClickCapture}
            leading={
              <>
                {composerCatalog ? (
                  <ComposerCatalogTrigger
                    catalog={composerCatalog}
                    anchor={resolvedTriggerPanelContainer}
                    disabled={disabled}
                    onOpen={() => {
                      catalogSelection.current = resolvedInputApiRef.current?.getEditorState();
                    }}
                    onChoose={(entry) => {
                      if (entry.mention)
                        resolvedInputApiRef.current?.insertMention(
                          entry.mention,
                          catalogSelection.current,
                        );
                      entry.run();
                    }}
                    onClose={() => {
                      catalogSelection.current = undefined;
                      resolvedInputApiRef.current?.focus();
                    }}
                  />
                ) : hasActionMenu ? (
                  <ChatPromptActionMenu
                    actionMenuTitle={actionMenuTitle}
                    excludedSlashCommandNames={excludedSlashCommandNames}
                    attachmentAction={attachmentAction}
                    actions={menuActions}
                    disabled={disabled}
                    disabledReason={disabledReason}
                    inputApiRef={resolvedInputApiRef}
                    workspacePath={workspacePath}
                    workspaceIdentity={workspaceIdentity}
                    sessionId={taskId}
                    container={resolvedTriggerPanelContainer}
                    showPlugins={enableMentionPanel !== false}
                  />
                ) : null}
                {/* 权限/模式选择曾作为 leadingActions 先于动作菜单渲染，导致常驻顺序与产品规范相反。*/}
                {leadingActions}
                {onModeSwitchContainerChange ? (
                  <span ref={onModeSwitchContainerChange} className="flex shrink-0 items-center" />
                ) : null}
              </>
            }
            trailing={
              <>
                {onCancel && cancelLabel ? (
                  <ControlHintTooltip title={cancelLabel} shortcut="Esc">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-lg"
                      onClick={onCancel}
                      disabled={submitting}
                      data-testid={cancelTestId}
                      aria-label={cancelLabel}
                    >
                      <XIcon className="size-4" />
                      <span className="sr-only">{cancelLabel}</span>
                    </Button>
                  </ControlHintTooltip>
                ) : null}
                {betweenCancelAndSubmitAction}
                {submitControl ?? (
                  <ControlHintTooltip
                    title={submitBlockedReason ?? submitLabel}
                    shortcut={
                      submitBlockedReason ? undefined : enterSubmits ? "Enter" : "⌘/Ctrl+Enter"
                    }
                  >
                    <span className="inline-flex">
                      <ComposerActionButton
                        type="submit"
                        mode="send"
                        size="icon"
                        disabled={submitDisabled || pendingReferences > 0}
                        aria-disabled={submitPending || undefined}
                        data-testid={submitTestId ?? TID_CHAT_SEND_BUTTON}
                        aria-label={submitLabel}
                        aria-describedby={submitBlockedReason ? submitDescriptionId : undefined}
                      >
                        <SendMessageIcon className="size-5" />
                        <span className="sr-only">{submitLabel}</span>
                      </ComposerActionButton>
                    </span>
                  </ControlHintTooltip>
                )}
              </>
            }
          />
        }
      />
    </form>
  );
}
