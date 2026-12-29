import { readFile, stat } from "fs/promises";
import type { RichEditorPastedFiles } from "nsh/base";
import { signal, type ViewProps } from "nsh";
import { tr } from "../../../shared/i18n";
import type { Upload } from "../types";
import { bytesToUpload, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS } from "./uiHelpers";

type Drop = Parameters<NonNullable<ViewProps["onFileDrop"]>>[0];
export type ComposerFiles = Pick<RichEditorPastedFiles, "files" | "uris" | "tooLarge"> | Drop;
const sizeError = "Select regular nonempty files up to 16 MiB each";

export function composerFileDrop(accept: (event: Drop) => void) {
  const highlighted = signal(false);
  return {
    highlighted,
    enter(event: Parameters<NonNullable<ViewProps["onFileDragEnter"]>>[0]) {
      highlighted.set(Boolean(event.uris.length || event.mimeTypes.length));
    },
    leave() { highlighted.set(false); },
    drop(event: Drop) {
      highlighted.set(false);
      accept(event);
    },
  };
}

// Finder 只交付 URI。NSH 限定本次事件授权的文件，不需要通用目录读取权限。
async function readLocal(uri: string) {
  const url = new URL(uri);
  if (url.protocol !== "file:" || url.host || !url.pathname.startsWith("/")) throw Error("Invalid file URL");
  const path = decodeURIComponent(url.pathname);
  const info = await stat(path);
  if (!info.isFile() || !info.size || info.size > MAX_ATTACHMENT_BYTES) throw Error(sizeError);
  const data = await readFile(path);
  if (data.byteLength !== info.size) throw Error("File changed during selection");
  return { name: path.slice(path.lastIndexOf("/") + 1), data };
}

// 与原生选择器 uploads.rs 同样按内容识别。系统提供的 MIME 对代码和无扩展名文件不可靠。
function classify(data: Uint8Array): [Upload["type"], string] {
  const header = String.fromCharCode(...data.subarray(0, 12));
  if (header.startsWith("\x89PNG\r\n\x1a\n")) return ["image", "image/png"];
  if (header.startsWith("\xff\xd8\xff")) return ["image", "image/jpeg"];
  if (/^GIF8[79]a/.test(header)) return ["image", "image/gif"];
  if (header.startsWith("RIFF")) {
    if (header.slice(8) === "WEBP") return ["image", "image/webp"];
    if (header.slice(8) === "WAVE") return ["audio", "audio/wav"];
  } else if (header.startsWith("ID3") || (data[0] === 255 && (data[1] & 224) === 224)) {
    return ["audio", "audio/mpeg"];
  } else if (header.startsWith("%PDF-")) return ["file", "application/pdf"];
  else {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    if (!/^(SQLite format 3|Rar!)/.test(text) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text) &&
        String.fromCharCode(...data.subarray(257, 262)) !== "ustar") return ["file", "text/plain"];
  }
  throw Error("Unsupported attachment type");
}

export async function prepareFiles(event: ComposerFiles, existing: number) {
  const files: Upload[] = [];
  let warning = "tooLarge" in event && event.tooLarge.length ? sizeError : "";
  let remaining = 64 * 1024 * 1024;
  for (const item of [...event.files, ...event.uris]) {
    if (existing + files.length >= MAX_ATTACHMENTS) {
      warning = tr("Select up to 16 files");
      break;
    }
    try {
      let file;
      if (typeof item === "string") file = await readLocal(item);
      else if ("data" in item) file = item;
      else {
        if (!item.file || item.status === "tooLarge" || item.file.size > MAX_ATTACHMENT_BYTES) throw Error(sizeError);
        file = { name: item.name, data: new Uint8Array(await item.file.arrayBuffer()) };
      }
      const { name, data } = file;
      if (!data.byteLength || data.byteLength > MAX_ATTACHMENT_BYTES) throw Error(sizeError);
      if (data.byteLength > remaining) throw Error("Select up to 64 MiB in total");
      files.push(bytesToUpload(data, ...classify(data), name));
      remaining -= data.byteLength;
    } catch (e) {
      warning = e instanceof Error ? e.message : String(e);
    }
  }
  return { files, warning };
}
