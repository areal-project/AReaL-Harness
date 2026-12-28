import { snapShotCommandEntries } from "../snapshots/shortcut.js";
import { useSnapShotCapture } from "../snapshots/captureContext.js";
import { planModeOptions } from "../permissions.js";
import { ArchiveChatIcon, SideChatIcon } from "../interfaceIcons.js";
import { composerFeatureEntries } from "../composerFeatures.js";
import type { ComposerCatalogEntry } from "../prompt-editor/ComposerCatalog.js";
import { conversationReferenceEntries } from "../ConversationReferences.js";
import type { ComposerContext, ComposerActions } from "./types.js";
import type { ComposerSession } from "./useComposerSession.js";

export function useComposerCatalog(
  context: ComposerContext,
  session: ComposerSession,
  commands: ComposerActions,
) {
  const { thread, onPanel, onSide, conversationReferences = [] } = context;
  const { readOnly, t, disabled, queueEditor, running, config, draft } = session;
  const isSide = thread.conversation?.kind === "side";
  const { configure, runManualCompaction } = commands;
  const referenceEntries = conversationReferenceEntries(
    conversationReferences,
    t("chat.composer.conversationReference"),
  );
  const snapshotCapture = useSnapShotCapture();
  const catalogActions: ComposerCatalogEntry[] = [
    ...(!readOnly &&
    onSide &&
    !draft.input.files.length &&
    !session.sideContextCount &&
    !isSide &&
    !session.taskManagement &&
    !matchMedia("(max-width: 640px)").matches
      ? // /btw 是 /side 的别名，菜单只列一项，输入 /btw 仍可搜到并照常解析。
        ["side"].map((name) => ({
          value: name,
          label: `/${name}`,
          keywords: ["btw", t("chat.side.title"), t("chat.side.btw")],
          description: t("chat.side.newDescription"),
          icon: <SideChatIcon />,
          group: "commands" as const,
          preserveInputUntilAccepted: true,
          disabled: disabled || !!queueEditor.edit,
          run: async () => {
            try {
              await onSide("");
            } catch (cause) {
              session.showDeliveryNotice(cause);
              throw cause;
            }
          },
        }))
      : []),
    ...snapShotCommandEntries(snapshotCapture, t, (message) =>
      session.setDeliveryNotice(message ? { message } : null),
    ),
    ...composerFeatureEntries(t, {
      upload: { run: () => draft.upload.current?.click() },
      files: { run: () => onPanel("files") },
      plan: {
        active: session.planActive,
        disabled:
          disabled ||
          !!session.cold.local ||
          session.taskManagement ||
          !!running ||
          !config ||
          config.profile?.readOnly === true,
        run: () => {
          void configure({ options: planModeOptions(!session.planActive, config?.options) });
        },
      },
      goal:
        !readOnly && !isSide && !thread.goals?.goal
          ? {
              active: draft.creatingGoal,
              disabled: disabled || session.taskManagement || !!running || !!thread.parentThreadId,
              run: () => draft.changeGoalMode(!draft.goalMode),
            }
          : undefined,
    }),
    {
      value: "compact",
      label: "压缩",
      description: "压缩当前上下文",
      icon: <ArchiveChatIcon />,
      group: "features",
      disabled:
        disabled ||
        readOnly ||
        !!running ||
        session.compacting ||
        thread.goals?.goal?.status === "active",
      run: () => {
        void runManualCompaction();
      },
    },
  ];
  return {
    pluginMentionCatalog: {
      ...session.plugins.catalog,
      entries: [...(queueEditor.edit ? [] : session.plugins.catalog.entries), ...referenceEntries],
      searchLabel: t("chat.composer.searchReferences"),
      label: t("chat.composer.references"),
      appGroupLabel: session.plugins.catalog.label,
    },
    composerCatalog: {
      ...session.skills.catalog,
      entries: [
        ...catalogActions.filter((entry) => !readOnly || entry.value !== "plan"),
        ...referenceEntries,
        ...session.skills.catalog.entries,
      ].map((entry) => ({
        ...entry,
        disabled:
          entry.disabled ||
          (!!queueEditor.edit &&
            entry.group !== "conversations" &&
            !["upload", "files"].includes(entry.value)),
      })),
    },
  };
}
