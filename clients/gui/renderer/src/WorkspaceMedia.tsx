import { TitleTooltip } from "@areal/ui";
import { currentErrorText } from "./errors/currentErrorText.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "./components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./components/ui/dropdown-menu.js";
import { FileMenuChevronIcon as ChevronDown, FileReference } from "./interfaceIcons.js";
import { ImagePreview } from "./MessageAttachment.js";
import { useI18n } from "./i18n/IntlProvider.js";
import type {
  FileOpenTargets,
  PlatformServices,
  WorkspaceImage as ImageBytes,
} from "./services.js";
import { isFileOpenTargets } from "./desktop-response.js";
import {
  sentMediaCache,
  StaleSentMediaError,
  type SentMediaKey,
  type SentMediaLease,
} from "./messages/sentMediaCache.js";
import {
  objectAuthorityId,
  usePinTurnWhile,
  useTurnTranscriptScope,
} from "./messages/turnTranscriptContext.js";

type FileOpen = NonNullable<PlatformServices["fileOpen"]>;

// Agent replies reference generated files by workspace path. Only path-relative
// or absolute local paths qualify; URLs and Core media keep their own handling.
const workspacePath = /^(?:\.\.?\/|\/(?!\/))/;
const inlineImages = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
// Files that the conversation shows as a card. Text formats the file pane can
// read (CSV, SVG) still open there; the rest open in an external application.
const cardTypes: Record<string, string> = {
  pdf: "PDF",
  zip: "ZIP 压缩包",
  gz: "压缩包",
  tgz: "压缩包",
  "7z": "压缩包",
  png: "PNG 图片",
  jpg: "JPEG 图片",
  jpeg: "JPEG 图片",
  gif: "GIF 图片",
  webp: "WebP 图片",
  svg: "SVG 图片",
  csv: "CSV 表格",
  tsv: "TSV 表格",
  xlsx: "Excel 表格",
  xls: "Excel 表格",
  docx: "Word 文档",
  doc: "Word 文档",
  pptx: "PowerPoint 演示文稿",
  ppt: "PowerPoint 演示文稿",
  mp4: "视频",
  mov: "视频",
  webm: "视频",
  mp3: "音频",
  wav: "音频",
};
const paneReadable = new Set(["csv", "tsv", "svg", "pdf"]);

function extension(path: string) {
  return /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
}
function fileName(path: string) {
  return path.replace(/\/+$/, "").split("/").pop() || path;
}
export function isWorkspaceImagePath(path: string) {
  return workspacePath.test(path) && inlineImages.has(extension(path));
}
export function workspaceFileCardType(path: string) {
  return workspacePath.test(path) ? cardTypes[extension(path)] : undefined;
}
/** Binary files the workspace file pane cannot show open in an external application. */
export function opensOutside(path: string) {
  return !!workspaceFileCardType(path) && !paneReadable.has(extension(path));
}

function errorText(cause: unknown) {
  return currentErrorText(cause).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}

/** 显式释放指定 fileOpen 实例名下缓存的工作区图片 Blob URL（无租约者立即撤销，持租约者在释放时撤销）。 */
export function disposeWorkspaceMediaForReader(fileOpen: FileOpen): void {
  sentMediaCache.disposeConnection(objectAuthorityId(fileOpen));
}

/** 显式释放指定连接标识名下缓存的工作区图片 Blob URL。 */
export function disposeWorkspaceMediaConnection(connectionId: string): void {
  sentMediaCache.disposeConnection(connectionId);
}

function isAbortLike(cause: unknown): boolean {
  return (
    cause instanceof StaleSentMediaError || (cause instanceof Error && cause.name === "AbortError")
  );
}

