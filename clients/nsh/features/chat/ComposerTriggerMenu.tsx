import { statusText, tr } from "../../shared/i18n";
import { Image, Overlay, Text, View, colorScheme, signal, type ViewRef } from "nsh";
import { Icon } from "nsh-icon";
import {
  Archive, FolderOpen, Lightbulb, MessageSquare, Paperclip, Search, Target,
  File,
  FileText,
  Folder,
  Image as ImageIcon,
  History,
  PlugZap,
  Sparkles,
  Terminal,
  TriangleAlert,
  X,
} from "nsh-icon-lucide";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  ScrollArea,
  Spinner,
} from "nsh-longbridge";
import { calmNoticeColors, iconClassFor } from "../../ui-kit/design";
import { useLayerEntry } from "../../ui-kit/layerStack";
import { floatingMaterialStyle } from "../../ui-kit/material";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { decodeBase64Chunks } from "./chatFormat";
import { missingAttachments, type Candidate, type triggerAt } from "./composer/catalog";
import {
  candidateErrorMessage,
  encodeBytesToBase64,
  pastedBlockSummary,
  type PastedBlock,
  type SelectedReferenceChip,
} from "./composer/uiHelpers";
import type { Attachment, Preview, Upload } from "./types";

function candidateIcon(kind: Candidate["kind"], dir?: boolean, id?: string) {
  switch (kind) {
    case "command":
      return id === "side" || id === "btw" ? MessageSquare : id === "upload" ? Paperclip
        : id === "files" ? FolderOpen : id === "plan" ? Lightbulb
        : id === "goal" ? Target : id === "compact" ? Archive : Terminal;
    case "skill":
      return Sparkles;
    case "plugin":
      return PlugZap;
    case "conversation":
      return History;
    case "file":
      return dir ? Folder : FileText;
  }
}

function triggerHeading(symbol: string): string {
  if (symbol === "/") return tr("Search features and Skills");
  if (symbol === "$") return tr("Skills");
  return tr("Files, plugins & threads");
}

/**
 * 输入卡上方紧贴式 `/` · `$` · `@` 原生候选面板：
 * - 完整展示过滤结果、键盘选中高亮、`truncated` 提示与插件/文件加载错误。
 */
