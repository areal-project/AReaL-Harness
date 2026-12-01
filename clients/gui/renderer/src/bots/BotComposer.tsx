import React, { useEffect, useRef, useState } from "react";
import { ArrowUp, FileText, Laptop, Paperclip, Square, Upload, X } from "lucide-react";
import { Badge, Callout } from "@areal/ui";
import { Button } from "../components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog.js";
import { Input } from "../components/ui/input.js";
import { Popover, PopoverContent, PopoverTrigger } from "../components/ui/popover.js";
import { Textarea } from "../components/ui/textarea.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { useBotLiveTimeline, type BotTimelineStore } from "./botTimelineStore.js";
import { formatUserError } from "./botErrorCopy.js";
import { humanizeBotActivity } from "./botUserCopy.js";
import type { BotDeviceGrantView, BotSendOutcome, DeviceProjectInfo } from "./botTypes.js";
import type { UploadAttachmentParams } from "../host-bots.js";

// Host 本地 WS 帧上限为 1 MiB；base64 膨胀约 4/3，因此单次上传原始内容与编码后 JSON 载荷均需严格约束在安全阈值内。
const MAX_RAW_UPLOAD_BYTES = 680 * 1024;
const MAX_ENCODED_PAYLOAD_BYTES = 920 * 1024;
const LONG_PASTE_THRESHOLD = 600;

