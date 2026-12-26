import { statusText, tr } from "../../shared/i18n";
import { Scroll, Text, View, colorScheme } from "nsh";
import { Icon } from "nsh-icon";
import { Check, ChevronDown, ChevronRight, Copy, RefreshCw, Terminal } from "nsh-icon-lucide";
import { Alert, AlertAction, AlertDescription, AlertTitle, Badge, Button, Spinner } from "nsh-longbridge";
import { calmNoticeColors, iconClassFor } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { formatDurationMs, type KeyedStore } from "./chatFormat";
import type { CopyFeedbackState } from "./copy";
import type { LoadState } from "./decisions";
import {
  commandDetails,
  mergeCommandRecords,
  type CommandDetails,
  type ToolEvent,
} from "./projection";
import type { TimelineItem } from "./types";
import type { ExistingThreadWorkflow } from "./workflows";

export type CommandDetailsViewProps = {
  turnId: string;
  tool: ToolEvent;
  command: CommandDetails;
  workflow: ExistingThreadWorkflow;
  recordCache: KeyedStore<LoadState<TimelineItem>>;
  rawOpenStore: KeyedStore<boolean>;
  copyFeedback?: CopyFeedbackState | null;
  onCopy?: (key: string, text: string) => void;
};

/**
 * 终端命令工具详情视图：
 * - 保留 Stage A `commandDetails` 产出的 stdout/stderr 顺序、退出码、截断/未完成提示；
 * - 展示合并后的 `processRecords`，对其中的 `historyDeferred` 延迟记录显式调用
 *   `workflow.loadDetail(a => a.body(turnId, record), publish)` 并呈现 loading / error（含 code 与 message）。
 */
