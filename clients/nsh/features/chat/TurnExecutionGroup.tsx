import { tr } from "../../shared/i18n";
import { Text, View, colorScheme } from "nsh";
import { Icon } from "nsh-icon";
import { ChevronDown, ChevronRight, FileDiff, Search, SquareTerminal, Wrench } from "nsh-icon-lucide";
import { Badge, Button } from "nsh-longbridge";
import { iconClassFor } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { executionGroupHeading, type KeyedStore } from "./chatFormat";
import type { CopyFeedbackState } from "./copy";
import type { LoadState } from "./decisions";
import type { fetchHostWorkspaceMedia } from "./hostMedia";
import type { LightboxImage } from "./StreamImageModal";
import type { ExternalFileOps } from "../files/fileRouting";
import { toolEvent, type ExecutionGroup } from "./projection";
import { ToolEventCard, type ToolEventStores } from "./ToolEventCard";
import type { Preview } from "./types";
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
  previewCache?: KeyedStore<LoadState<Preview>>;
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
 * 连续工具执行折叠组：
 * - 接入 Stage A `groupTurnExecutionItems(turn.items)`；
 * - 严格按 `${turnId}:${group.id}` 保留展开态（单元格复用与流式增量下不丢失）；
 * - 折叠态展示 `tools / filesEdited / explored / commandsRun` 聚合摘要。
 */
export function TurnExecutionGroup(props: TurnExecutionGroupProps) {
  const stateKey = () => `${props.turnId}:${props.group.id}`;

  return (
    <View testID={`execution.group.${props.group.id}`} style={{ width: "100%", gap: 6 }}>
      {() => {
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const expanded = Boolean(props.expandedGroups.get(stateKey()));
        const heading = executionGroupHeading(props.group);
        const icon = groupIcon(props.group);

        return (
          <>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: tokens.spacing.xs,
                borderRadius: tokens.radius.sm,
                borderWidth: 1,
                borderColor: expanded ? palette.borderStrong : palette.border,
                backgroundColor: palette.surface,
                paddingLeft: tokens.spacing.sm,
                paddingRight: tokens.spacing.xs,
                paddingTop: 5,
                paddingBottom: 5,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                <Icon icon={icon} size={14} class={iconClassFor(scheme, "muted")} />
                <Text
                  style={{
                    flex: 1,
                    fontSize: tokens.typography.meta,
                    fontWeight: "500",
                    color: palette.text,
                    numberOfLines: 1,
                    textOverflow: "ellipsis",
                  }}
                >
                  {heading}
                </Text>
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Badge variant="secondary">
                  {props.group.tools.length === 1
                    ? tr("1 tool")
                    : tr("{0} tools", props.group.tools.length)}
                </Badge>
                <Button
                  variant="ghost"
                  size="xs"
                  expandable
                  expanded={expanded}
                  testID={`execution.group.toggle.${props.group.id}`}
                  accessibilityLabel={expanded ? tr("Collapse tool group") : tr("Expand tool group")}
                  onPress={() => props.expandedGroups.set(stateKey(), !expanded)}
                >
                  <Icon
                    icon={expanded ? ChevronDown : ChevronRight}
                    size={13}
                    class={iconClassFor(scheme, "muted")}
                  />
                  {expanded ? tr("Hide") : tr("Expand")}
                </Button>
              </View>
            </View>

            {expanded ? (
              <View
                testID={`execution.group.items.${props.group.id}`}
                style={{
                  marginLeft: 10,
                  paddingLeft: 10,
                  borderLeftWidth: 2,
                  borderColor: palette.border,
                  gap: 6,
                }}
              >
                {props.group.items.map((item) => {
                  if (item.type === "historyPageGap") {
                    return (
                      <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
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
