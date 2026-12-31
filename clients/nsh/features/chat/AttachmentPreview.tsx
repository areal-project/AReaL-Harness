import type { ImageSize, LocalImage } from "../../../client-ts/src/composer-session/index.ts";
import { InlineImage } from "./UserBubble";
import type { PreviewCache } from "./previewCache";
import { statusText, tr } from "../../shared/i18n";
import { Image, Scroll, Text, View, WebView, colorScheme, effect, signal } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "nsh-icon";
import {
  ExternalLink,
  Eye,
  File,
  FolderOpen,
  Image as ImageIcon,
  Maximize2,
  Paperclip,
  RefreshCw,
  X,
} from "nsh-icon-lucide";
import { Alert, AlertAction, AlertDescription, AlertTitle, Badge, Button, Spinner } from "nsh-longbridge";
import { iconClassFor, l2CardStyle } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import {
  buildPdfPreviewHtml,
  normalizeWorkspacePath,
  openWorkspaceFileExternal,
  revealWorkspaceFileInFinder,
  type ExternalFileOps,
} from "../files/fileRouting";
import {
  formatBytes,
  isTextPreviewMime,
  previewToDataUrl,
  previewToUtf8Text,
  type KeyedStore,
} from "./chatFormat";
import { fetchHostWorkspaceMedia, inferHostMediaOperation } from "./hostMedia";
import { offlineWebView } from "./MermaidProvider";
import { StreamImageModal, type LightboxImage } from "./StreamImageModal";
import type { AttachmentView } from "./projection";
import type { Preview } from "./types";
import type { ExistingThreadWorkflow } from "./workflows";

export type AttachmentPreviewListProps = {
  imageSizes?: ReadonlyMap<string, ImageSize>;
  pendingImage?: (uri: string) => LocalImage | undefined;
  rowKey: string;
  items: readonly AttachmentView[];
  workflow: ExistingThreadWorkflow;
  previewCache: PreviewCache;
  expandedPreviews: KeyedStore<boolean>;
  variant: "user" | "agentMedia";
  /** 可选项目与线程身份，用于在仅有工作区路径时经现有 `POST /host/media` 读取图片/PDF。 */
  projectId?: string;
  threadId?: string;
  workspaceRoot?: string;
  onOpenImage?: (image: LightboxImage) => void;
  onOpenFile?: (path: string, line?: number) => void;
  hostMediaLoader?: typeof fetchHostWorkspaceMedia;
  externalFileOps?: ExternalFileOps;
};

/**
 * 用户附件与生成媒体预览组件：
 * - 图片附件自动懒加载并内联渲染缩略图（点击打开全屏可缩放灯箱），无需手动点击 Preview；
 * - 非图片附件（文本、PDF、二进制）提供按需展开、沙箱 PDF 预览与 Files/外部打开动作；
 * - 统一经 `workflow.loadDetail(a => a.preview(target), publish)` 或 `POST /host/media` 读取字节。
 */
