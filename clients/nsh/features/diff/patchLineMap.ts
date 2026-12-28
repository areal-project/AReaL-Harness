/** DiffView 的虚拟行与补丁真实行号之间的确定性映射。 */
export type PatchLineMap = {
  oldLines: string[];
  newLines: string[];
  oldVirtualToReal: number[];
  newVirtualToReal: number[];
  oldRealToVirtual: Map<number, number>;
  newRealToVirtual: Map<number, number>;
  oldRealToHunk: Map<number, number>;
  newRealToHunk: Map<number, number>;
};

const HUNK = /^@@ -([0-9]+)(?:,([0-9]+))? \+([0-9]+)(?:,([0-9]+))? @@/;

/** 解码 git diff 使用的引号路径。 */
export function unquoteGitPath(raw: string): string {
  const value = raw.trim();
  if (value === "/dev/null") return "";
  let decoded = value;
  if (decoded.startsWith('"') && decoded.endsWith('"')) {
    const body = decoded.slice(1, -1);
    const bytes: number[] = [];
    const encoder = new TextEncoder();
    const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
    for (const part of body.match(/\\[0-7]{3}|\\.|[^\\]+|\\$/gs) ?? []) {
      if (part.startsWith("\\") && part.length === 4) bytes.push(parseInt(part.slice(1), 8));
      else if (part.startsWith("\\") && part[1] in escapes) bytes.push(escapes[part[1]]);
      else {
        const text = part.startsWith("\\") && part.length > 1 ? part.slice(1) : part;
        for (const byte of encoder.encode(text)) bytes.push(byte);
      }
    }
    decoded = new TextDecoder().decode(new Uint8Array(bytes));
  }
  return decoded === "/dev/null" ? "" : decoded.replace(/^(?:a|b)\//, "");
}

export function patchPaths(patch: string): { oldPath: string; newPath: string }[] {
  const result: { oldPath: string; newPath: string }[] = [];
  let oldPath = "",
    newPath = "",
    inHunk = false;
  for (const raw of patch.split(/\r?\n/)) {
    if (raw.startsWith("diff --git ")) { oldPath = ""; newPath = ""; inHunk = false; continue; }
    if (HUNK.test(raw)) { inHunk = true; continue; }
    if (inHunk) continue;
    if (raw.startsWith("--- ")) oldPath = unquoteGitPath(raw.slice(4).split("\t", 1)[0]);
    else if (raw.startsWith("+++ ")) {
      newPath = unquoteGitPath(raw.slice(4).split("\t", 1)[0]);
      result.push({ oldPath, newPath });
      oldPath = "";
      newPath = "";
    }
  }
  return result;
}

/** 解析 unified patch，hunk 内的内容前缀决定 side。 */
export function buildPatchLineMap(patch: string): PatchLineMap {
  const oldLines: string[] = [],
    newLines: string[] = [];
  const oldVirtualToReal: number[] = [],
    newVirtualToReal: number[] = [];
  const oldRealToVirtual = new Map<number, number>(),
    newRealToVirtual = new Map<number, number>();
  const oldRealToHunk = new Map<number, number>(),
    newRealToHunk = new Map<number, number>();
  let oldRemain = 0,
    newRemain = 0,
    oldReal = 1,
    newReal = 1,
    hunk = -1;
  const lines = patch.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  for (const raw of lines) {
    const header = HUNK.exec(raw);
    if (header) {
      oldReal = Number(header[1]);
      newReal = Number(header[3]);
      oldRemain = Number(header[2] ?? 1);
      newRemain = Number(header[4] ?? 1);
      hunk += 1;
      continue;
    }
    if (oldRemain === 0 && newRemain === 0) continue;
    if (raw.startsWith("\\")) continue;
    const prefix = raw[0] ?? " ",
      content = raw.slice(1);
    if (prefix === " " && oldRemain > 0 && newRemain > 0) {
      const ov = oldLines.length,
        nv = newLines.length;
      oldLines.push(content);
      newLines.push(content);
      oldVirtualToReal.push(oldReal);
      newVirtualToReal.push(newReal);
      oldRealToVirtual.set(oldReal, ov);
      newRealToVirtual.set(newReal, nv);
      oldRealToHunk.set(oldReal, hunk);
      newRealToHunk.set(newReal, hunk);
      oldReal += 1;
      newReal += 1;
      oldRemain -= 1;
      newRemain -= 1;
    } else if (prefix === "-" && oldRemain > 0) {
      const ov = oldLines.length;
      oldLines.push(content);
      oldVirtualToReal.push(oldReal);
      oldRealToVirtual.set(oldReal, ov);
      oldRealToHunk.set(oldReal, hunk);
      oldReal += 1;
      oldRemain -= 1;
    } else if (prefix === "+" && newRemain > 0) {
      const nv = newLines.length;
      newLines.push(content);
      newVirtualToReal.push(newReal);
      newRealToVirtual.set(newReal, nv);
      newRealToHunk.set(newReal, hunk);
      newReal += 1;
      newRemain -= 1;
    }
  }
  return {
    oldLines,
    newLines,
    oldVirtualToReal,
    newVirtualToReal,
    oldRealToVirtual,
    newRealToVirtual,
    oldRealToHunk,
    newRealToHunk,
  };
}

export function realLineForVirtual(
  map: PatchLineMap,
  side: "old" | "new",
  line: number,
): number | undefined {
  return (side === "old" ? map.oldVirtualToReal : map.newVirtualToReal)[line];
}
export function virtualLineForReal(
  map: PatchLineMap,
  side: "old" | "new",
  line: number,
): number | undefined {
  return (side === "old" ? map.oldRealToVirtual : map.newRealToVirtual).get(line);
}
export function isRangeInSinglePatchHunk(
  map: PatchLineMap,
  side: "old" | "new",
  start: number,
  end: number,
): boolean {
  const lookup = side === "old" ? map.oldRealToHunk : map.newRealToHunk,
    lo = Math.min(start, end),
    hi = Math.max(start, end),
    first = lookup.get(lo);
  if (first === undefined) return false;
  for (let line = lo + 1; line <= hi; line += 1) if (lookup.get(line) !== first) return false;
  return true;
}