/** A workspace image read through the desktop host, never by a renderer file URL. */
export function WorkspaceImage({
  path,
  alt,
  projectId,
  fileOpen,
}: {
  path: string;
  alt: string;
  projectId: string;
  fileOpen: FileOpen;
}) {
  const { t } = useI18n();
  const scope = useTurnTranscriptScope();
  const connectionId = scope.connectionId ?? objectAuthorityId(fileOpen);
  const mediaKey = useMemo<SentMediaKey>(
    () => ({
      connectionId,
      sourceThreadId: scope.ownerKey ?? "",
      resourceKind: "workspace-image",
      generation: scope.generation ?? "",
      turnId: scope.turnId ?? "",
      itemId: "",
      uri: `${projectId}\0${path}`,
    }),
    [connectionId, scope.ownerKey, scope.generation, scope.turnId, projectId, path],
  );
  const [image, setImage] = useState<
    { url: string; width?: number; height?: number } | { error: string } | undefined
  >(() => {
    const cached = sentMediaCache.get(mediaKey);
    return cached
      ? { url: cached.url, width: cached.naturalWidth, height: cached.naturalHeight }
      : undefined;
  });
  const [previewOpen, setPreviewOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  usePinTurnWhile(scope.turnId, "portal", previewOpen);

  useEffect(() => {
    let active = true;
    let lease: SentMediaLease | undefined;
    const abort = new AbortController();
    const warmLease = sentMediaCache.acquire(mediaKey);
    if (warmLease) {
      lease = warmLease;
      setImage({
        url: warmLease.entry.url,
        width: warmLease.entry.naturalWidth,
        height: warmLease.entry.naturalHeight,
      });
      return () => {
        active = false;
        warmLease.release();
      };
    }
    setImage(undefined);
    void sentMediaCache
      .fetchAndAcquire(
        mediaKey,
        async () => {
          const value = (await fileOpen({ operation: "readImage", projectId, path })) as ImageBytes;
          return { bytes: value.bytes, mime: value.mimeType };
        },
        { signal: abort.signal },
      )
      .then((acquired) => {
        if (!active) {
          acquired.release();
          return;
        }
        lease = acquired;
        setImage({
          url: acquired.entry.url,
          width: acquired.entry.naturalWidth,
          height: acquired.entry.naturalHeight,
        });
      })
      .catch((cause) => {
        if (active && !isAbortLike(cause)) {
          setImage({ error: errorText(cause) });
        }
      });
    return () => {
      active = false;
      abort.abort();
      lease?.release();
    };
  }, [mediaKey, fileOpen, projectId, path]);
  const name = alt || fileName(path);
  if (!image)
    return (
      <span className="text-ui-sm text-foreground-subtle">
        {t("content.workspaceImage.loading")}
      </span>
    );
  if ("error" in image)
    return (
      <WorkspaceFileCard
        path={path}
        label={alt}
        projectId={projectId}
        fileOpen={fileOpen}
        notice={image.error}
      />
    );
  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        variant="media-trigger"
        size="none"
        className="max-w-full"
        aria-label={t("content.workspaceImage.preview", { name })}
        title={path.replace(/^\.\//, "")}
        onClick={() => setPreviewOpen(true)}
      >
        <img
          className="block h-auto w-auto max-h-90 max-w-full object-contain"
          src={image.url}
          alt={name}
          width={image.width}
          height={image.height}
          style={
            image.width && image.height
              ? { aspectRatio: `${image.width} / ${image.height}` }
              : undefined
          }
          onLoad={(event) => {
            const { naturalWidth, naturalHeight } = event.currentTarget;
            if (naturalWidth > 0 && naturalHeight > 0) {
              sentMediaCache.updateDimensions(mediaKey, naturalWidth, naturalHeight);
              setImage((prev) =>
                prev &&
                "url" in prev &&
                (prev.width !== naturalWidth || prev.height !== naturalHeight)
                  ? { ...prev, width: naturalWidth, height: naturalHeight }
                  : prev,
              );
            }
          }}
        />
      </Button>
      {previewOpen && (
        <ImagePreview
          name={name}
          url={image.url}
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

/** File card for a generated file: type, name, and the same open actions as the file pane. */
export function WorkspaceFileCard({
  path,
  label,
  projectId,
  fileOpen,
  notice,
  onOpen,
}: {
  path: string;
  label: string;
  projectId: string;
  fileOpen: FileOpen;
  notice?: string;
  onOpen?: (path: string) => void;
}) {
  const { t } = useI18n();
  const scope = useTurnTranscriptScope();
  const [targets, setTargets] = useState<FileOpenTargets>();
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  usePinTurnWhile(scope.turnId, "portal", menuOpen);
  const name = fileName(path);
  const type = cardTypes[extension(path)] ?? "文件";
  const run = async (operation: "open" | "reveal" | "saveAs", target?: string) => {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      if (target !== undefined) {
        const catalog = await fileOpen({ operation: "setDefault", target });
        if (isFileOpenTargets(catalog)) setTargets(catalog);
      }
      const result = await fileOpen({ operation, projectId, path, target });
      if (operation === "saveAs" && "saved" in result && result.saved)
        setMessage(t("content.fileCard.saved"));
    } catch (cause) {
      setMessage(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      className="conversation-web-preview"
      role="group"
      aria-label={t("content.fileCard.label", { name })}
    >
      <FileReference size={24} />
      <span className="conversation-web-preview-info">
        <TitleTooltip title={path.replace(/^\.\//, "")}>
          <strong>{name}</strong>
        </TitleTooltip>
        <small role={message || notice ? "status" : undefined}>
          {message || notice || (label && label !== name ? label : type)}
        </small>
      </span>
      {onOpen && paneReadable.has(extension(path)) && (
        <Button variant="outline" size="sm" onClick={() => onOpen(path)}>
          {t("resources.preview")}
        </Button>
      )}
      <DropdownMenu
        open={menuOpen}
        onOpenChange={(open) => {
          setMenuOpen(open);
          if (open && !targets)
            void fileOpen({ operation: "targets" })
              .then((value) => setTargets(value as FileOpenTargets))
              .catch((cause) =>
                setMessage(t("content.fileCard.targetsFailed", { error: errorText(cause) })),
              );
        }}
      >
        <DropdownMenuTrigger
          render={
            <Button
              size="sm"
              variant="outline"
              className="gap-1"
              disabled={busy}
              aria-label={t("content.fileCard.chooseApp", { name })}
            >
              {t("content.fileCard.openWith")}
              <ChevronDown className="size-3" />
            </Button>
          }
        />
        <DropdownMenuContent align="end" className="w-48">
          {targets ? (
            targets.targets.map((target) => (
              <DropdownMenuItem
                key={target.id}
                disabled={busy}
                onClick={() => void run("open", target.id)}
              >
                {target.label}
              </DropdownMenuItem>
            ))
          ) : (
            <DropdownMenuItem disabled={busy} onClick={() => void run("open")}>
              {t("common.navigation.openDefault")}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={busy} onClick={() => void run("reveal")}>
            {t("common.navigation.reveal")}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={busy} onClick={() => void run("saveAs")}>
            {t("content.fileCard.saveAs")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
