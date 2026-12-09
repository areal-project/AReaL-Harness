import { usePlatformReads, useReadOnly, type MediaOwner } from "./PlatformReadContext.js";
import { currentErrorText } from "./errors/currentErrorText.js";
import { TitleTooltip } from "@areal/ui";
import { observeResize } from "@areal/ui/observe-resize";
import type { SnapShotSource } from "./services.js";
import { SnapShotAttachment } from "./snapshots/SnapShotAttachment.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { ImageAnnotationList } from "./ImageAnnotationViews.js";
import type { SentImageAnnotation } from "./imageAnnotations.js";
import { CloseIcon as XIcon } from "./interfaceIcons.js";
import {
  Attachment,
  AttachmentInfo,
  AttachmentPreview,
  AttachmentRemove,
} from "./components/ai-elements/attachments.js";
import { Button } from "./components/ui/button.js";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "./components/ui/dialog.js";
import type { Action, Data } from "./services.js";
import { DocumentPanelIcon } from "./app-shell/panelIcons.js";
import { ActivityIcon } from "./ActivityIcon.js";
import {
  sentMediaCache,
  StaleSentMediaError,
  type SentMediaKey,
  type SentMediaLease,
} from "./messages/sentMediaCache.js";
import { turnUiStateStore, usePersistedTurnState } from "./messages/turnUiStateStore.js";
import {
  objectAuthorityId,
  usePinTurnWhile,
  useTurnTranscriptScope,
} from "./messages/turnTranscriptContext.js";

function downloadMedia(url: string, name: string) {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/** Viewing state belongs to this dialog, never to the task or media reader. */
function ImageInspection({ url, name }: { url: string; name: string }) {
  const { t } = useI18n();
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const [space, setSpace] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<number | null>(null);
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const measure = () => setSpace({ width: el.clientWidth, height: el.clientHeight });
    measure();
    return observeResize(el, measure);
  }, []);
  const fit =
    natural.width && space.width
      ? Math.min(1, space.width / natural.width, space.height / natural.height)
      : 1;
  const scale = zoom ?? fit;
  const changeZoom = (factor: number) => setZoom(Math.min(4, Math.max(0.01, scale * factor)));
  const pannable = natural.width * scale > space.width || natural.height * scale > space.height;
  return (
    <>
      <div
        ref={viewport}
        className="image-inspection-viewport"
        role="region"
        aria-label={t("chat.image.viewport")}
        tabIndex={0}
        data-pannable={pannable}
        onPointerDown={(event) => {
          if (!pannable || event.button !== 0 || event.pointerType !== "mouse") return;
          event.preventDefault();
          drag.current = {
            x: event.clientX,
            y: event.clientY,
            left: event.currentTarget.scrollLeft,
            top: event.currentTarget.scrollTop,
          };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!drag.current) return;
          event.currentTarget.scrollLeft = drag.current.left + drag.current.x - event.clientX;
          event.currentTarget.scrollTop = drag.current.top + drag.current.y - event.clientY;
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
      >
        <div className="image-inspection-canvas">
          <img
            src={url}
            alt={name}
            draggable={false}
            onLoad={(event) =>
              setNatural({
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight,
              })
            }
            style={
              natural.width
                ? { width: natural.width * scale, height: natural.height * scale }
                : undefined
            }
          />
        </div>
      </div>
      <div className="image-inspection-controls" role="group" aria-label={t("chat.image.zoom")}>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("chat.image.zoomOut")}
          disabled={scale <= 0.01}
          onClick={() => changeZoom(1 / 1.25)}
        >
          −
        </Button>
        <output aria-label={t("chat.image.zoomLevel")}>{Math.round(scale * 100)}%</output>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("chat.image.zoomIn")}
          disabled={scale >= 4}
          onClick={() => changeZoom(1.25)}
        >
          +
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={t("chat.image.actualSize")}
          onClick={() => setZoom(1)}
        >
          100%
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-pressed={zoom === null}
          onClick={() => setZoom(null)}
        >
          {t("chat.image.fit")}
        </Button>
      </div>
    </>
  );
}

