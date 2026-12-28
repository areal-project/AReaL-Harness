import { expect, open, test } from "nsh/test";
import { pairingMatrix, pairingColors } from "../features/settings/pages/PairingQR";

test("QR encodes a UTF-8 byte payload with medium correction and four modules of quiet zone", () => {
  const matrix = pairingMatrix("https://example.org/pair#code=abc123");
  expect(matrix.length).toBe(37);
  expect(matrix.every((row) => row.length === 37)).toBe(true);
  expect(matrix.slice(0, 4).flat().some(Boolean)).toBe(false);
  expect(matrix.every((row) => !row.slice(0, 4).some(Boolean) && !row.slice(-4).some(Boolean))).toBe(true);
  expect(matrix[4].slice(4, 11).every(Boolean)).toBe(true);
  expect(matrix[5].slice(4, 11).map(Number).join("")).toBe("1000001");
  // 与 Electron 使用的 qrcode 1.5.4 byte / M / mask 0 对照整个矩阵，不含静区。
  const fingerprint = (rows: boolean[][]) => rows.slice(4, -4)
    .flatMap(row => row.slice(4, -4))
    .reduce((hash, cell) => Math.imul(hash ^ Number(cell), 16777619) >>> 0, 2166136261);
  expect(fingerprint(matrix)).toBe(582219753);
  expect(fingerprint(pairingMatrix("https://example.org/#配对123"))).toBe(564968249);
  expect(pairingMatrix("")).toEqual([]);
  expect(pairingMatrix("x".repeat(3000))).toEqual([]);
});
for (const colorScheme of ["light", "dark"] as const) {
  test("pairing QR is accessible only during an active invitation in " + colorScheme, async () => {
    const app = await open("./visual/ProdSettingsSlice5AMobileDiagApp.tsx", {
      platform: "macos", width: 1120, height: 860, colorScheme,
    });
    const qr = "id:settings.mobile.pair.qr";
    await app.waitFor("id:settings.mobile.pair.start");
    expect(app.count(qr)).toBe(0);
    await app.press("id:settings.mobile.pair.start");
    await app.waitFor(qr);
    expect(app.accessibility(qr)?.role).toBe("image");
    expect(app.accessibility(qr)?.label).toBe("Phone pairing QR code");
    expect(pairingColors).toEqual({ paper: "#ffffff", ink: "#1a1c1f" });
    await app.press("id:settings.mobile.pair.cancel");
    await app.waitFor(qr, { state: "gone" });
  });
}