export function CommandDetailsView(props: CommandDetailsViewProps) {
  const rawKey = () => `${props.turnId}:${props.tool.callId}:raw`;
  const recordKey = (record: TimelineItem) => `${props.turnId}:proc:${record.id}`;

  const loadDeferredRecord = (record: TimelineItem) => {
    const key = recordKey(record);
    if (props.recordCache.peek(key)?.kind === "loading") return;
    void props.workflow.loadDetail(
      (actions) => actions.body(props.turnId, record),
      (state) => props.recordCache.set(key, state),
    );
  };

  const toggleRaw = () => {
    const next = !(props.rawOpenStore.peek(rawKey()) ?? false);
    props.rawOpenStore.set(rawKey(), next);
    if (next) {
      for (const record of props.command.processRecords) {
        if (record.type === "historyDeferred" && !props.recordCache.peek(recordKey(record))) {
          loadDeferredRecord(record);
        }
      }
    }
  };

  return (
    <View
      testID={`command.details.${props.tool.callId}`}
      style={{
        gap: tokens.spacing.sm,
        paddingTop: tokens.spacing.xs,
      }}
    >
      {() => {
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const notice = calmNoticeColors(scheme);
        const cmd = props.command;
        const feedback = props.copyFeedback;
        const cmdCopyKey = `cmd.${props.turnId}.${props.tool.callId}`;
        const outCopyKey = `out.${props.turnId}.${props.tool.callId}`;
        const cmdCopied = feedback?.key === cmdCopyKey && feedback.ok;
        const outCopied = feedback?.key === outCopyKey && feedback.ok;
        const duration = formatDurationMs(props.tool.durationMs);
        const readCount = cmd.processRecords.filter(
          (record) => (record.originalType ?? record.tool) === "read_process" || record.tool === "read_process",
        ).length;
        const rawExpanded = Boolean(props.rawOpenStore.get(rawKey()));

        // 若有已加载的延迟 processRecords，重新按成员顺序合并为完整命令视图。
        const mergedRecords = cmd.processRecords.map((record) => {
          if (record.type !== "historyDeferred") return record;
          const loaded = props.recordCache.get(recordKey(record));
          return loaded?.kind === "ready" ? loaded.value : record;
        });
        const hasLoadedOverride = mergedRecords.some((r, idx) => r !== cmd.processRecords[idx]);
        const effective = hasLoadedOverride
          ? commandDetails(mergeCommandRecords(mergedRecords))
          : cmd;

        const hasDeferredMember = cmd.processRecords.some((r) => r.type === "historyDeferred");

        return (
          <>
            {/* 命令行与元数据条 */}
            <View
              style={{
                borderRadius: tokens.radius.sm,
                borderWidth: 1,
                borderColor: palette.border,
                backgroundColor: palette.surface,
                padding: tokens.spacing.sm,
                gap: 6,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: tokens.spacing.xs,
                  flexWrap: "wrap",
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                  <Icon icon={Terminal} size={13} class={iconClassFor(scheme, "muted")} />
                  <Text
                    style={{
                      flex: 1,
                      fontSize: tokens.typography.meta,
                      fontWeight: "600",
                      color: palette.text,
                    }}
                  >
                    {effective.commandLine ? `$ ${effective.commandLine}` : props.tool.toolName}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  {effective.exitCode !== undefined ? (
                    <Badge variant={effective.exitCode === 0 ? "success" : "destructive"}>
                      {tr("exit {0}", effective.exitCode)}
                    </Badge>
                  ) : null}
                  {duration ? (
                    <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                      {duration}
                    </Text>
                  ) : null}
                  {effective.commandLine && props.onCopy ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      testID={`copy.${cmdCopyKey}`}
                      accessibilityLabel={tr("Copy command")}
                      onPress={() => props.onCopy?.(cmdCopyKey, effective.commandLine)}
                    >
                      <Icon
                        icon={cmdCopied ? Check : Copy}
                        size={12}
                        class={iconClassFor(scheme, "muted")}
                      />
                      {feedback?.key === cmdCopyKey ? statusText(feedback.label) : tr("Copy")}
                    </Button>
                  ) : null}
                </View>
              </View>

              {effective.cwd ? (
                <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                  {tr("cwd: {0}", effective.cwd)}
                </Text>
              ) : null}
            </View>

            {/* 输出区域（按 stdout/stderr 原始顺序合并，限高可滚） */}
            <View
              style={{
                borderRadius: tokens.radius.sm,
                borderWidth: 1,
                borderColor: palette.border,
                backgroundColor: palette.surfaceElevated,
                overflow: "hidden",
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingLeft: tokens.spacing.sm,
                  paddingRight: tokens.spacing.xs,
                  paddingTop: 4,
                  paddingBottom: 4,
                  borderBottomWidth: 1,
                  borderColor: palette.border,
                  backgroundColor: palette.surface,
                }}
              >
                <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                  {readCount > 0 ? tr("Output · {0} process reads merged", readCount) : tr("Output")}
                </Text>
                {effective.output && props.onCopy ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    testID={`copy.${outCopyKey}`}
                    accessibilityLabel={tr("Copy output")}
                    onPress={() => props.onCopy?.(outCopyKey, effective.output)}
                  >
                    <Icon
                      icon={outCopied ? Check : Copy}
                      size={12}
                      class={iconClassFor(scheme, "muted")}
                    />
                    {feedback?.key === outCopyKey ? statusText(feedback.label) : tr("Copy output")}
                  </Button>
                ) : null}
              </View>

              <Scroll style={{ maxHeight: 220 }}>
                <View style={{ padding: tokens.spacing.sm }}>
                  <Text
                    style={{
                      fontSize: tokens.typography.meta,
                      lineHeight: 18,
                      color: effective.output ? palette.text : palette.muted,
                    }}
                  >
                    {effective.output ||
                      (props.tool.status === "inProgress" ? tr("Waiting for output…") : tr("No text output"))}
                  </Text>
                </View>
              </Scroll>
            </View>

            {/* 截断或未完成显式提示 */}
            {effective.truncated || effective.pending ? (
              <View
                role="status"
                style={{
                  borderRadius: tokens.radius.sm,
                  borderWidth: 1,
                  borderColor: notice.border,
                  backgroundColor: notice.bg,
                  paddingLeft: tokens.spacing.sm,
                  paddingRight: tokens.spacing.sm,
                  paddingTop: 6,
                  paddingBottom: 6,
                  gap: 2,
                }}
              >
                {effective.truncated ? (
                  <Text style={{ fontSize: tokens.typography.micro, color: notice.text }}>
                    {tr("Output was truncated or incomplete.")}
                  </Text>
                ) : null}
                {effective.pending ? (
                  <Text style={{ fontSize: tokens.typography.micro, color: notice.text }}>
                    {tr("Output collection has not finished yet.")}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {/* 合并的 processRecords 二级折叠（含延迟项按需加载与显式错误态） */}
            {cmd.processRecords.length > 1 || hasDeferredMember ? (
              <View style={{ gap: 6 }}>
                <View style={{ flexDirection: "row", alignItems: "center" }}>
                  <Button
                    variant="ghost"
                    size="xs"
                    expandable
                    expanded={rawExpanded}
                    testID={`command.records.toggle.${props.tool.callId}`}
                    onPress={toggleRaw}
                  >
                    <Icon
                      icon={rawExpanded ? ChevronDown : ChevronRight}
                      size={13}
                      class={iconClassFor(scheme, "muted")}
                    />
                    {tr("Process records ({0})", cmd.processRecords.length)}
                  </Button>
                </View>

                {rawExpanded ? (
                  <View
                    style={{
                      borderRadius: tokens.radius.sm,
                      borderWidth: 1,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      padding: tokens.spacing.sm,
                      gap: tokens.spacing.xs,
                    }}
                  >
                    {cmd.processRecords.map((record, index) => {
                      const deferred = record.type === "historyDeferred";
                      const state = deferred ? props.recordCache.get(recordKey(record)) : undefined;
                      const resolved = state?.kind === "ready" ? state.value : record;
                      const label = `${index + 1}. ${resolved.tool ?? resolved.originalType ?? resolved.type} · ${resolved.status ?? tr("recorded")}`;

                      if (deferred && state?.kind === "loading") {
                        return (
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 6,
                              paddingTop: 2,
                              paddingBottom: 2,
                            }}
                          >
                            <Spinner size="xs" />
                            <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                              {tr("Loading record #{0}…", index + 1)}
                            </Text>
                          </View>
                        );
                      }

                      if (deferred && state?.kind === "error") {
                        return (
                          <Alert variant="destructive">
                            <AlertTitle>{tr("Record #{0} unavailable · {1}", index + 1, statusText(state.code))}</AlertTitle>
                            <AlertDescription>{statusText(state.message)}</AlertDescription>
                            <AlertAction>
                              <Button
                                variant="outline"
                                size="xs"
                                onPress={() => loadDeferredRecord(record)}
                              >
                                <Icon icon={RefreshCw} size={12} class={iconClassFor(scheme, "default")} />
                                {tr("Retry")}
                              </Button>
                            </AlertAction>
                          </Alert>
                        );
                      }

                      return (
                        <View
                          style={{
                            borderRadius: tokens.radius.sm,
                            borderWidth: 1,
                            borderColor: palette.border,
                            backgroundColor: palette.surfaceElevated,
                            padding: 6,
                            gap: 4,
                          }}
                        >
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 6,
                            }}
                          >
                            <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.text }}>
                              {label}
                            </Text>
                            {deferred && !state ? (
                              <Button
                                variant="outline"
                                size="xs"
                                onPress={() => loadDeferredRecord(record)}
                              >
                                {tr("Load record")}
                              </Button>
                            ) : null}
                          </View>
                          <Text
                            style={{
                              fontSize: tokens.typography.micro,
                              color: palette.muted,
                            }}
                          >
                            {JSON.stringify(
                              {
                                id: resolved.id,
                                tool: resolved.tool,
                                status: resolved.status,
                                execution: resolved.execution,
                                contentItems: resolved.contentItems,
                              },
                              null,
                              2,
                            )}
                          </Text>
                        </View>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            ) : null}
          </>
        );
      }}
    </View>
  );
}
