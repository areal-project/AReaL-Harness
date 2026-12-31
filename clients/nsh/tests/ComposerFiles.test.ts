import { expect, test } from "nsh/test";
import { composerFileDrop, prepareFiles } from "../features/chat/composer/fileInput";
import { MAX_ATTACHMENT_BYTES } from "../features/chat/composer/uiHelpers";
import { decodeBase64Chunks } from "../features/chat/chatFormat";

const file = (text: string) => ({ name: "same", mime: "application/octet-stream", data: new TextEncoder().encode(text) });

test("card highlights only a file drag and clears on leave or before delivering the drop", () => {
  const delivered: string[] = [];
  const card = composerFileDrop(event => {
    expect(card.highlighted()).toBe(false);
    delivered.push(...event.uris);
  });
  const files = { uris: ["file:///example.pdf"], mimeTypes: ["application/pdf"], links: [] };
  card.enter({ uris: [], mimeTypes: [], links: ["https://example.org"] });
  expect(card.highlighted()).toBe(false);
  card.enter(files);
  expect(card.highlighted()).toBe(true);
  card.leave();
  expect(card.highlighted()).toBe(false);
  expect(delivered.length).toBe(0);
  card.enter(files);
  card.drop({ ...files, files: [], modifiers: { control: false, alt: false, shift: false, platform: false, altGraph: false } });
  expect(delivered).toEqual(files.uris);
});

test("clipboard classifies by bytes and preserves order, duplicates and UTF-8 across chunks", async () => {
  const files = ["GIF89a", "GIF89a", "RIFF0000WEBP", "RIFF0000WAVE", "ID3", "%PDF-1.4", "const 中文 = 1;\n".repeat(4000)].map(file);
  const result = await prepareFiles({ files, uris: [], tooLarge: [] }, 0);
  expect(result.warning).toBe("");
  expect(result.files.map(f => f.mimeType)).toEqual([
    "image/gif", "image/gif", "image/webp", "audio/wav", "audio/mpeg", "application/pdf", "text/plain",
  ]);
  expect(result.files.map(f => f.type)).toEqual(["image", "image", "image", "audio", "audio", "file", "file"]);
  expect(new TextDecoder().decode(decodeBase64Chunks(result.files[6].chunks))).toBe(new TextDecoder().decode(files[6].data));
});

test("paste respects existing slots and skips oversize and unsupported files without losing valid siblings", async () => {
  const valid = file("GIF87a");
  const large = { ...valid, data: new Uint8Array(MAX_ATTACHMENT_BYTES + 1) };
  const batch = { files: [large, valid], uris: [], tooLarge: [] };
  const result = await prepareFiles(batch, 0);
  expect(result.warning).toContain("16 MiB");
  expect(result.files.length).toBe(1);
  const mixed = await prepareFiles({ ...batch, files: [file("invalid\0"), valid, valid] }, 15);
  expect(mixed.files.length).toBe(1);
  expect(mixed.warning).toContain("16");
  expect((await prepareFiles({ ...batch, files: Array(17).fill(valid) }, 0)).files.length).toBe(16);
  expect((await prepareFiles(batch, 16)).files.length).toBe(0);
});