/** ZCode's attachment tile, with Core supplying sent media bytes. */
function AttachmentTile({
  name,
  mime,
  url,
  onRemove,
  sent = false,
  compact = false,
  annotation,
  pinTurnId,
}: {
  name: string;
  mime: string;
  url: string;
  onRemove?: () => void;
  sent?: boolean;
  compact?: boolean;
  annotation?: SentImageAnnotation;
  pinTurnId?: string;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  usePinTurnWhile(pinTurnId, "portal", previewOpen);
  const image = mime.startsWith("image/");
  const open = url
    ? () => {
        if (image) setPreviewOpen(true);
        else {
          downloadMedia(url, name);
        }
      }
    : undefined;
  return (
    <>
      {compact ? (
        <Button
          ref={triggerRef}
          type="button"
          variant="row"
          size="auto"
          onClick={open}
          aria-label={image ? `预览图片 ${name}` : `下载附件 ${name}`}
        >
          {image ? (
            url ? (
              <img className="task-resource-thumbnail" src={url} alt="" />
            ) : (
              <span className="task-resource-thumbnail" aria-hidden="true" />
            )
          ) : (
            <DocumentPanelIcon />
          )}
          <span className="task-resource-agent-body">
            <span>{name}</span>
            <small className="task-resource-description text-ui-xs text-foreground-subtle">
              {image ? "参考图片" : "用户附件"}
            </small>
          </span>
          <ActivityIcon kind="chevron" size={14} />
        </Button>
      ) : (
        <Attachment
          variant={image ? "grid" : "inline"}
          data={{ id: name, type: "file", filename: name, mediaType: mime, url }}
          onRemove={onRemove}
          data-message-attachment={image ? "image" : "file"}
          className={
            image
              ? `${sent ? "size-20 rounded-xl" : "size-12 rounded-lg"} overflow-hidden border border-border bg-surface p-0`
              : "h-10 w-fit max-w-full min-w-0 rounded-lg border border-border bg-surface px-2"
          }
        >
          {image ? (
            url ? (
              <AttachmentPreview className="size-full rounded-none" />
            ) : (
              <span className="sr-only">{name}</span>
            )
          ) : (
            <>
              <AttachmentPreview />
              <AttachmentInfo className="max-w-40 text-ui-base" />
            </>
          )}
          {open && (
            <Button
              ref={triggerRef}
              type="button"
              variant="inline-link"
              size="none"
              onClick={open}
              aria-label={image ? `预览图片 ${name}` : `下载附件 ${name}`}
              className="absolute inset-0"
            />
          )}
          {onRemove ? (
            <AttachmentRemove
              placement="corner"
              size="icon"
              variant="default"
              alwaysVisible
              aria-label={`移除附件 ${name}`}
              label={`移除附件 ${name}`}
              className="absolute right-0.5 top-0.5 z-10 size-4 rounded-full bg-background p-0 text-foreground opacity-100"
            >
              <XIcon className="size-3" />
            </AttachmentRemove>
          ) : null}
        </Attachment>
      )}
      {previewOpen && (
        <ImagePreview
          name={name}
          url={url}
          annotation={annotation}
          onClose={() => {
            setPreviewOpen(false);
            if (triggerRef.current?.isConnected) {
              triggerRef.current.focus({ preventScroll: true });
            }
          }}
        />
      )}
    </>
  );
}

export function ImagePreview({
  name,
  url,
  annotation,
  onClose,
  onAnnotate,
}: {
  name: string;
  url: string;
  annotation?: SentImageAnnotation;
  onClose: () => void;
  onAnnotate?: () => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent size="fullscreen" showCloseButton={false} aria-describedby={undefined}>
        <div className="image-inspection-dialog relative grid size-full [app-region:no-drag]">
          <DialogTitle className="sr-only">{name}</DialogTitle>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`下载附件 ${name}`}
            className="absolute right-16 top-4 z-10"
            onClick={() => downloadMedia(url, name)}
          >
            下载
          </Button>
          <DialogClose
            render={
              <Button
                type="button"
                variant="floating"
                size="icon"
                aria-label="关闭图片预览"
                className="absolute right-4 top-4 z-10"
              />
            }
          >
            <XIcon />
          </DialogClose>
          {annotation ? (
            <div className="image-preview-body">
              <div className="image-preview-original">
                <img src={url} alt={name} />
                {annotation?.points.map((point, index) => (
                  <TitleTooltip key={point.id} title={point.comment}>
                    <span
                      className="browser-annotation-marker"
                      aria-label={`已确认标注 ${index + 1}`}
                      style={{ left: `${point.xPercent}%`, top: `${point.yPercent}%` }}
                    >
                      {index + 1}
                    </span>
                  </TitleTooltip>
                ))}
              </div>
              <ImageAnnotationList note={annotation} />
            </div>
          ) : (
            <ImageInspection url={url} name={name} />
          )}
          {onAnnotate && (
            <Button
              type="button"
              className="absolute bottom-4 left-1/2 -translate-x-1/2"
              onClick={onAnnotate}
            >
              标注
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function DraftAttachment({ file, onRemove }: { file: File; onRemove?: () => void }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);
  return (
    <AttachmentTile
      name={file.name}
      mime={file.type}
      url={url}
      onRemove={onRemove}
      sent={!onRemove}
    />
  );
}

function isMediaAbortLike(cause: unknown): boolean {
  return (
    cause instanceof StaleSentMediaError || (cause instanceof Error && cause.name === "AbortError")
  );
}

function resolveDisplayMime(partType: unknown, blobMime: string): string {
  return partType === "image" && !blobMime.startsWith("image/") ? "image/*" : blobMime;
}

/**
 * 原生 <audio> 播放器：
 * - 播放期间向 TurnPinRegistry 申请 "audio-playing" 租约，防止滚动离开时中断音频；
 * - 暂停、拖拽进度、结束及卸载时将 currentTime 持久化到 turnUiStateStore，重新挂载后在 loadedmetadata 恢复。
 */
function SentAudioPlayer({
  url,
  name,
  audioStateKey,
  ownerKey,
  pinTurnId,
}: {
  url: string;
  name: string;
  audioStateKey: string;
  ownerKey: string;
  pinTurnId?: string;
}) {
  const scope = useTurnTranscriptScope();
  const store = scope.uiStateStore ?? turnUiStateStore;
  const [savedTime, setSavedTime] = usePersistedTurnState<number>(
    scope.viewId,
    ownerKey,
    audioStateKey,
    0,
    store,
  );
  const [playing, setPlaying] = useState(false);
  const audioRef = useRef<HTMLAudioElement>(null);
  const restoredRef = useRef(false);
  const savedTimeRef = useRef(savedTime);
  savedTimeRef.current = savedTime;
  const setSavedTimeRef = useRef(setSavedTime);
  setSavedTimeRef.current = setSavedTime;

  usePinTurnWhile(pinTurnId, "audio-playing", playing);

  const restorePosition = (element: HTMLAudioElement) => {
    if (restoredRef.current) return;
    const target = savedTimeRef.current;
    if (!Number.isFinite(target) || target <= 0) {
      restoredRef.current = true;
      return;
    }
    restoredRef.current = true;
    const clamped =
      Number.isFinite(element.duration) && element.duration > 0
        ? Math.min(target, element.duration)
        : target;
    try {
      element.currentTime = clamped;
    } catch {
      /* 合成环境或未就绪媒体不允许写入 currentTime 时忽略。 */
    }
  };

  useEffect(() => {
    restoredRef.current = false;
    const el = audioRef.current;
    if (el && el.readyState >= 1) {
      restorePosition(el);
    }
    return () => {
      const currentEl = audioRef.current;
      if (
        currentEl &&
        !currentEl.ended &&
        Number.isFinite(currentEl.currentTime) &&
        currentEl.currentTime > 0
      ) {
        setSavedTimeRef.current(currentEl.currentTime);
      }
    };
  }, [url, audioStateKey]);

  return (
    <div className="flex flex-wrap items-center gap-2">
      <audio
        ref={audioRef}
        src={url}
        controls
        onLoadedMetadata={(event) => restorePosition(event.currentTarget)}
        onPlay={() => setPlaying(true)}
        onPause={(event) => {
          setPlaying(false);
          const nextTime = event.currentTarget.currentTime;
          if (Number.isFinite(nextTime)) setSavedTime(nextTime);
        }}
        onSeeked={(event) => {
          const nextTime = event.currentTarget.currentTime;
          if (Number.isFinite(nextTime)) setSavedTime(nextTime);
        }}
        onEnded={() => {
          setPlaying(false);
          setSavedTime(0);
        }}
      />
      <Button
        variant="outline"
        size="sm"
        aria-label={`下载附件 ${name}`}
        onClick={() => downloadMedia(url, name)}
      >
        下载
      </Button>
    </div>
  );
}

export function SentAttachment({
  part,
  projectId,
  threadId,
  action,
  compact = false,
  annotation,
  onError,
  snapShotSource,
  mediaSource,
}: {
  part: Data;
  projectId: string;
  threadId: string;
  action: Action;
  compact?: boolean;
  annotation?: SentImageAnnotation;
  onError?: (message: string) => void;
  snapShotSource?: SnapShotSource;
  mediaSource?: MediaOwner;
}) {
  const reads = usePlatformReads();
  const source = mediaSource;
  const readOnly = useReadOnly();
  const scope = useTurnTranscriptScope();
  const uri = String(part.url ?? part.uri ?? "");
  const resourceKind =
    part.type === "image"
      ? "attachment-image"
      : part.type === "audio"
        ? "attachment-audio"
        : "attachment-file";
  const connectionId = scope.connectionId ?? objectAuthorityId(reads ?? action);
  const mediaKey = useMemo<SentMediaKey>(
    () => ({
      connectionId,
      sourceThreadId: source?.sourceThreadId ?? threadId,
      resourceKind,
      generation: source?.generation ?? scope.generation ?? "",
      turnId: source?.turnId ?? scope.turnId ?? "",
      itemId: source?.itemId ?? "",
      uri,
    }),
    [
      connectionId,
      source?.sourceThreadId,
      threadId,
      resourceKind,
      source?.generation,
      scope.generation,
      source?.turnId,
      scope.turnId,
      source?.itemId,
      uri,
    ],
  );
  const canReadCached = Boolean(uri) && (!reads || Boolean(source));
  const [media, setMedia] = useState<{ url: string; mime: string } | null>(() => {
    if (!canReadCached) return null;
    const cached = sentMediaCache.get(mediaKey);
    return cached ? { url: cached.url, mime: resolveDisplayMime(part.type, cached.mime) } : null;
  });
  const [failure, setFailure] = useState("");
  useEffect(() => {
    let active = true;
    let lease: SentMediaLease | undefined;
    const abort = new AbortController();
    setFailure("");
    if (canReadCached) {
      const warmLease = sentMediaCache.acquire(mediaKey);
      if (warmLease) {
        lease = warmLease;
        setMedia({
          url: warmLease.entry.url,
          mime: resolveDisplayMime(part.type, warmLease.entry.mime),
        });
        return () => {
          active = false;
          warmLease.release();
        };
      }
    }
    setMedia(null);
    const loadPayload = async () => {
      const value = reads
        ? source
          ? await reads.media(
              {
                turnId: source.turnId,
                itemId: source.itemId,
                sourceThreadId: source.sourceThreadId,
                uri: part.url ?? part.uri,
              },
              abort.signal,
              { projectId, threadId },
            )
          : await Promise.reject(new Error("Media source unavailable"))
        : await action("media", {
            projectId,
            threadId,
            operation: "read",
            uri: part.url ?? part.uri,
          });
      const blobMime = value.mime ?? "application/octet-stream";
      return { bytes: new Uint8Array(value.bytes), mime: blobMime };
    };
    void sentMediaCache
      .fetchAndAcquire(mediaKey, loadPayload, { signal: abort.signal })
      .then((acquired) => {
        if (!active) {
          acquired.release();
          return;
        }
        lease = acquired;
        setMedia({
          url: acquired.entry.url,
          mime: resolveDisplayMime(part.type, acquired.entry.mime),
        });
      })
      .catch((cause) => {
        if (active && !isMediaAbortLike(cause)) {
          const message = cause instanceof Error ? currentErrorText(cause) : "读取附件失败";
          setFailure(message);
          onError?.(message);
        }
      });
    return () => {
      active = false;
      abort.abort();
      lease?.release();
    };
  }, [
    mediaKey,
    canReadCached,
    part.type,
    part.url,
    part.uri,
    projectId,
    threadId,
    action,
    onError,
    reads,
    source?.turnId,
    source?.itemId,
    source?.sourceThreadId,
    source?.generation,
  ]);
  const name =
    annotation?.name ??
    part.name ??
    snapShotSource?.windowTitle ??
    (part.type === "image" ? "消息图片" : "附件");
  const pinTurnId = source?.turnId ?? scope.turnId;
  if (failure)
    return (
      <span role="status" className="text-ui-sm text-foreground-subtle">
        {failure}
      </span>
    );
  if (!media)
    return part.type === "image" || part.type === "file" ? (
      <AttachmentTile
        name={name}
        mime={part.type === "image" ? "image/*" : "application/octet-stream"}
        url=""
        sent
        compact={compact}
        pinTurnId={pinTurnId}
      />
    ) : (
      <span className="text-ui-sm text-foreground-subtle">读取附件…</span>
    );
  if (part.type === "audio" && !compact) {
    const ownerKey = scope.ownerKey ?? JSON.stringify([projectId, threadId]);
    const audioStateKey = JSON.stringify([
      "audio-time",
      source?.sourceThreadId ?? threadId,
      source?.turnId ?? "",
      source?.itemId ?? "",
      uri,
    ]);
    return (
      <SentAudioPlayer
        url={media.url}
        name={name}
        audioStateKey={audioStateKey}
        ownerKey={ownerKey}
        pinTurnId={pinTurnId}
      />
    );
  }
  if (!readOnly && snapShotSource && part.type === "image")
    return <SnapShotAttachment source={snapShotSource} url={media.url} name={name} />;
  return (
    <AttachmentTile
      name={name}
      mime={media.mime}
      url={media.url}
      sent
      compact={compact}
      annotation={annotation}
      pinTurnId={pinTurnId}
    />
  );
}

export function mediaOwner(item: Data, turnId: string, generation?: string): MediaOwner {
  return {
    generation,
    turnId: item.historySource?.turnId ?? turnId,
    itemId: item.historySource?.itemId ?? item.id,
    sourceThreadId: item.historySource?.threadId,
  };
}
