import { imageHeaderSize, type ImageSize } from "../../../../client-ts/src/composer-session/image.ts";
import type { Attachment, Preview, Upload } from "../types";

// 缩略图只跟随本次草稿对象，既不把图片写入附件协议，也不在切换会话后保留全局 URL 表。
const images = new WeakMap<Upload | Attachment | Preview, string>();
const dimensions = new WeakMap<Upload | Attachment | Preview, ImageSize>();

export function imageSource(file: Upload | Attachment | Preview) {
  if (!file.mimeType.startsWith("image/")) return;
  if (!("chunks" in file)) return images.get(file);
  if (!file.chunks.length) return;
  if (images.has(file)) return images.get(file);
  // 原生选择器的 256 KiB 分片可能各自有补位，不能直接拼接带内部等号的 base64。
  let encoded: string;
  try {
    encoded = file.chunks.some((chunk, i) => i < file.chunks.length - 1 && chunk.endsWith("="))
      ? btoa(file.chunks.map(chunk => atob(chunk)).join(""))
      : file.chunks.join("");
  } catch {
    // 损坏的本地缩略图不能覆盖已确认的上传回执。
    return;
  }
  const src = "data:" + file.mimeType + ";base64," + encoded;
  images.set(file, src);
  try {
    const header = atob(encoded.slice(0, file.mimeType === "image/jpeg" ? 349524 : 48));
    const size = imageHeaderSize(header);
    if (size) dimensions.set(file, size);
  } catch {
    // Malformed headers use the same fixed placeholder before and after upload.
  }
  return src;
}

export function rememberImage(file: Upload | Preview, attachment: Attachment) {
  const src = imageSource(file);
  if (src && file.mimeType === attachment.mimeType) {
    images.set(attachment, src);
    const size = dimensions.get(file);
    if (size) dimensions.set(attachment, size);
  }
}

export function localImage(file: Attachment | Upload) {
  const src = imageSource(file);
  if (!src) return;
  return { src, size: dimensions.get(file), uri: "url" in file ? file.url : undefined };
}
