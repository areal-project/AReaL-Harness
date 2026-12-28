import { Canvas, Text } from "nsh";
import { tr } from "../../../shared/i18n";
import { surfacePalette } from "../../../ui-kit/desktopTokens";

// ISO 18004，字节模式、M 级纠错。按版本索引的块数和每块校验字节数。
const blocks = [0,1,1,1,2,2,4,4,4,5,5,5,8,9,9,10,10,11,13,14,16,17,17,18,20,21,23,25,26,28,29,31,33,35,37,38,40,43,45,47,49];
const parity = [0,10,16,26,18,24,16,18,22,22,26,30,22,22,24,24,28,28,26,26,26,26,...Array<number>(19).fill(28)];
const alignmentCount = (version: number) => version === 1 ? 0 : Math.floor(version / 7) + 2;
function capacity(version: number) {
  const count = alignmentCount(version);
  const reserved = count ? 25 * (count * count - 3) - 10 * (count - 2) : 0;
  return Math.floor((16 * version ** 2 + 128 * version + 64 - reserved - (version >= 7 ? 36 : 0)) / 8);
}

function multiply(a: number, b: number) {
  let product = 0;
  while (b) {
    if (b & 1) product ^= a;
    a = (a << 1) ^ ((a & 128) ? 0x11d : 0);
    b >>= 1;
  }
  return product;
}

function interleave(bytes: Uint8Array, version: number) {
  const n = blocks[version], degree = parity[version];
  const size = capacity(version) - n * degree;
  const bits: number[] = [];
  function write(value: number, width: number) {
    for (let i = width - 1; i >= 0; i--) bits.push((value >> i) & 1);
  }
  write(4, 4);
  write(bytes.length, version < 10 ? 8 : 16);
  for (const value of bytes) write(value, 8);
  write(0, 4);
  const data = new Uint8Array(size);
  bits.forEach((bit, i) => { data[i >> 3] |= bit << (7 - i % 8); });
  for (let i = bits.length / 8; i < size; i++) data[i] = (i - bits.length / 8) % 2 ? 17 : 236;

  // Reed–Solomon 生成多项式与各块余式。较长的块排在末尾。
  const generator = [1];
  for (let i = 0, root = 1; i < degree; i++, root = multiply(root, 2)) {
    generator.push(0);
    for (let j = i + 1; j > 0; j--) generator[j] ^= multiply(root, generator[j - 1]);
  }
  let start = 0;
  const parts = Array.from({ length: n }, (_, i) => {
    const length = Math.floor(size / n) + Number(i >= n - size % n);
    const part = data.slice(start, start + length);
    start += length;
    const ecc = new Uint8Array(degree);
    for (const byte of part) {
      const lead = byte ^ ecc[0];
      for (let j = 0; j < degree; j++) ecc[j] = (ecc[j + 1] ?? 0) ^ multiply(lead, generator[j + 1]);
    }
    return { part, ecc };
  });
  const result: number[] = [];
  for (const key of ["part", "ecc"] as const) {
    for (let i = 0; i < parts[n - 1][key].length; i++) {
      for (const block of parts) if (i < block[key].length) result.push(block[key][i]);
    }
  }
  return result;
}

export function pairingMatrix(payload: string): boolean[][] {
  if (!payload || payload.length > 2331) return [];
  const bytes = new TextEncoder().encode(payload);
  const v = blocks.findIndex((count, i) => i > 0 &&
    capacity(i) - count * parity[i] >= bytes.length + (i < 10 ? 2 : 3));
  if (v < 0) return [];
  const data = interleave(bytes, v);
  const width = v * 4 + 17;
  const cells = Array.from({ length: width }, () => new Array<boolean | undefined>(width));
  function square(x: number, y: number, radius: number) {
    for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) {
      if (!cells[y + dy] || x + dx < 0 || x + dx >= width) continue;
      const ring = Math.max(Math.abs(dy), Math.abs(dx));
      cells[y + dy][x + dx] = radius === 4 ? ring !== 2 && ring !== 4 : ring !== 1;
    }
  }
  for (let i = 0; i < width; i++) cells[6][i] = cells[i][6] = i % 2 === 0;
  square(3, 3, 4);
  square(width - 4, 3, 4);
  square(3, width - 4, 4);
  const count = alignmentCount(v);
  const step = v === 32 ? 26 : Math.ceil((width - 13) / (2 * (count - 1))) * 2;
  const centers = Array.from({ length: count }, (_, i) => i ? width - 7 - step * (count - 1 - i) : 6);
  for (const x of centers) for (const y of centers) {
    if ((x === 6 && (y === 6 || y === width - 7)) || (y === 6 && x === width - 7)) continue;
    square(x, y, 2);
  }
  if (v >= 7) {
    let rem = v << 12;
    for (let i = 17; i >= 12; i--) if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12);
    for (let i = 0; i < 18; i++) {
      const x = width - 11 + i % 3, y = Math.floor(i / 3);
      cells[y][x] = cells[x][y] = Boolean(((v << 12) | rem) & (1 << i));
    }
  }
  // 格式信息固定为 M / 掩码 0，保留两份副本与暗模块。
  for (let i = 0; i < 15; i++) {
    const bit = Boolean(0x5412 & (1 << i));
    if (i < 8) cells[i < 6 ? i : i + 1][8] = cells[8][width - 1 - i] = bit;
    else cells[8][i === 8 ? 7 : 14 - i] = cells[width - 15 + i][8] = bit;
  }
  cells[width - 8][8] = true;
  let bit = 0, upward = true;
  for (let right = width - 1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let i = 0; i < width; i++) {
      const y = upward ? width - 1 - i : i;
      for (const x of [right, right - 1]) {
        if (cells[y][x] !== undefined) continue;
        cells[y][x] = Boolean(data[bit >> 3] & (128 >> (bit % 8))) !== ((x + y) % 2 === 0);
        bit++;
      }
    }
    upward = !upward;
  }
  return Array.from({ length: width + 8 }, (_, y) =>
    Array.from({ length: width + 8 }, (_, x) => cells[y - 4]?.[x - 4] === true));
}

export const pairingColors = { paper: surfacePalette("light").bg, ink: surfacePalette("light").text };
export function PairingQR(props: { payload: string }) {
  const matrix = pairingMatrix(props.payload);
  if (!matrix.length) return <Text>{tr("QR unavailable. Copy the pairing link instead.")}</Text>;
  const unit = Math.max(1, Math.floor(248 / matrix.length));
  const size = matrix.length * unit;
  return (
    <Canvas testID="settings.mobile.pair.qr" role="image" accessibilityLabel={tr("Phone pairing QR code")}
      style={{ width: size, height: size, alignSelf: "center", flexShrink: 0 }}
      draw={(ctx) => {
        ctx.fillStyle = pairingColors.paper;
        ctx.fillRect(0, 0, size, size);
        ctx.fillStyle = pairingColors.ink;
        matrix.forEach((row, y) => {
          for (let x = 0; x < row.length;) {
            if (!row[x]) { x++; continue; }
            const start = x;
            while (row[x]) x++;
            ctx.fillRect(start * unit, y * unit, (x - start) * unit, unit);
          }
        });
      }} />
  );
}
