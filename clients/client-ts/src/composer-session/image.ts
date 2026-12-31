export type ImageSize = { width: number; height: number };

export function computeImageDisplaySize(naturalW: number, naturalH: number, maxW: number, maxH: number): ImageSize {
  if (![naturalW, naturalH].every(n => Number.isFinite(n) && n > 0))
    return { width: maxW, height: maxH };
  const scale = Math.min(maxW / naturalW, maxH / naturalH);
  return { width: Math.max(1, Math.round(naturalW * scale)), height: Math.max(1, Math.round(naturalH * scale)) };
}

// Read only the encoded header. Desktop paste supports PNG, GIF, WebP and JPEG.
// The native decoder may not be available until after the first layout.
export function imageHeaderSize(bytes: string): ImageSize | undefined {
  const byte = (at: number) => bytes.charCodeAt(at);
  const be = (at: number) => byte(at) * 256 + byte(at + 1);
  const le = (at: number) => byte(at) + byte(at + 1) * 256;
  const size = (width: number, height: number) =>
    width > 0 && height > 0 ? { width, height } : undefined;
  if (bytes.startsWith("\x89PNG\r\n\x1a\n") && bytes.slice(12, 16) === "IHDR")
    return size(be(16) * 65536 + be(18), be(20) * 65536 + be(22));
  if (/^GIF8[79]a/.test(bytes)) return size(le(6), le(8));
  if (bytes.startsWith("RIFF") && bytes.slice(8, 12) === "WEBP") {
    const kind = bytes.slice(12, 16);
    if (kind === "VP8X") return size(1 + le(24) + byte(26) * 65536, 1 + le(27) + byte(29) * 65536);
    if (kind === "VP8 " && bytes.length >= 30) return size(le(26) & 0x3fff, le(28) & 0x3fff);
    if (kind === "VP8L" && bytes.length >= 25)
      return size(1 + (le(21) & 0x3fff), 1 + (le(22) >> 6) + ((byte(24) & 15) << 10));
  }
  if (!bytes.startsWith("\xff\xd8")) return;
  let pos = 2;
  while (pos + 8 < bytes.length && byte(pos) === 255) {
    while (byte(pos) === 255) pos++;
    const marker = byte(pos++);
    const length = be(pos);
    if (marker === 0xda || marker === 0xd9 || length < 2) return;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return size(be(pos + 5), be(pos + 3));
    pos += length;
  }
}