export function AttachmentPreviewList(props: AttachmentPreviewListProps) {
  const imageDecodeErrors = signal<Record<string, string>>({});
  const localLightbox = signal<LightboxImage | null>(null);
  const actionErrors = signal<Record<string, string>>({});

  const keyFor = (att: AttachmentView, idx: number) =>
    JSON.stringify([props.rowKey, idx, att.preview ?? att.attachmentId ?? att.path]);

  const isImageAttachment = (att: AttachmentView): boolean =>
    att.type === "image" || (att.mimeType?.toLowerCase().startsWith("image/") ?? false);

  const workspacePathOf = (att: AttachmentView): string | undefined => {
    const candidate = att.path;
    if (!candidate || !candidate.trim()) return undefined;
    const normalized = normalizeWorkspacePath(candidate, props.workspaceRoot);
    return normalized.ok ? normalized.path : undefined;
  };

  const canHostMediaPreview = (att: AttachmentView): boolean => {
    if (!props.projectId) return false;
    const candidate = workspacePathOf(att);
    if (!candidate) return false;
    return inferHostMediaOperation(candidate, att.mimeType) !== null;
  };

  const canPreview = (att: AttachmentView): boolean =>
    Boolean(att.preview) || canHostMediaPreview(att);

  const isExpanded = (key: string, att: AttachmentView): boolean => {
    const stored = props.expandedPreviews.get(key);
    if (stored !== undefined) return stored;
    // 图片附件默认自动内联展开，其余附件保持折叠按需预览。
    return isImageAttachment(att) && canPreview(att);
  };

  const loadPreview = (key: string, att: AttachmentView) => {
    if (props.previewCache.peek(key)?.kind === "loading") return;
    const nextErrs = { ...imageDecodeErrors() };
    delete nextErrs[key];
    imageDecodeErrors.set(nextErrs);
    const cache = props.previewCache;
    const target = att.preview;
    if (target) {
      const workflow = props.workflow;
      cache.load(key, (_, publish) => workflow.loadDetail((actions) => actions.preview(target), publish));
      return;
    }
    const path = workspacePathOf(att);
    const operation = path && inferHostMediaOperation(path, att.mimeType);
    const { projectId, threadId } = props;
    if (projectId && path && operation) {
      const loader = props.hostMediaLoader ?? fetchHostWorkspaceMedia;
      cache.load(key, async (signal, publish) => {
        const value = await loader({ projectId, threadId, path, operation, signal });
        publish({ kind: "ready", value });
      });
    }
  };

  const togglePreview = (key: string, att: AttachmentView) => {
    const currentlyOpen =
      props.expandedPreviews.peek(key) ?? (isImageAttachment(att) && canPreview(att));
    const next = !currentlyOpen;
    props.expandedPreviews.set(key, next);
    if (!next) props.previewCache.remove(key);
    if (next && canPreview(att)) {
      const current = props.previewCache.peek(key);
      if (!current || current.kind === "error") {
        loadPreview(key, att);
      }
    }
  };

  const openLightbox = (image: LightboxImage) => {
    if (props.onOpenImage) props.onOpenImage(image);
    else localLightbox.set(image);
  };

  // 列表复用单元格时释放旧消费者。排队的微任务也须核验原代际。
  effect(() => {
    const cache = props.previewCache;
    const epoch = cache.epoch;
    const entries = props.items.map((att, idx) => ({ att, key: keyFor(att, idx) }));
    const release = entries.map(({ key }) => cache.retain(key));
    let live = true;
    queueMicrotask(() => {
      if (!live || epoch !== cache.epoch) return;
      for (const { att, key } of entries) {
        if (!props.pendingImage && isExpanded(key, att) && canPreview(att) && !cache.peek(key)) loadPreview(key, att);
      }
    });
    return () => {
      live = false;
      for (const leave of release) leave();
    };
  });

  return (
    <View testID={`attachments.${props.rowKey}`} style={{ gap: 6, width: "100%" }}>
      {props.items.map((att, idx) => {
        const key = keyFor(att, idx);
        const isImage = isImageAttachment(att);
        const title = att.name || (isImage ? tr("Preview") : tr("File attachment"));
        const sizeLabel = formatBytes(att.sizeBytes);
        const wsPath = workspacePathOf(att);

        return (
          <View>
            {() => {
              const scheme = colorScheme();
              const palette = surfacePalette(scheme);
              const expanded = isExpanded(key, att);
              const state = props.previewCache.get(key);
              const imgError = imageDecodeErrors()[key];
              const actError = actionErrors()[key];
              if (props.variant === "user" && isImage) {
                const uri = att.uri ?? att.url ?? "";
                const local = props.pendingImage?.(uri);
                const size = local?.size ?? props.imageSizes?.get(uri);
                let src = local?.src;
                let problem = imgError || (state?.kind === "error" ? statusText(state.message) : "");
                if (!src && state?.kind === "ready") {
                  try {
                    src = previewToDataUrl(state.value);
                  } catch {
                    problem = tr("Could not render image preview");
                  }
                }
                if (problem || (!src && !canPreview(att))) return (
                  <View testID={`attachment.preview.error.${props.rowKey}.${idx}`} class="gap-1">
                    <Text class="text-xs text-muted-foreground">{problem || tr("No preview")}</Text>
                    {canPreview(att) ? <Button size="xs" variant="ghost"
                      onPress={() => { props.previewCache.remove(key); loadPreview(key, att); }}>{tr("Retry")}</Button> : null}
                  </View>
                );
                return (
                  <View class="gap-1">
                    <InlineImage image={{ size, src }} testID={`attachment.image.open.${props.rowKey}.${idx}`}
                      failed={msg => imageDecodeErrors.set({ ...imageDecodeErrors(), [key]: msg })}
                      open={src => openLightbox({ src, title, workspacePath: wsPath })} />
                    {att.citation ? <Text class="text-xs text-muted-foreground">{att.citation}</Text> : null}
                  </View>
                );
              }

              return (
                <View
                  testID={`attachment.card.${props.rowKey}.${idx}`}
                  style={{
                    ...l2CardStyle(scheme, { expanded, radius: tokens.radius.sm }),
                    padding: tokens.spacing.xs,
                    gap: 6,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: tokens.spacing.xs,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                      <Icon
                        icon={isImage ? ImageIcon : props.variant === "user" ? Paperclip : File}
                        size={14}
                        class={iconClassFor(scheme, "muted")}
                      />
                      {wsPath && props.onOpenFile ? (
                        <BaseButton
                          testID={`attachment.openFile.${props.rowKey}.${idx}`}
                          class="flex-1 flex-row items-center rounded px-1 py-0.5 hover:bg-muted focus-visible:border focus-visible:border-ring"
                          onPress={() => props.onOpenFile?.(wsPath)}
                        >
                          <Text class="flex-1 text-xs font-medium text-foreground truncate">
                            {title}
                          </Text>
                        </BaseButton>
                      ) : (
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
                          {title}
                        </Text>
                      )}
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      {att.mimeType ? <Badge variant="outline">{att.mimeType}</Badge> : null}
                      {sizeLabel ? (
                        <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                          {sizeLabel}
                        </Text>
                      ) : null}
                      {canPreview(att) ? (
                        <Button
                          variant="outline"
                          size="xs"
                          expandable
                          expanded={expanded}
                          testID={`attachment.preview.toggle.${props.rowKey}.${idx}`}
                          onPress={() => togglePreview(key, att)}
                        >
                          <Icon
                            icon={expanded ? X : Eye}
                            size={12}
                            class={iconClassFor(scheme, "default")}
                          />
                          {expanded ? tr("Hide") : tr("Preview")}
                        </Button>
                      ) : wsPath && props.onOpenFile ? (
                        <Button
                          variant="outline"
                          size="xs"
                          testID={`attachment.open.${props.rowKey}.${idx}`}
                          onPress={() => props.onOpenFile?.(wsPath)}
                        >
                          <Icon icon={ExternalLink} size={12} class={iconClassFor(scheme, "default")} />
                          {tr("Open")}
                        </Button>
                      ) : (
                        <Badge variant="secondary">{tr("No preview")}</Badge>
                      )}
                    </View>
                  </View>

                  {att.citation ? (
                    <View style={{ alignItems: "flex-start" }}>
                      <Badge variant="secondary">{"⌖ " + att.citation}</Badge>
                    </View>
                  ) : null}
                  {expanded ? (
                    state?.kind === "loading" ? (
                      <View
                        testID={`attachment.preview.loading.${props.rowKey}.${idx}`}
                        style={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 4 }}
                      >
                        <Spinner size="xs" />
                        <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                          {att.preview?.artifact ? tr("Loading generated media…") : tr("Loading attachment…")}
                        </Text>
                      </View>
                    ) : state?.kind === "error" ? (
                      <Alert variant="destructive" testID={`attachment.preview.error.${props.rowKey}.${idx}`}>
                        <AlertTitle>{tr("Preview failed · {0}", statusText(state.code))}</AlertTitle>
                        <AlertDescription>{statusText(state.message)}</AlertDescription>
                        <AlertAction>
                          <Button
                            variant="outline"
                            size="xs"
                            onPress={() => loadPreview(key, att)}
                          >
                            <Icon icon={RefreshCw} size={12} class={iconClassFor(scheme, "default")} />
                            {tr("Retry")}
                          </Button>
                        </AlertAction>
                      </Alert>
                    ) : state?.kind === "ready" ? (
                      <AttachmentPreviewBody
                        keyId={key}
                        rowKey={props.rowKey}
                        idx={idx}
                        preview={state.value}
                        title={title}
                        workspacePath={wsPath}
                        workspaceRoot={props.workspaceRoot}
                        imageError={imgError}
                        actionError={actError}
                        onImageError={(msg) =>
                          imageDecodeErrors.set({ ...imageDecodeErrors(), [key]: msg })
                        }
                        onOpenLightbox={openLightbox}
                        onOpenFile={props.onOpenFile}
                        onActionError={(msg) =>
                          actionErrors.set({ ...actionErrors(), [key]: msg })
                        }
                        externalFileOps={props.externalFileOps}
                      />
                    ) : (
                      <Button size="xs" variant="ghost" onPress={() => loadPreview(key, att)}>
                        {tr("Preview")}
                      </Button>
                    )
                  ) : null}
                </View>
              );
            }}
          </View>
        );
      })}
      {() => {
        const current = localLightbox();
        return current ? (
          <StreamImageModal
            image={current}
            close={() => localLightbox.set(null)}
            onOpenInFiles={props.onOpenFile}
          />
        ) : null;
      }}
    </View>
  );
}

function AttachmentPreviewBody(props: {
  keyId: string;
  rowKey: string;
  idx: number;
  preview: Preview;
  title: string;
  workspacePath?: string;
  workspaceRoot?: string;
  imageError?: string;
  actionError?: string;
  onImageError: (msg: string) => void;
  onOpenLightbox: (image: LightboxImage) => void;
  onOpenFile?: (path: string, line?: number) => void;
  onActionError: (msg: string) => void;
  externalFileOps?: ExternalFileOps;
}) {
  const scheme = colorScheme();
  const palette = surfacePalette(scheme);
  const { preview } = props;

  if (preview.mimeType.toLowerCase().startsWith("image/")) {
    let dataUrl = "";
    let decodeErr = "";
    try {
      dataUrl = previewToDataUrl(preview);
    } catch (e) {
      decodeErr = e instanceof Error ? e.message : String(e);
    }
    const errText = decodeErr || props.imageError;
    if (errText) {
      return (
        <Alert variant="destructive">
          <AlertTitle>{tr("Could not render image preview")}</AlertTitle>
          <AlertDescription>{errText}</AlertDescription>
        </Alert>
      );
    }
    const meta = `${preview.mimeType} · ${formatBytes(preview.totalBytes)}`;
    const openFull = () =>
      props.onOpenLightbox({
        src: dataUrl,
        title: props.title,
        meta,
        workspacePath: props.workspacePath,
      });
    return (
      <View class="gap-1.5">
        <BaseButton
          testID={`attachment.image.open.${props.rowKey}.${props.idx}`}
          accessibilityLabel={tr("Open fullscreen image: {0}", props.title)}
          class="self-start rounded-sm overflow-hidden border border-border bg-background hover:opacity-90 focus-visible:border-ring"
          onPress={openFull}
        >
          <Image
            testID={`attachment.image.${props.keyId}`}
            accessibilityLabel={props.title}
            src={dataUrl}
            fadeDuration={0}
            onError={(e) => props.onImageError(e.message || tr("Image decode failed"))}
            class="w-72 h-44 object-contain"
          />
        </BaseButton>
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-xs text-muted-foreground">{meta}</Text>
          <Button
            size="xs"
            variant="ghost"
            testID={`attachment.image.expand.${props.rowKey}.${props.idx}`}
            onPress={openFull}
          >
            <Icon icon={Maximize2} size={12} class={iconClassFor(scheme, "muted")} />
            {tr("Expand")}
          </Button>
        </View>
      </View>
    );
  }

  if (isTextPreviewMime(preview.mimeType)) {
    let content = "";
    let decodeErr = "";
    try {
      content = previewToUtf8Text(preview);
    } catch (e) {
      decodeErr = e instanceof Error ? e.message : String(e);
    }
    if (decodeErr) {
      return (
        <Alert variant="destructive">
          <AlertTitle>{tr("Could not decode text preview")}</AlertTitle>
          <AlertDescription>{decodeErr}</AlertDescription>
        </Alert>
      );
    }
    return (
      <View class="gap-1.5">
        <Scroll style={{ maxHeight: 180 }}>
          <View
            style={{
              borderRadius: tokens.radius.sm,
              borderWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.surfaceElevated,
              padding: tokens.spacing.xs,
            }}
          >
            <Text style={{ fontSize: tokens.typography.micro, lineHeight: 17, color: palette.text }}>
              {content || tr("(Empty file)")}
            </Text>
          </View>
        </Scroll>
        {props.workspacePath && props.onOpenFile ? (
          <View class="flex-row justify-end">
            <Button
              size="xs"
              variant="ghost"
              onPress={() => props.onOpenFile?.(props.workspacePath!)}
            >
              <Icon icon={ExternalLink} size={12} class={iconClassFor(scheme, "muted")} />
              {tr("Open in Files")}
            </Button>
          </View>
        ) : null}
      </View>
    );
  }

  if (preview.mimeType.toLowerCase() === "application/pdf") {
    let pdfHtml = "";
    try {
      pdfHtml = buildPdfPreviewHtml(previewToDataUrl(preview), props.title);
    } catch {
      pdfHtml = "";
    }
    return (
      <View
        testID={`attachment.pdf.${props.keyId}`}
        class="rounded-sm border border-border bg-card overflow-hidden gap-1.5 p-2"
      >
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
            <Icon icon={File} size={15} class={iconClassFor(scheme, "default")} />
            <Text class="flex-1 text-xs font-medium text-foreground truncate">
              {props.title}
            </Text>
          </View>
          <View class="flex-row items-center gap-1">
            <Badge variant="outline">{tr("PDF · {0}", formatBytes(preview.totalBytes))}</Badge>
            {props.workspacePath && props.onOpenFile ? (
              <Button
                size="xs"
                variant="outline"
                testID={`attachment.pdf.openInFiles.${props.rowKey}.${props.idx}`}
                onPress={() => props.onOpenFile?.(props.workspacePath!)}
              >
                {tr("Open in Files")}
              </Button>
            ) : null}
          </View>
        </View>
        {pdfHtml ? (
          <WebView
            {...offlineWebView}
            testID={`attachment.pdf.viewer.${props.keyId}`}
            class="w-full h-64 rounded-sm border border-border"
            html={pdfHtml}
          />
        ) : null}
      </View>
    );
  }

  return (
    <View class="rounded-sm border border-border bg-surface-elevated p-2 gap-1.5">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-xs text-muted-foreground flex-1 truncate">
          {tr("Binary preview ({0} · {1})", preview.mimeType, formatBytes(preview.totalBytes))}
        </Text>
        {props.workspacePath ? (
          <View class="flex-row items-center gap-1">
            <Button
              size="xs"
              variant="ghost"
              onPress={async () => {
                const res = await revealWorkspaceFileInFinder(
                  props.workspacePath!,
                  props.workspaceRoot,
                  props.externalFileOps,
                );
                if (!res.ok && !res.cancelled) props.onActionError(res.reason);
              }}
            >
              <Icon icon={FolderOpen} size={12} class={iconClassFor(scheme, "muted")} />
              {tr("Reveal")}
            </Button>
            <Button
              size="xs"
              variant="outline"
              onPress={async () => {
                const res = await openWorkspaceFileExternal(
                  props.workspacePath!,
                  props.workspaceRoot,
                  props.externalFileOps,
                );
                if (!res.ok && !res.cancelled) props.onActionError(res.reason);
              }}
            >
              <Icon icon={ExternalLink} size={12} class={iconClassFor(scheme, "default")} />
              {tr("Open")}
            </Button>
          </View>
        ) : null}
      </View>
      {props.actionError ? (
        <Text class="text-xs text-muted-foreground">{statusText(props.actionError)}</Text>
      ) : null}
    </View>
  );
}
