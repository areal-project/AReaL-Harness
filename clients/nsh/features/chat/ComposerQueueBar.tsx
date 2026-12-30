import { tr } from "../../shared/i18n";
import { Text, View, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import {
  ArrowDown,
  ArrowUp,
  Check,
  CornerDownLeft,
  Pause,
  Pencil,
  Play,
  Trash2,
  X,
} from "nsh-icon-lucide";
import { Badge, Button, Card, CardContent, Input, Tooltip } from "nsh-longbridge";
import { iconClassFor } from "../../ui-kit/design";
import { elevationLadder, hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { Edit, Queue } from "./composer/controller";
import type { OutgoingDraft } from "../../../client-ts/src/composer-session/index.ts";
import {
  canInlineEditQueueItem,
  queueItemHasAttachments,
  queueItemPreviewText,
  queueItemEditText,
} from "./composer/uiHelpers";

/**
 * 输入栏上方排队管理栏（1:1 对齐 Electron ComposerQueue）：
 * - 上移 / 下移重排严格传完整 pending ID 全排列；
 * - 行内编辑严格禁止覆写含附件或截断条目；
 * - 支持立即引导（steer）、删除与暂停/继续队列。
 */
export function ComposerQueueBar(props: {
  queue: () => Queue | undefined;
  runningTurnId: () => string | undefined;
  disabled?: () => boolean;
  /** `#424` 融合模式：直接内嵌于 `composer.card` 顶部并由 0.5pt 细线分隔，避免双外框堆叠。 */
  fused?: boolean;
  onEdit: (edit: Edit) => Promise<boolean> | void;
  localRows?: () => readonly OutgoingDraft[];
  onRetry?: (id: string) => void;
  onRemove?: (id: string) => void;
}) {
  const editingId = signal<string | null>(null);
  const editingRevision = signal<number | undefined>(undefined);
  const editDraft = signal("");

  const startEdit = (id: string, text: string, revision: number) => {
    editingId.set(id);
    editingRevision.set(revision);
    editDraft.set(text);
  };

  const cancelEdit = () => {
    editingId.set(null);
    editingRevision.set(undefined);
    editDraft.set("");
  };

  return () => {
    const q = props.queue();
    const local = props.localRows?.() ?? [];
    if (!q?.items.some(item => item.status === "pending")) {
      if (!local.length) return null;
      return <View testID="composer.queueBar" class="px-3 py-2 border-b border-border">
        <LocalRows rows={local} onRetry={props.onRetry} onRemove={props.onRemove} />
      </View>;
    }
    const pending = q.items.filter(item => item.status === "pending");
    const scheme = colorScheme();
    const palette = surfacePalette(scheme);
    const ladder = elevationLadder(scheme);
    const line = hairlineTokens(scheme);
    const turnId = props.runningTurnId();
    const locked = Boolean(props.disabled?.());
    const reorderDisabled = locked || q.complete === false || pending.length < 2;
    const currentEditing = editingId();

    const inner = (
      <View
        style={{
          paddingLeft: props.fused ? 12 : tokens.spacing.xs,
          paddingRight: props.fused ? 10 : tokens.spacing.xs,
          paddingTop: props.fused ? 8 : tokens.spacing.xs,
          paddingBottom: props.fused ? 8 : tokens.spacing.xs,
          gap: 5,
        }}
      >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingLeft: 6,
              paddingRight: 2,
              gap: tokens.spacing.xs,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text
                style={{
                  fontSize: tokens.typography.meta,
                  fontWeight: "600",
                  color: palette.text,
                }}
              >
                {tr("Queued ({0})", pending.length)}
              </Text>
              {q.paused ? (
                <Badge variant="warning" testID="composer.queue.pausedBadge">
                  {tr("Paused")}
                </Badge>
              ) : null}
              {q.complete === false ? (
                <Badge variant="outline">
                  {tr("Partial list")}
                </Badge>
              ) : null}
            </View>

            <Button
              variant="outline"
              size="xs"
              testID="composer.queue.pauseToggle"
              disabled={locked}
              onPress={() => props.onEdit({ kind: q.paused ? "resume" : "pause" })}
            >
              <Icon
                icon={q.paused ? Play : Pause}
                size={12}
                class={iconClassFor(scheme, "default")}
              />
              {q.paused ? tr("Resume") : tr("Pause")}
            </Button>
          </View>

          <LocalRows rows={local} onRetry={props.onRetry} onRemove={props.onRemove} />
          <View style={{ gap: 4 }}>
            {pending.map((item, idx) => {
              const preview = queueItemPreviewText(item);
              const editable = canInlineEditQueueItem(item);
              const isEditing = currentEditing === item.id;
              const swapWith = (targetIdx: number) => {
                const ids = pending.map((entry) => entry.id);
                const tmp = ids[idx];
                ids[idx] = ids[targetIdx];
                ids[targetIdx] = tmp;
                props.onEdit({ kind: "reorder", ids });
              };

              return (
                <View
                  testID={`composer.queue.item.${item.id}`}
                  style={{
                    paddingLeft: 8,
                    paddingRight: 4,
                    paddingTop: 4,
                    paddingBottom: 4,
                    borderRadius: tokens.radius.sm,
                    borderCurve: "continuous",
                    borderWidth: line.width,
                    borderColor: line.resting,
                    backgroundColor: props.fused ? ladder.L2 : palette.surfaceElevated,
                    gap: 6,
                  }}
                >
                  {isEditing ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <View style={{ flex: 1 }}>
                        <Input
                          testID={`composer.queue.editInput.${item.id}`}
                          size="sm"
                          autoFocus
                          accessibilityLabel={tr("Edit queued message")}
                          value={editDraft()}
                          onChange={(e) => editDraft.set(e.value)}
                          onKeyPress={(e) => {
                            if (e.key === "Escape") cancelEdit();
                          }}
                          onSubmit={() => {
                            const nextText = editDraft();
                            if (locked || !nextText.trim()) return;
                            const frozenRev = editingRevision();
                            void Promise.resolve(
                              props.onEdit({
                                kind: "edit",
                                id: item.id,
                                text: nextText,
                                expectedRevision: frozenRev,
                              }),
                            ).then((ok) => {
                              if (ok !== false) cancelEdit();
                            });
                          }}
                        />
                      </View>
                      <Button
                        variant="default"
                        size="xs"
                        testID={`composer.queue.editSave.${item.id}`}
                        disabled={locked || !editDraft().trim()}
                        onPress={() => {
                          const nextText = editDraft();
                          if (!nextText.trim()) return;
                          const frozenRev = editingRevision();
                          void Promise.resolve(
                            props.onEdit({
                              kind: "edit",
                              id: item.id,
                              text: nextText,
                              expectedRevision: frozenRev,
                            }),
                          ).then((ok) => {
                            // 仅确认保存成功后退出编辑态；版本冲突时保留用户编辑文本不覆盖。
                            if (ok !== false) cancelEdit();
                          });
                        }}
                      >
                        <Icon icon={Check} size={12} class={iconClassFor(scheme, "inverted")} />
                        {tr("Save")}
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        iconOnly
                        accessibilityLabel={tr("Cancel edit")}
                        onPress={cancelEdit}
                      >
                        <Icon icon={X} size={12} class={iconClassFor(scheme, "muted")} />
                      </Button>
                    </View>
                  ) : (
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                      }}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 6,
                          flex: 1,
                        }}
                      >
                        <Badge variant="outline">
                          {String(idx + 1)}
                        </Badge>
                        <Text
                          style={{
                            flex: 1,
                            fontSize: tokens.typography.meta,
                            color: palette.text,
                            numberOfLines: 2,
                            textOverflow: "ellipsis",
                          }}
                        >
                          {preview}
                        </Text>
                        {queueItemHasAttachments(item) ? (
                          <Badge variant="secondary">
                            {tr("Attachment")}
                          </Badge>
                        ) : null}
                        {item.truncated ? (
                          <Badge variant="warning">
                            {tr("Truncated")}
                          </Badge>
                        ) : null}
                      </View>

                      <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
                        <Button
                          variant="ghost"
                          size="xs"
                          iconOnly
                          testID={`composer.queue.up.${item.id}`}
                          accessibilityLabel={tr("Move up")}
                          disabled={reorderDisabled || idx === 0}
                          onPress={() => swapWith(idx - 1)}
                        >
                          <Icon icon={ArrowUp} size={12} class={iconClassFor(scheme, "muted")} />
                        </Button>
                        <Button
                          variant="ghost"
                          size="xs"
                          iconOnly
                          testID={`composer.queue.down.${item.id}`}
                          accessibilityLabel={tr("Move down")}
                          disabled={reorderDisabled || idx === pending.length - 1}
                          onPress={() => swapWith(idx + 1)}
                        >
                          <Icon
                            icon={ArrowDown}
                            size={12}
                            class={iconClassFor(scheme, "muted")}
                          />
                        </Button>
                        <Button
                          variant="ghost"
                          size="xs"
                          iconOnly
                          testID={`composer.queue.edit.${item.id}`}
                          accessibilityLabel={
                            editable ? tr("Edit queued message") : tr("Cannot edit attachments or truncated item")
                          }
                          tooltip={
                            <Tooltip>
                              {editable
                                ? tr("Edit queued message")
                                : tr("Items with attachments or truncated text cannot be edited inline")}
                            </Tooltip>
                          }
                          disabled={locked || !editable}
                          onPress={() => startEdit(item.id, queueItemEditText(item), q.revision)}
                        >
                          <Icon icon={Pencil} size={12} class={iconClassFor(scheme, "muted")} />
                        </Button>
                        <Button
                          variant="ghost"
                          size="xs"
                          testID={`composer.queue.steer.${item.id}`}
                          disabled={locked}
                          tooltip={<Tooltip>{turnId ? tr("Steer current turn with this message now") : tr("Send now")}</Tooltip>}
                          onPress={() =>
                            props.onEdit(turnId ? { kind: "steer", id: item.id, turnId } : { kind: "sendNow", id: item.id })
                          }
                        >
                          <Icon
                            icon={CornerDownLeft}
                            size={12}
                            class={iconClassFor(scheme, "default")}
                          />
                          {turnId ? tr("Steer") : tr("Send now")}
                        </Button>
                        <Button
                          variant="ghost"
                          size="xs"
                          iconOnly
                          testID={`composer.queue.delete.${item.id}`}
                          accessibilityLabel={tr("Delete queued message")}
                          disabled={locked}
                          onPress={() => props.onEdit({ kind: "delete", id: item.id })}
                        >
                          <Icon icon={Trash2} size={12} class={iconClassFor(scheme, "muted")} />
                        </Button>
                      </View>
                    </View>
                  )}
                </View>
              );
            })}
          </View>
      </View>
    );

    if (props.fused) {
      return (
        <View
          testID="composer.queueBar"
          style={{
            backgroundColor: ladder.L1,
            borderBottomWidth: line.width,
            borderColor: line.resting,
          }}
        >
          {inner}
        </View>
      );
    }

    return (
      <Card
        testID="composer.queueBar"
        style={{
          backgroundColor: ladder.L1,
          borderColor: line.strong,
          borderWidth: line.width,
          borderRadius: tokens.radius.md,
          borderCurve: "continuous",
        }}
      >
        <CardContent style={{ padding: 0 }}>{inner}</CardContent>
      </Card>
    );
  };
}

