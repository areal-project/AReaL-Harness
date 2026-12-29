import type { Attachment, Preview, Upload } from "../types";

// 缩略图只跟随本次草稿对象，既不把图片写入附件协议，也不在切换会话后保留全局 URL 表。
const images = new WeakMap<Upload | Attachment, string>();

export function imageSource(file: Upload | Attachment | Preview) {
  if (!file.mimeType.startsWith("image/")) return;
  if (!("chunks" in file)) return images.get(file);
  if (!file.chunks.length) return;
  if ("sizeBytes" in file && images.has(file)) return images.get(file);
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
  if ("sizeBytes" in file) images.set(file, src);
  return src;
}

export function rememberImage(file: Upload | Preview, attachment: Attachment) {
  const src = imageSource(file);
  if (src && file.mimeType === attachment.mimeType) images.set(attachment, src);
}
