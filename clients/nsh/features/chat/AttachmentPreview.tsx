import { statusText, tr } from "../../shared/i18n";
import { Image, Scroll, Text, View, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import { Eye, File, Image as ImageIcon, Paperclip, RefreshCw, X } from "nsh-icon-lucide";
import { Alert, AlertAction, AlertDescription, AlertTitle, Badge, Button, Spinner } from "nsh-longbridge";
import { iconClassFor, l2CardStyle } from "../../ui-kit/design";
import { elevationLadder, hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import {
  formatBytes,
  isTextPreviewMime,
  previewToDataUrl,
  previewToUtf8Text,
  type KeyedStore,
} from "./chatFormat";
import { fetchHostWorkspaceMedia, inferHostMediaOperation } from "./hostMedia";
import type { LoadState } from "./decisions";
import type { AttachmentView } from "./projection";
import type { Preview } from "./types";
import type { ExistingThreadWorkflow } from "./workflows";

export type AttachmentPreviewListProps = {
  rowKey: string;
  items: readonly AttachmentView[];
  workflow: ExistingThreadWorkflow;
  previewCache: KeyedStore<LoadState<Preview>>;
  expandedPreviews: KeyedStore<boolean>;
  variant: "user" | "agentMedia";
  /** 可选项目与线程身份，用于在仅有工作区路径时经现有 `POST /host/media` 读取图片/PDF。 */
  projectId?: string;
  threadId?: string;
};

/**
 * 用户附件与生成媒体预览组件：
 * - 接入 Stage A `view.attachments` 的 `preview` 目标，统一经 `workflow.loadDetail(a => a.preview(target), publish)`；
 * - 用户附件走 `attachment.read`，生成媒体走 `artifact.read`；
 * - 逐片解码 base64 chunks 后渲染原生 `<Image>`、限高文本预览或元数据，显式展示 loading / error（含 code 与 message）。
 */
export function AttachmentPreviewList(props: AttachmentPreviewListProps) {
  const imageDecodeErrors = signal<Record<string, string>>({});

  const keyFor = (att: AttachmentView, idx: number) =>
    `${props.rowKey}:${att.preview?.uri ?? att.attachmentId ?? att.name ?? idx}`;

  const workspacePathOf = (att: AttachmentView): string | undefined => {
    const raw = (att as AttachmentView & { path?: string }).path;
    if (typeof raw === "string" && raw.trim()) return raw.trim();
    if (att.name && (att.name.includes("/") || att.name.includes("."))) return att.name;
    return undefined;
  };

  const canHostMediaPreview = (att: AttachmentView): boolean => {
    if (!props.projectId) return false;
    const candidate = workspacePathOf(att);
    if (!candidate) return false;
    return inferHostMediaOperation(candidate, att.mimeType) !== null;
  };

  const loadPreview = (key: string, att: AttachmentView) => {
    if (props.previewCache.peek(key)?.kind === "loading") return;
    const nextErrs = { ...imageDecodeErrors() };
    delete nextErrs[key];
    imageDecodeErrors.set(nextErrs);
    if (att.preview) {
      void props.workflow.loadDetail(
        (actions) => actions.preview(att.preview!),
        (state) => props.previewCache.set(key, state),
      );
      return;
    }
    const candidate = workspacePathOf(att);
    const op = candidate ? inferHostMediaOperation(candidate, att.mimeType) : null;
    if (props.projectId && candidate && op) {
      props.previewCache.set(key, { kind: "loading" });
      void fetchHostWorkspaceMedia({
        projectId: props.projectId,
        threadId: props.threadId,
        path: candidate,
        operation: op,
      })
        .then((value) => props.previewCache.set(key, { kind: "ready", value }))
        .catch((err) =>
          props.previewCache.set(key, {
            kind: "error",
            code: (err as { code?: string })?.code ?? "MEDIA_READ_FAILED",
            message: err instanceof Error ? err.message : String(err),
          }),
        );
    }
  };

  const togglePreview = (key: string, att: AttachmentView) => {
    const next = !(props.expandedPreviews.peek(key) ?? false);
    props.expandedPreviews.set(key, next);
    if (next && (att.preview || canHostMediaPreview(att))) {
      const current = props.previewCache.peek(key);
      if (!current || current.kind === "error") {
        loadPreview(key, att);
      }
    }
  };

  return (
    <View testID={`attachments.${props.rowKey}`} style={{ gap: 6, width: "100%" }}>
      {props.items.map((att, idx) => {
        const key = keyFor(att, idx);
        const isImage =
          att.type === "image" || (att.mimeType?.toLowerCase().startsWith("image/") ?? false);
        const title = att.name || (isImage ? tr("Image attachment") : tr("File attachment"));
        const sizeLabel = formatBytes(att.sizeBytes);

        return (
          <View>
            {() => {
              const scheme = colorScheme();
              const palette = surfacePalette(scheme);
              const expanded = Boolean(props.expandedPreviews.get(key));
              const state = props.previewCache.get(key);
              const imgError = imageDecodeErrors()[key];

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
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      {att.mimeType ? <Badge variant="outline">{att.mimeType}</Badge> : null}
                      {sizeLabel ? (
                        <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                          {sizeLabel}
                        </Text>
                      ) : null}
                      {att.preview || canHostMediaPreview(att) ? (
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
                        preview={state.value}
                        title={title}
                        imageError={imgError}
                        onImageError={(msg) =>
                          imageDecodeErrors.set({ ...imageDecodeErrors(), [key]: msg })
                        }
                      />
                    ) : null
                  ) : null}
                </View>
              );
            }}
          </View>
        );
      })}
    </View>
  );
}

function AttachmentPreviewBody(props: {
  keyId: string;
  preview: Preview;
  title: string;
  imageError?: string;
  onImageError: (msg: string) => void;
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
    return (
      <View style={{ gap: 4 }}>
        <Image
          testID={`attachment.image.${props.keyId}`}
          accessibilityLabel={props.title}
          src={dataUrl}
          onError={(e) => props.onImageError(e.message || tr("Image decode failed"))}
          style={{
            width: 280,
            height: 180,
            borderRadius: tokens.radius.sm,
            borderWidth: 1,
            borderColor: palette.border,
            backgroundColor: palette.bg,
          }}
        />
        <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
          {`${preview.mimeType} · ${formatBytes(preview.totalBytes)}`}
        </Text>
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
    );
  }

  if (preview.mimeType.toLowerCase() === "application/pdf") {
    const line = hairlineTokens(scheme);
    const ladder = elevationLadder(scheme);
    return (
      <View
        testID={`attachment.pdf.${props.keyId}`}
        style={{
          borderRadius: tokens.radius.sm,
          borderCurve: "continuous",
          borderWidth: line.width,
          borderColor: line.resting,
          backgroundColor: ladder.L1,
          padding: tokens.spacing.sm,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: tokens.spacing.xs,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
          <Icon icon={File} size={15} class={iconClassFor(scheme, "default")} />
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
            {props.title}
          </Text>
        </View>
        <Badge variant="outline">{tr("PDF · {0}", formatBytes(preview.totalBytes))}</Badge>
      </View>
    );
  }

  return (
    <View
      style={{
        borderRadius: tokens.radius.sm,
        borderWidth: 1,
        borderColor: palette.border,
        backgroundColor: palette.surfaceElevated,
        padding: tokens.spacing.xs,
      }}
    >
      <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
        {tr("Binary preview ({0} · {1})", preview.mimeType, formatBytes(preview.totalBytes))}
      </Text>
    </View>
  );
}
