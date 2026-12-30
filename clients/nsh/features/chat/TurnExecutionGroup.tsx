import type { PreviewCache } from "./previewCache";
import { tr } from "../../shared/i18n";
import { Text, View, colorScheme } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "nsh-icon";
import { ChevronDown, ChevronRight, FileDiff, Search, SquareTerminal, Wrench } from "nsh-icon-lucide";
import { iconClassFor } from "../../ui-kit/design";
import { executionGroupHeading, type KeyedStore } from "./chatFormat";
import type { CopyFeedbackState } from "./copy";
import type { fetchHostWorkspaceMedia } from "./hostMedia";
import type { LightboxImage } from "./StreamImageModal";
import type { ExternalFileOps } from "../files/fileRouting";
import { toolEvent, type ExecutionGroup } from "./projection";
import { ToolEventCard, type ToolEventStores } from "./ToolEventCard";
import type { ExistingThreadWorkflow } from "./workflows";

export type TurnExecutionGroupProps = {
  turnId: string;
  group: ExecutionGroup;
  workflow: ExistingThreadWorkflow;
  expandedGroups: KeyedStore<boolean>;
  toolStores: ToolEventStores;
  copyFeedback?: CopyFeedbackState | null;
  onCopy?: (key: string, text: string) => void;
  onOpenFile?: (path: string, line?: number) => void;
  workspaceRoot?: string;
  onOpenImage?: (image: LightboxImage) => void;
  previewCache?: PreviewCache;
  expandedPreviews?: KeyedStore<boolean>;
  projectId?: string;
  threadId?: string;
  hostMediaLoader?: typeof fetchHostWorkspaceMedia;
  externalFileOps?: ExternalFileOps;
};

function groupIcon(group: ExecutionGroup) {
  if (group.filesEdited > 0) return FileDiff;
  if (group.commandsRun > 0) return SquareTerminal;
  if (group.explored > 0) return Search;
  return Wrench;
}

/**
 * 连续工具执行折叠组（Option 1A）：
 * - 接入 Stage A `groupTurnExecutionItems(turn.items)`；
 * - 严格按 `${turnId}:${group.id}` 保留展开态（单元格复用与流式增量下不丢失）；
 * - 无边框摘要行 + 展开后的细竖线树，杜绝卡片套卡片嵌套。
 */
export function TurnExecutionGroup(props: TurnExecutionGroupProps) {
  const stateKey = () => `${props.turnId}:${props.group.id}`;

  return (
    <View testID={`execution.group.${props.group.id}`} class="w-full gap-0.5">
      {() => {
        const scheme = colorScheme();
        const expanded = Boolean(props.expandedGroups.get(stateKey()));
        const heading = executionGroupHeading(props.group);
        const icon = groupIcon(props.group);

        return (
          <>
            <BaseButton
              testID={`execution.group.toggle.${props.group.id}`}
              accessibilityLabel={expanded ? tr("Collapse tool group") : tr("Expand tool group")}
              accessibilityState={{ expanded }}
              class="w-full flex-row items-center justify-between gap-2 rounded-md px-2 py-1 hover:bg-muted/60 focus-visible:border focus-visible:border-ring"
              onPress={() => props.expandedGroups.set(stateKey(), !expanded)}
            >
              <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                <Icon icon={icon} size={14} class={iconClassFor(scheme, "muted")} />
                <Text class="flex-1 text-xs font-medium text-foreground truncate">
                  {heading}
                </Text>
              </View>
              <Icon
                icon={expanded ? ChevronDown : ChevronRight}
                size={13}
                class={expanded ? "text-muted-foreground" : "text-muted-foreground/40"}
              />
            </BaseButton>

            {expanded ? (
              <View
                testID={`execution.group.items.${props.group.id}`}
                class="ml-3 pl-2.5 border-l border-border gap-0.5"
              >
                {props.group.items.map((item) => {
                  if (item.type === "historyPageGap") {
                    return (
                      <Text class="px-2 py-0.5 text-[11px] text-muted-foreground">
                        {tr("Earlier steps omitted in paged history.")}
                      </Text>
                    );
                  }
                  const tool = toolEvent(item);
                  return (
                    <ToolEventCard
                      turnId={props.turnId}
                      tool={tool}
                      workflow={props.workflow}
                      stores={props.toolStores}
                      copyFeedback={props.copyFeedback}
                      onCopy={props.onCopy}
                      onOpenFile={props.onOpenFile}
                      workspaceRoot={props.workspaceRoot}
                      onOpenImage={props.onOpenImage}
                      previewCache={props.previewCache}
                      expandedPreviews={props.expandedPreviews}
                      projectId={props.projectId}
                      threadId={props.threadId}
                      hostMediaLoader={props.hostMediaLoader}
                      externalFileOps={props.externalFileOps}
                    />
                  );
                })}
              </View>
            ) : null}
          </>
        );
      }}
    </View>
  );
}