export interface BotComposerChip {
  id: string;
  kind: "paste" | "device";
  label: string;
  content: string;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error("读取本地文件失败"));
    reader.readAsDataURL(file);
  });
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function BotComposer({
  botId,
  botName,
  timelineStore,
  draft,
  draftVersion = 0,
  onDraftChange,
  chips,
  onChipsChange,
  busy,
  busyLabel,
  waking,
  blockedByUnknown,
  disabled,
  grantedDevices,
  onSend,
  onInterrupt,
  onUploadAttachment,
}: {
  botId?: string;
  botName: string;
  timelineStore?: BotTimelineStore;
  draft: string;
  /** 外部草稿写入（如「带入追问」「引用」）递增该版本号，避免上一条发送完成时误清新草稿。 */
  draftVersion?: number;
  onDraftChange: (next: string) => void;
  chips: BotComposerChip[];
  onChipsChange: (next: BotComposerChip[]) => void;
  busy: boolean;
  busyLabel?: string;
  waking?: boolean;
  blockedByUnknown?: boolean;
  disabled?: boolean;
  grantedDevices: BotDeviceGrantView[];
  onSend: (composedText: string) => Promise<BotSendOutcome>;
  onInterrupt: () => void;
  onUploadAttachment: (params: UploadAttachmentParams) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const live = useBotLiveTimeline(timelineStore, botId ?? "");
  const effectiveBusy = Boolean(busy || live.activity?.active || live.streaming);
  const rawBusyLabel = busyLabel ?? live.activity?.label;
  const effectiveBusyLabel = rawBusyLabel
    ? humanizeBotActivity(rawBusyLabel, live.activity?.phase)
    : undefined;
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const chipSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const draftRevRef = useRef(0);
  const externalDraftVersionRef = useRef(draftVersion);
  externalDraftVersionRef.current = draftVersion;

  const [sendingLocal, setSendingLocal] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  const [noteDialogOpen, setNoteDialogOpen] = useState(false);
  const [noteFilename, setNoteFilename] = useState("");
  const [noteContent, setNoteContent] = useState("");
  const [noteRemark, setNoteRemark] = useState("");

  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [fileNote, setFileNote] = useState("");
  const [deviceMenuOpen, setDeviceMenuOpen] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [draft]);

  const updateDraft = (next: string) => {
    draftRevRef.current += 1;
    onDraftChange(next);
  };

  const updateChips = (next: BotComposerChip[]) => {
    draftRevRef.current += 1;
    onChipsChange(next);
  };

  const getDraftVersion = () => `${draftRevRef.current}:${externalDraftVersionRef.current}`;

  const handleSend = async () => {
    if (sendingLocal || blockedByUnknown || disabled) return;
    const trimmed = draft.trim();
    const chipParts = chips.map((c) => c.content.trim()).filter(Boolean);
    const composed = [...chipParts, trimmed].filter(Boolean).join("\n\n");
    if (!composed) return;

    const sendVer = getDraftVersion();
    setSendingLocal(true);
    try {
      const outcome = await onSend(composed);
      // 仅在原草稿版本（含外部「带入追问/引用」写入）未改动、当前组件仍挂载且服务端明确确认已送达时清空输入框；
      // 失败或未知提交状态保留原草稿与标签，避免丢失输入或引发盲目重发。
      if (mountedRef.current && outcome === "sent" && getDraftVersion() === sendVer) {
        onDraftChange("");
        onChipsChange([]);
      }
    } catch {
      // 捕获通道异常，保留草稿不变。
    } finally {
      if (mountedRef.current) setSendingLocal(false);
    }
  };

  const hasContent = Boolean(draft.trim() || chips.length);
  const canSend = Boolean(hasContent && !blockedByUnknown && !sendingLocal);
  // 与主会话 Composer 保持同一交互语法：仅在 Bot 运行中且输入框为空时显示「停止」，有输入即刻切回「发送」以支持实时 Steer / 排队。
  const showStop = Boolean(effectiveBusy && !hasContent && !sendingLocal);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || composingRef.current || e.keyCode === 229) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (canSend && !disabled && !uploading) void handleSend();
      return;
    }
    if (e.key === "Escape" && showStop && !disabled) {
      e.preventDefault();
      onInterrupt();
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.length > 0) {
      e.preventDefault();
      queueFileForUpload(files[0]!);
      return;
    }
    const text = e.clipboardData?.getData("text/plain") ?? "";
    if (text.trim().length >= LONG_PASTE_THRESHOLD) {
      e.preventDefault();
      const id = `paste-${++chipSeqRef.current}`;
      updateChips([
        ...chips,
        {
          id,
          kind: "paste",
          label: `粘贴内容 · ${text.trim().length} 字`,
          content: text.trim(),
        },
      ]);
    }
  };

  const queueFileForUpload = (file: File) => {
    setUploadError(null);
    if (file.size > MAX_RAW_UPLOAD_BYTES) {
      setUploadError(
        "单个文件不能超过 680 KB（受本机实时代理单帧 1 MiB 上限约束），请压缩或拆分后重试。",
      );
      return;
    }
    setPendingFile(file);
    setFileNote("");
  };

  const handleConfirmFileUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingFile || uploading) return;
    setUploading(true);
    setUploadError(null);
    try {
      const contentBase64 = await readFileAsBase64(pendingFile);
      const payload: UploadAttachmentParams = {
        filename: pendingFile.name,
        contentBase64,
        mimeType: pendingFile.type || "application/octet-stream",
        note: fileNote.trim() || undefined,
      };
      if (utf8ByteLength(JSON.stringify(payload)) > MAX_ENCODED_PAYLOAD_BYTES) {
        setUploadError("编码后的文件载荷超过本机代理单帧上限，请压缩文件后重试。");
        return;
      }
      const ok = await onUploadAttachment(payload);
      if (mountedRef.current && ok) setPendingFile(null);
    } catch (err) {
      if (mountedRef.current) {
        setUploadError(formatUserError(err, { summary: "上传失败" }).summary);
      }
    } finally {
      if (mountedRef.current) setUploading(false);
    }
  };

  const handleConfirmTextNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (uploading || !noteContent.trim()) return;
    setUploading(true);
    setUploadError(null);
    try {
      const payload: UploadAttachmentParams = {
        filename: noteFilename.trim() || "note.md",
        textContent: noteContent,
        mimeType: "text/markdown",
        note: noteRemark.trim() || undefined,
      };
      if (utf8ByteLength(JSON.stringify(payload)) > MAX_ENCODED_PAYLOAD_BYTES) {
        setUploadError("文本资料超过单次传输上限（约 900 KB），请拆分后上传。");
        return;
      }
      const ok = await onUploadAttachment(payload);
      if (mountedRef.current && ok) {
        setNoteDialogOpen(false);
        setNoteFilename("");
        setNoteContent("");
        setNoteRemark("");
      }
    } finally {
      if (mountedRef.current) setUploading(false);
    }
  };

  const selectDeviceTarget = (grant: BotDeviceGrantView, project?: DeviceProjectInfo) => {
    const id = `dev-${++chipSeqRef.current}`;
    const label = project ? `${grant.device.name} · ${project.name}` : grant.device.name;
    const content = project
      ? `[指定本机电脑：${grant.device.name} (${grant.device.id}) | 指定项目：${project.name} (${project.path})]`
      : `[指定本机电脑：${grant.device.name} (${grant.device.id})]`;
    updateChips([
      ...chips.filter((c) => c.kind !== "device"),
      { id, kind: "device", label, content },
    ]);
    setDeviceMenuOpen(false);
  };

  return (
    <div
      className={dragging ? "bot-composer-wrap is-dragging" : "bot-composer-wrap"}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const file = e.dataTransfer?.files?.[0];
        if (file) queueFileForUpload(file);
      }}
    >
      {uploadError && <Callout tone="danger">{uploadError}</Callout>}

      {chips.length > 0 && (
        <div className="bot-composer-chips">
          {chips.map((chip) => (
            <span key={chip.id} className="bot-composer-chip">
              {chip.kind === "device" ? <Laptop size={12} /> : <FileText size={12} />}
              <span>{chip.label}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("bots.composerExtra.removeChip")}
                onClick={() => updateChips(chips.filter((c) => c.id !== chip.id))}
              >
                <X size={11} />
              </Button>
            </span>
          ))}
        </div>
      )}

      <div
        className={
          effectiveBusy && !blockedByUnknown && hasContent
            ? "bot-composer-box is-steering"
            : "bot-composer-box"
        }
      >
        <div className="bot-composer-editor">
          <Textarea
            ref={inputRef}
            variant="bare"
            rows={2}
            value={draft}
            disabled={disabled || sendingLocal}
            placeholder={
              blockedByUnknown
                ? t("bots.composer.unknownPlaceholder")
                : waking
                  ? t("bots.composer.wakingPlaceholder")
                  : t("bots.chat.placeholder", { name: botName })
            }
            onChange={(e) => updateDraft(e.target.value)}
            onPaste={handlePaste}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={handleKeyDown}
            data-testid="bot-chat-input"
          />
        </div>

        <div className="bot-composer-toolbar">
          <div className="bot-composer-leading">
            <div className="bot-hidden-file-input">
              <Input
                ref={fileInputRef}
                type="file"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) queueFileForUpload(file);
                  e.target.value = "";
                }}
              />
            </div>
            <Button
              type="button"
              variant="ghost-subtle"
              size="icon"
              aria-label={t("bots.chat.attachFile")}
              title={t("bots.chat.attachFile")}
              disabled={disabled || uploading || blockedByUnknown}
              onClick={() => fileInputRef.current?.click()}
              data-testid="bot-upload-file-btn"
            >
              <Paperclip size={16} />
            </Button>

            <Button
              type="button"
              variant="ghost-subtle"
              size="icon"
              aria-label={t("bots.composerExtra.newTextNote")}
              title={t("bots.composerExtra.newTextNote")}
              disabled={disabled || uploading || blockedByUnknown}
              onClick={() => setNoteDialogOpen(true)}
              data-testid="bot-upload-note-btn"
            >
              <FileText size={16} />
            </Button>

            {grantedDevices.length > 0 && (
              <Popover open={deviceMenuOpen} onOpenChange={setDeviceMenuOpen}>
                <PopoverTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost-subtle"
                      size="icon"
                      aria-label={t("bots.chat.pickDevice")}
                      title={t("bots.chat.pickDevice")}
                      disabled={disabled || blockedByUnknown}
                      data-testid="bot-pick-device-btn"
                    >
                      <Laptop size={16} />
                    </Button>
                  }
                />
                <PopoverContent align="start" side="top">
                  <div className="bot-device-picker">
                    <p className="bot-device-picker-title">
                      {t("bots.composerExtra.devicePickerTitle")}
                    </p>
                    {grantedDevices.map((grant) => (
                      <div key={grant.device.id} className="bot-device-picker-group">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          align="start"
                          className="w-full"
                          onClick={() => selectDeviceTarget(grant)}
                        >
                          <Laptop size={13} />
                          <span>{grant.device.name}</span>
                          <Badge tone={grant.device.online ? "success" : "neutral"}>
                            {grant.device.online
                              ? t("bots.header.capDeviceOnline")
                              : t("bots.header.capDeviceOffline")}
                          </Badge>
                        </Button>
                        {grant.device.projects.length > 0 && (
                          <div className="bot-device-picker-projects">
                            {grant.device.projects.map((proj) => (
                              <Button
                                key={proj.path}
                                type="button"
                                variant="surface"
                                size="chip"
                                onClick={() => selectDeviceTarget(grant, proj)}
                              >
                                {proj.name}
                              </Button>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </PopoverContent>
              </Popover>
            )}
            {blockedByUnknown ? (
              <span className="bot-live-steer-inline" role="status">
                <span className="bot-cap-dot is-warn" aria-hidden="true" />
                <span className="bot-live-steer-copy">{t("bots.composer.draftLockedHint")}</span>
              </span>
            ) : effectiveBusy ? (
              <span
                className={
                  hasContent ? "bot-live-steer-inline is-steering" : "bot-live-steer-inline"
                }
                role="status"
                data-testid="bot-live-steer-bar"
              >
                <span
                  className={hasContent ? "bot-live-steer-dot is-steering" : "bot-live-steer-dot"}
                  aria-hidden="true"
                />
                <span className="bot-live-steer-copy">
                  {hasContent
                    ? t("bots.chat.liveSteerActive")
                    : t("bots.chat.liveSteerHint", {
                        label: effectiveBusyLabel?.trim() || t("bots.sidebar.working"),
                      })}
                </span>
              </span>
            ) : waking ? (
              <span className="bot-live-steer-inline" role="status">
                <span className="bot-live-steer-dot" aria-hidden="true" />
                <span className="bot-live-steer-copy">{t("bots.composer.wakingHint")}</span>
              </span>
            ) : null}
          </div>

          <div className="bot-composer-actions">
            {showStop ? (
              <Button
                type="button"
                size="icon"
                variant="secondary"
                shape="pill"
                className="size-8"
                aria-label={t("bots.chat.stop")}
                title={t("bots.composerExtra.stopShortcut")}
                onClick={onInterrupt}
                data-testid="bot-stop-button"
              >
                <Square size={14} />
              </Button>
            ) : (
              <Button
                type="button"
                size="icon"
                shape="pill"
                className="size-8"
                aria-label={t("bots.chat.send")}
                title={t("bots.chat.send")}
                disabled={!canSend || disabled || uploading}
                onClick={() => void handleSend()}
                data-testid="bot-send-button"
              >
                <ArrowUp size={16} />
              </Button>
            )}
          </div>
        </div>
      </div>

      <Dialog open={Boolean(pendingFile)} onOpenChange={(open) => !open && setPendingFile(null)}>
        <DialogContent size="sm" data-testid="bot-file-upload-dialog">
          <DialogHeader>
            <DialogTitle>{t("bots.composerExtra.uploadFileTitle", { name: botName })}</DialogTitle>
            <DialogDescription>{t("bots.composerExtra.uploadFileDesc")}</DialogDescription>
          </DialogHeader>
          {pendingFile && (
            <form className="bot-form-stack" onSubmit={(e) => void handleConfirmFileUpload(e)}>
              <div className="bot-file-summary">
                <Upload size={15} />
                <span>{pendingFile.name}</span>
                <Badge tone="neutral">{Math.max(1, Math.round(pendingFile.size / 1024))} KB</Badge>
              </div>
              <label className="bot-field">
                <span className="bot-field-label">{t("bots.composerExtra.fileNoteLabel")}</span>
                <Input
                  value={fileNote}
                  onChange={(e) => setFileNote(e.target.value)}
                  placeholder={t("bots.composerExtra.fileNotePlaceholder")}
                />
              </label>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={uploading}
                  onClick={() => setPendingFile(null)}
                >
                  {t("bots.composerExtra.cancelUpload")}
                </Button>
                <Button type="submit" disabled={uploading} data-testid="bot-file-upload-confirm">
                  {uploading
                    ? t("bots.composerExtra.uploading")
                    : t("bots.composerExtra.confirmUpload")}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={noteDialogOpen} onOpenChange={setNoteDialogOpen}>
        <DialogContent size="md" data-testid="bot-note-upload-dialog">
          <DialogHeader>
            <DialogTitle>{t("bots.composerExtra.uploadNoteTitle", { name: botName })}</DialogTitle>
            <DialogDescription>{t("bots.composerExtra.uploadNoteDesc")}</DialogDescription>
          </DialogHeader>
          <form className="bot-form-stack" onSubmit={(e) => void handleConfirmTextNote(e)}>
            <label className="bot-field">
              <span className="bot-field-label">{t("bots.composerExtra.noteFilenameLabel")}</span>
              <Input
                value={noteFilename}
                onChange={(e) => setNoteFilename(e.target.value)}
                placeholder={t("bots.composerExtra.noteFilenamePlaceholder")}
              />
            </label>
            <label className="bot-field">
              <span className="bot-field-label">{t("bots.composerExtra.noteContentLabel")}</span>
              <Textarea
                rows={6}
                value={noteContent}
                onChange={(e) => setNoteContent(e.target.value)}
                placeholder={t("bots.composerExtra.noteContentPlaceholder")}
                data-testid="bot-note-content-input"
              />
            </label>
            <label className="bot-field">
              <span className="bot-field-label">{t("bots.composerExtra.noteRemarkLabel")}</span>
              <Input
                value={noteRemark}
                onChange={(e) => setNoteRemark(e.target.value)}
                placeholder={t("bots.composerExtra.noteRemarkPlaceholder")}
              />
            </label>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={uploading}
                onClick={() => setNoteDialogOpen(false)}
              >
                {t("bots.composerExtra.skipUpload")}
              </Button>
              <Button
                type="submit"
                disabled={uploading || !noteContent.trim()}
                data-testid="bot-note-upload-confirm"
              >
                {uploading
                  ? t("bots.composerExtra.uploading")
                  : t("bots.composerExtra.saveAndSend")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