function LocalRows(props: {
  rows: readonly OutgoingDraft[];
  onRetry?: (id: string) => void;
  onRemove?: (id: string) => void;
}) {
  if (!props.rows.length) return null;
  const labels = {
    failed: tr("Failed"), unknown: tr("Submission status unconfirmed"),
    queued: tr("Queued"), waiting: tr("Waiting"), active: tr("Sending…"),
  };
  return (
    <View testID="composer.localRows" class="gap-1">
      {props.rows.map(row => (
        <View testID={"composer.local." + row.status} class="flex-row items-center gap-2 px-2 py-1 rounded-sm bg-muted">
          <Badge variant={row.status === "failed" ? "warning" : "outline"}>{labels[row.status]}</Badge>
          <View class="flex-1">
            <Text class="truncate text-xs text-foreground">{row.text || tr("Attachment")}</Text>
            {row.status === "failed" && row.reason ? (
              <Text class="text-xs text-muted-foreground">{row.reason}</Text>
            ) : null}
          </View>
          {row.status === "failed" ? (
            <View class="flex-row gap-1">
              <Button variant="ghost" size="xs" onPress={() => props.onRetry?.(row.id)}>{tr("Retry")}</Button>
              <Button variant="ghost" size="xs" onPress={() => props.onRemove?.(row.id)}>{tr("Remove")}</Button>
            </View>
          ) : null}
        </View>
      ))}
    </View>
  );
}