export function ComposerCandidateMenu(props: {
  anchor?: () => ViewRef | undefined;
  width?: () => number;
  trigger: () => ReturnType<typeof triggerAt>;
  items: () => Candidate[];
  activeIndex: () => number;
  onHighlight: (index: number) => void;
  loading?: () => boolean;
  truncated?: () => boolean;
  noFiles?: () => boolean;
  errors?: () => string[];
  onRetry?: () => void;
  onSelect: (candidate: Candidate) => void;
  onClose: () => void;
}) {
  useLayerEntry({
    id: "composer.candidateMenu",
    kind: "popover",
    open: () => Boolean(props.trigger()),
    onDismiss: props.onClose,
  });

  return (
    <View style={props.anchor ? { position: "absolute" } : {}}>
      {() => {
        const trig = props.trigger();
        if (!trig) return null;
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const list = props.items();
        const active = props.activeIndex();
        const loading = Boolean(props.loading?.());
        const truncated = Boolean(props.truncated?.());
        const errors = props.errors?.() ?? [];
        const recentFirst = trig.symbol === "@" && list[0]?.kind === "conversation";

        const panel = (
          <Card
            testID="composer.candidateMenu"
            role="group"
            accessibilityLabel={triggerHeading(trig.symbol)}
            style={{
              ...floatingMaterialStyle(scheme),
              backgroundColor: palette.popoverBg,
              width: props.width?.() || "100%",
              borderRadius: tokens.radius.md,
            }}
          >
            <CardContent style={{ padding: tokens.spacing.xs, gap: 6 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingLeft: 6,
                  paddingRight: 2,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  {trig.symbol === "/" ? <Icon icon={Search} size={13} class={iconClassFor(scheme, "muted")} /> : (
                  <Badge variant="outline">
                    {trig.symbol}
                  </Badge>
                  )}
                  <Text
                    style={{
                      fontSize: tokens.typography.micro,
                      fontWeight: "600",
                      color: palette.muted,
                    }}
                  >
                    {recentFirst ? tr("Recent conversations") : triggerHeading(trig.symbol)}
                  </Text>
                  {loading ? <Spinner size="sm" /> : null}
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  {truncated ? (
                    <Badge variant="warning" testID="composer.candidateMenu.truncated">
                      {tr("Truncated · refine query")}
                    </Badge>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="xs"
                    testID="composer.candidateMenu.close"
                    accessibilityLabel={tr("Close suggestions")}
                    onPress={props.onClose}
                  >
                    Esc
                  </Button>
                </View>
              </View>

              {errors.length > 0 ? (
                <View
                  testID="composer.candidateMenu.errors"
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingLeft: 8,
                    paddingRight: 8,
                    paddingTop: 5,
                    paddingBottom: 5,
                    borderRadius: tokens.radius.sm,
                    backgroundColor: calmNoticeColors(scheme).bg,
                    borderWidth: 1,
                    borderColor: calmNoticeColors(scheme).border,
                  }}
                >
                  <Icon icon={TriangleAlert} size={13} class={iconClassFor(scheme, "muted")} />
                  <Text style={{ flex: 1, fontSize: tokens.typography.micro, color: palette.muted }}>
                    {[...new Set(errors.map(candidateErrorMessage))].join(" · ")}
                  </Text>
                  {props.onRetry ? (
                    <Button variant="ghost" size="xs" testID="composer.candidateMenu.retry" onPress={props.onRetry}>
                      {tr("Retry")}
                    </Button>
                  ) : null}
                </View>
              ) : null}

              {list.length === 0 && !loading && errors.length ? null : list.length === 0 ? (
                <Text
                  testID="composer.candidateMenu.empty"
                  style={{
                    fontSize: tokens.typography.meta,
                    color: palette.muted,
                    padding: 8,
                  }}
                >
                  {loading ? tr("Searching…") : tr("No matches for \"{0}{1}\"", trig.symbol, trig.query)}
                </Text>
              ) : (
                <ScrollArea style={{ maxHeight: 304 }}>
                  <View style={{ gap: 2 }}>
                    {list.map((item, idx) => {
                      const isActive = idx === active;
                      const ItemIcon = candidateIcon(item.kind, item.dir, item.id);
                      const detail = item.kind === "conversation" ? tr("Read this conversation on demand") : item.description ? statusText(item.description) : undefined;
                      return (
                        <View>
                          {trig.symbol === "/" && item.kind === "skill" && list[idx - 1]?.kind !== "skill" ? (
                            <Text testID="composer.candidate.skillsHeading" role="header"
                              style={{ padding: tokens.spacing.sm, fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                              {tr("Skills")}
                            </Text>
                          ) : null}
                          <Button
                            accessibilityState={{ selected: isActive }}
                            onMouseEnter={() => props.onHighlight(idx)}
                            variant={isActive ? "secondary" : "ghost"}
                            size="sm"
                            testID={`composer.candidate.${item.kind}.${item.id}`}
                            accessibilityLabel={item.label.replace(/\s+/g, " ")}
                            onPress={() => props.onSelect(item)}
                            style={{
                              width: "100%", height: 32, overflow: "hidden",
                              justifyContent: "space-between",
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
                              <Icon
                                icon={ItemIcon}
                                size={13}
                                class={iconClassFor(scheme, isActive ? "default" : "muted")}
                              />
                              <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
                                <Text
                                  style={{
                                    flexShrink: 1, maxWidth: detail ? "50%" : "100%",
                                    minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis",
                                    fontSize: tokens.typography.meta,
                                    fontWeight: isActive ? "600" : "400",
                                    color: palette.text,
                                  }}
                                >
                                  {item.kind === "command" ? `/${item.label}` : item.label.replace(/\s+/g, " ")}
                                </Text>
                                {detail ? (
                                  <Text
                                    style={{
                                      flex: 1, minWidth: 0,
                                      fontSize: tokens.typography.micro,
                                      color: palette.muted,
                                      numberOfLines: 1,
                                      textOverflow: "ellipsis",
                                    }}
                                  >
                                    {detail.replace(/\s+/g, " ")}
                                  </Text>
                                ) : null}
                              </View>
                            </View>
                          </Button>
                        </View>
                      );
                    })}
                    {trig.symbol === "@" && props.noFiles?.() && !loading ? (
                      <View style={{ padding: 8, gap: 6 }}>
                        <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>{tr("File")}</Text>
                        <Text testID="composer.candidateMenu.noFiles"
                          style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                          {tr("No files found. Continue typing a file name or relative path.")}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                </ScrollArea>
              )}
            </CardContent>
          </Card>
        );
        const anchor = props.anchor?.();
        if (!anchor) return props.anchor ? null : panel;
        return (
          <Overlay anchor={anchor} placement="top" align="start" offset={8} margin={12}
            onPressOutside={props.onClose} onCancel={props.onClose}>
            {panel}
          </Overlay>
        );
      }}
    </View>
  );
}

/**
 * 输入卡顶部芯片条：
 * - 引用芯片（保留 `id` / `revision` / `kind`）；
 * - 长文本粘贴卡片（支持无损“展开到文本框”）；
 * - 附件与本地待上传图片（带图片预览展开）；
 * - 草稿缺失附件显式提示 `re-attach`。
 */
export type ComposerChipStripActions = {
  onRemoveChip: (key: string) => void;
  onExpandPasted: (id: string) => void;
  onRemovePasted: (id: string) => void;
  onRemoveAttachment: (index: number) => void;
  onRemoveUpload?: (index: number) => void;
  onReattach: () => void;
  onLoadImagePreview?: (attachment: Attachment) => Promise<Preview>;
};

export function ComposerChipStrip(props: {
  chips: () => SelectedReferenceChip[];
  pastedBlocks: () => PastedBlock[];
  attachments: () => Attachment[];
  pendingUploads?: () => Upload[];
  actions: ComposerChipStripActions;
}) {
  const openPreviewUri = signal<string | null>(null);
  const previewCache = signal<Record<string, { loading?: boolean; error?: string; dataUri?: string }>>(
    {},
  );

  const toggleImagePreview = (att: Attachment) => {
    if (openPreviewUri() === att.url) {
      openPreviewUri.set(null);
      return;
    }
    openPreviewUri.set(att.url);
    const cached = previewCache()[att.url];
    if (cached?.dataUri || cached?.loading || !props.actions.onLoadImagePreview) return;
    previewCache.set({ ...previewCache(), [att.url]: { loading: true } });
    void props.actions
      .onLoadImagePreview(att)
      .then((res) => {
        // 逐片解码再合并为单一无内部填充的 base64，确保多片图片原生预览零损坏。
        const mergedBytes = decodeBase64Chunks(res.chunks);
        const mergedB64 = encodeBytesToBase64(mergedBytes);
        previewCache.set({
          ...previewCache(),
          [att.url]: { dataUri: `data:${res.mimeType};base64,${mergedB64}` },
        });
      })
      .catch((e) => {
        previewCache.set({
          ...previewCache(),
          [att.url]: { error: e instanceof Error ? e.message : String(e) },
        });
      });
  };

  return (
    <View>
      {() => {
        const chips = props.chips();
        const blocks = props.pastedBlocks();
        const files = props.attachments();
        const uploads = props.pendingUploads?.() ?? [];
        const missing = missingAttachments(files);
        if (
          chips.length === 0 &&
          blocks.length === 0 &&
          files.length === 0 &&
          uploads.length === 0 &&
          missing.length === 0
        )
          return null;

        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const activePreview = openPreviewUri();

        return (
          <View testID="composer.chipStrip" style={{ gap: 6 }}>
            {missing.length > 0 ? (
              <Alert variant="warning" testID="composer.missingAttachments">
                <AlertTitle>{tr("Missing attachments in draft")}</AlertTitle>
                <AlertDescription>
                  {missing.map((m) => m.name ?? tr("Unnamed file")).join(", ")} {tr("must be re-attached before sending.")}</AlertDescription>
                <AlertAction>
                  <Button
                    variant="outline"
                    size="xs"
                    testID="composer.reattach"
                    onPress={props.actions.onReattach}
                  >
                    {tr("Re-attach")}
                  </Button>
                </AlertAction>
              </Alert>
            ) : null}

            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {chips.map((chip) => (
                <View
                  testID={`composer.refChip.${chip.kind}.${chip.id}`}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingLeft: 8,
                    paddingRight: 4,
                    paddingTop: 3,
                    paddingBottom: 3,
                    borderRadius: tokens.radius.sm,
                    borderWidth: 1,
                    borderColor: palette.borderStrong,
                    backgroundColor: palette.surface,
                  }}
                >
                  <Text style={{ fontSize: tokens.typography.micro, color: palette.text }}>
                    {`${chip.kind === "skill" ? "$" : "@"}${chip.label}`}
                  </Text>
                  {chip.revision ? (
                    <Badge variant="outline">
                      {chip.revision.slice(0, 7)}
                    </Badge>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="xs"
                    iconOnly
                    accessibilityLabel={tr("Remove {0}", chip.label)}
                    onPress={() => props.actions.onRemoveChip(chip.key)}
                  >
                    <Icon icon={X} size={11} class={iconClassFor(scheme, "muted")} />
                  </Button>
                </View>
              ))}

              {blocks.map((block, idx) => (
                <View
                  testID={`composer.pastedChip.${idx}`}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingLeft: 8,
                    paddingRight: 4,
                    paddingTop: 3,
                    paddingBottom: 3,
                    borderRadius: tokens.radius.sm,
                    borderWidth: 1,
                    borderColor: palette.borderStrong,
                    backgroundColor: palette.surface,
                  }}
                >
                  <Icon icon={FileText} size={12} class={iconClassFor(scheme, "muted")} />
                  <Text style={{ fontSize: tokens.typography.micro, color: palette.text }}>
                    {pastedBlockSummary(block)}
                  </Text>
                  <Button
                    variant="outline"
                    size="xs"
                    testID={`composer.pastedExpand.${idx}`}
                    onPress={() => props.actions.onExpandPasted(block.id)}
                  >
                    {tr("Expand")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    iconOnly
                    accessibilityLabel={tr("Remove pasted text")}
                    onPress={() => props.actions.onRemovePasted(block.id)}
                  >
                    <Icon icon={X} size={11} class={iconClassFor(scheme, "muted")} />
                  </Button>
                </View>
              ))}

              {files.map((file, idx) => {
                const isImage = file.type === "image" || file.mimeType.startsWith("image/");
                const isBroken = missingAttachments([file]).length > 0;
                return (
                  <View
                    testID={`composer.attachment.${idx}`}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingLeft: 8,
                      paddingRight: 4,
                      paddingTop: 3,
                      paddingBottom: 3,
                      borderRadius: tokens.radius.sm,
                      borderWidth: 1,
                      borderColor: isBroken ? palette.warningText : palette.borderStrong,
                      backgroundColor: palette.surface,
                    }}
                  >
                    <Icon
                      icon={isImage ? ImageIcon : File}
                      size={12}
                      class={iconClassFor(scheme, "muted")}
                    />
                    <Text style={{ fontSize: tokens.typography.micro, color: palette.text }}>
                      {file.name}
                    </Text>
                    {isImage && !isBroken && props.actions.onLoadImagePreview ? (
                      <Button
                        variant="ghost"
                        size="xs"
                        testID={`composer.attachment.preview.${idx}`}
                        onPress={() => toggleImagePreview(file)}
                      >
                        {activePreview === file.url ? tr("Hide") : tr("Preview")}
                      </Button>
                    ) : null}
                    <Button
                      variant="ghost"
                      size="xs"
                      iconOnly
                      accessibilityLabel={tr("Remove {0}", file.name)}
                      onPress={() => props.actions.onRemoveAttachment(idx)}
                    >
                      <Icon icon={X} size={11} class={iconClassFor(scheme, "muted")} />
                    </Button>
                  </View>
                );
              })}

              {uploads.map((up, idx) => {
                const isImage = up.type === "image" || up.mimeType.startsWith("image/");
                let dataUri: string | null = null;
                if (isImage && up.chunks.length > 0) {
                  try {
                    const merged = decodeBase64Chunks(up.chunks);
                    dataUri = `data:${up.mimeType};base64,${encodeBytesToBase64(merged)}`;
                  } catch {
                    dataUri = null;
                  }
                }
                return (
                  <View
                    testID={`composer.upload.${idx}`}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingLeft: 6,
                      paddingRight: 4,
                      paddingTop: 3,
                      paddingBottom: 3,
                      borderRadius: tokens.radius.sm,
                      borderWidth: 1,
                      borderColor: palette.borderStrong,
                      backgroundColor: palette.surface,
                    }}
                  >
                    {dataUri ? (
                      <Image
                        src={dataUri}
                        style={{ width: 20, height: 20, borderRadius: 4 }}
                      />
                    ) : (
                      <Icon
                        icon={isImage ? ImageIcon : File}
                        size={12}
                        class={iconClassFor(scheme, "muted")}
                      />
                    )}
                    <Text style={{ fontSize: tokens.typography.micro, color: palette.text }}>
                      {up.name}
                    </Text>
                    <Button
                      variant="ghost"
                      size="xs"
                      iconOnly
                      accessibilityLabel={tr("Remove {0}", up.name)}
                      onPress={() => props.actions.onRemoveUpload?.(idx)}
                    >
                      <Icon icon={X} size={11} class={iconClassFor(scheme, "muted")} />
                    </Button>
                  </View>
                );
              })}
            </View>

            {activePreview ? (
              (() => {
                const entry = previewCache()[activePreview];
                if (!entry) return null;
                return (
                  <View
                    testID="composer.attachment.previewPanel"
                    style={{
                      padding: tokens.spacing.xs,
                      borderRadius: tokens.radius.sm,
                      borderWidth: 1,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      gap: 4,
                    }}
                  >
                    {entry.loading ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Spinner size="sm" />
                        <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                          {tr("Loading image preview…")}
                        </Text>
                      </View>
                    ) : entry.error ? (
                      <Text
                        style={{
                          fontSize: tokens.typography.micro,
                          color: palette.warningText,
                        }}
                      >
                        {statusText(entry.error)}
                      </Text>
                    ) : entry.dataUri ? (
                      <Image
                        src={entry.dataUri}
                        style={{ width: 120, height: 80, borderRadius: tokens.radius.sm }}
                      />
                    ) : null}
                  </View>
                );
              })()
            ) : null}
          </View>
        );
      }}
    </View>
  );
}
