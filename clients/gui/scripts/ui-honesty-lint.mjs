// 界面只说用户能认出的事：用户文案不外露内部用语和状态。存量写进基线，只减不增。
//   node scripts/ui-honesty-lint.mjs           检查：出现基线外的新问题就失败
//   node scripts/ui-honesty-lint.mjs --write   重写基线（只允许删掉已修好的条目）
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const baselinePath = resolve(root, "design-system/ui-honesty-baseline.json");
const han = /\p{Script=Han}/u;

// 实现层用词：用户不需要知道这些就能完成操作。诊断页和问题反馈的词条不受限。
export const INTERNAL_TERMS = [
  "Core",
  "Host",
  "Store",
  "revision",
  "generation",
  "快照",
  "受理",
  "回执",
  "实例",
  "观察",
  "核对",
];
const DIAGNOSTIC_KEYS =
  /^(?:settings\.diagnostics\.|bugReport\.|settings\.pluginCenter\.(?:snapshotScope|doctor|pluginDoctor|readDoctorReport))/;
// 用显示文字当编号：改名、改语言或改形态时会出现同一个东西两个编号。
const ID_CALLS =
  /\b(?:showPanel|selectPanel|onPanel|setPanel|retainSelectedTab|setSettingsTab|exposePanel)\(\s*["'`]([^"'`]*\p{Script=Han}[^"'`]*)["'`]/gu;
const ID_COMPARE = /[!=]==\s*["']([^"']*\p{Script=Han}[^"']*)["']/gu;
const LOCALE_DATE = /\.(?:toLocaleString|toLocaleDateString|toLocaleTimeString)\(\)/g;
// 视图只读呈现器给出的用户状态，不直接读 Host/Core 的连接与加载字段。
const INTERNAL_STATE =
  /\b(?:hostState|summariesLoaded|summariesFreshness)\b|\bstate\??\.connected\b/g;
// R-COPY-002 错误对象的原始文字只能经 renderer/src/errors/errorCopy.ts 进“查看详情”。
const RAW_ERROR =
  /\(\w+\s+as\s+Error\)\??\.message\b|\b\w*(?:[eE]rror|[cC]ause|[fF]ailure)\??\.message\b|\b(?:err|e)\.message\b|\bString\(\s*(?:\w*[eE]rror|\w*[cC]ause|err|e|reason)\s*\)|\bJSON\.stringify\(\s*[\w.?]*(?:[eE]rror|[cC]ause)\b/g;
const RAW_ERROR_OK = /\braw-error-ok\s*:\s*\S/;
// Host 源码里作为错误抛出或返回的码（含 wire::error、结构化 failure helper 与 CODES 常量表）。
const HOST_CODE =
  /(?:bail!|anyhow!|\.context)\(\s*"([A-Z][A-Z0-9_]{3,})"|\bensure!\([^;]*?,\s*"([A-Z][A-Z0-9_]{3,})"\s*,?\s*\)|"code"\s*:\s*"([A-Z][A-Z0-9_]{3,})"|\b(?:[a-z0-9_]+::)?(?:route_)?failure\(\s*"([A-Z][A-Z0-9_]{3,})"\s*,|\b(?:crate::)?wire::error\(\s*"([A-Z][A-Z0-9_]{3,})"\s*,/g;
const HOST_CODE_SLICE =
  /\bconst\s+[A-Z0-9_]*CODES[A-Z0-9_]*\s*:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\]/g;

export function extractHostErrorCodes(source) {
  const prod = source.split("#[cfg(test)]")[0];
  const codes = new Set();
  for (const match of prod.matchAll(HOST_CODE)) {
    const found = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5];
    if (found) codes.add(found);
  }
  for (const slice of prod.matchAll(HOST_CODE_SLICE)) {
    for (const item of slice[1].matchAll(/"([A-Z][A-Z0-9_]{3,})"/g)) codes.add(item[1]);
  }
  return codes;
}

export function collectRawErrorFindings(rawSource) {
  const lines = rawSource.split("\n");
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) continue;
    const prev = i > 0 ? lines[i - 1] : "";
    const approved =
      RAW_ERROR_OK.test(line) || (/^\s*(?:\/\/|\/\*)/.test(prev) && RAW_ERROR_OK.test(prev));
    if (approved) continue;
    const stripped = line.replace(/\/\/.*$/, "");
    for (const match of stripped.matchAll(RAW_ERROR)) hits.push(match[0]);
  }
  return hits;
}
// 显而易见的交互提示（AI slop）：禁止在表格或滚动容器下渲染“横向滚动查看其余列”等冗余教学文案。
const REDUNDANT_SCROLL_HINT =
  /^(?:横向|左右|上下)?(?:滚动|滑动)查看(?:其余|更多)|^scroll\s+horizontally\s+(?:for|to\s+see)\s+more/i;
const TEXT_ASSERTION = /getByText\(\s*["'`]([^"'`]*\p{Script=Han}[^"'`]*)["'`]/gu;

function fingerprint(seen, file, kind, snippet) {
  const identity = `${file}\0${kind}\0${snippet}`;
  const occurrence = (seen.get(identity) ?? 0) + 1;
  seen.set(identity, occurrence);
  return createHash("sha256").update(identity).update(String(occurrence)).digest("hex");
}

async function files(dir, accept) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = resolve(entry.parentPath, entry.name);
    if (!/node_modules|\/design-system\//.test(path) && accept(path)) out.push(path);
  }
  return out.sort();
}

function messageEntries(source) {
  return [...source.matchAll(/"([\w.-]+)":\s*\{\s*"zh-CN":\s*"((?:[^"\\]|\\.)*)"/g)].map(
    ([, key, text]) => ({ key, text }),
  );
}

function code(source) {
  return source
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line))
    .join("\n");
}

export async function collectUiHonesty() {
  const seen = new Map();
  const findings = [];
  const add = (file, kind, snippet) =>
    findings.push({ file, kind, snippet, fingerprint: fingerprint(seen, file, kind, snippet) });
  const messages = resolve(root, "renderer/src/i18n/messages");
  const copy = new Set();
  for (const path of await files(messages, (p) => p.endsWith(".ts"))) {
    const file = relative(root, path);
    for (const { key, text } of messageEntries(await readFile(path, "utf8"))) {
      copy.add(text);
      if (DIAGNOSTIC_KEYS.test(key)) continue;
      const term = INTERNAL_TERMS.find((word) => text.includes(word));
      if (term) add(file, "internal-term", `${key}: ${term}`);
      if (REDUNDANT_SCROLL_HINT.test(text.trim()))
        add(file, "redundant-scroll-hint", `${key}: ${text}`);
    }
  }
  const renderer = resolve(root, "renderer/src");
  for (const path of await files(
    renderer,
    (p) => /\.tsx?$/.test(p) && !/\.test\.|\/i18n\//.test(p),
  )) {
    const file = relative(root, path);
    const rawSource = await readFile(path, "utf8");
    const source = code(rawSource);
    for (const match of source.matchAll(/["'`]([^"'`\n]*\p{Script=Han}[^"'`\n]*)["'`]/gu)) {
      copy.add(match[1]);
      if (REDUNDANT_SCROLL_HINT.test(match[1].trim()))
        add(file, "redundant-scroll-hint", match[1].trim());
    }
    for (const [, id] of source.matchAll(ID_CALLS)) add(file, "cjk-identifier", id);
    for (const [, id] of source.matchAll(ID_COMPARE)) add(file, "cjk-identifier", id);
    for (const match of source.matchAll(LOCALE_DATE)) add(file, "unlocalized-date", match[0]);
    if (!file.startsWith("renderer/src/errors/"))
      // 不上屏的读取（匹配、转封装、详情）在行尾或紧邻上一行注释写明 raw-error-ok: <原因>。
      for (const snippet of collectRawErrorFindings(rawSource))
        add(file, "raw-error-text", snippet);
    if (/\/(?:views|settings)\/[^/]+\.tsx$/.test(path))
      for (const match of source.matchAll(INTERNAL_STATE))
        add(file, "internal-state-in-view", match[0]);
  }
  // 每个 Host 错误码都要在错误文案表里登记，否则界面只能显示通用句子。
  const registry = await readFile(resolve(root, "renderer/src/errors/errorCopy.ts"), "utf8");
  const registered = new Set([...registry.matchAll(/^ {2}(\w+): \{/gm)].map((match) => match[1]));
  const hostCodes = new Set();
  for (const path of await files(resolve(root, "../../core/host/src"), (p) => p.endsWith(".rs")))
    if (!/_tests?\.rs$|\/tests?\//.test(path)) {
      const source = (await readFile(path, "utf8")).split("#[cfg(test)]")[0];
      for (const extracted of extractHostErrorCodes(source)) hostCodes.add(extracted);
      for (const match of code(source).matchAll(/["'`]([^"'`\n]*\p{Script=Han}[^"'`\n]*)["'`]/gu))
        copy.add(match[1]);
    }
  for (const hostCode of [...hostCodes].sort())
    if (!registered.has(hostCode))
      add("renderer/src/errors/errorCopy.ts", "unregistered-error-code", hostCode);
  // 后台与原生外壳的文案同样会上屏。
  for (const path of await files(resolve(root, "app/src"), (p) => /\.(?:c?js|ts)$/.test(p)))
    for (const match of code(await readFile(path, "utf8")).matchAll(
      /["'`]([^"'`\n]*\p{Script=Han}[^"'`\n]*)["'`]/gu,
    ))
      copy.add(match[1]);
  // 验收脚本按文字断言时，文字必须仍在产品里；否则测试在守护一段已删的文案。
  // 脚本自己造的夹具文字（在脚本里出现不止一次）和带插值的模板不算。
  const shipped = [...copy].join("\n");
  // 词条里的 {参数} 和 ICU 复数在断言里已经展开，按片段比对。
  const fragments = [...copy].flatMap((value) =>
    value.split(/\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/).filter((part) => han.test(part)),
  );
  const assembled = (text) =>
    text
      .split(/[\d.,]+|[A-Za-z][\w.-]*/)
      .filter((part) => han.test(part))
      .every(
        (part) => shipped.includes(part.trim()) || fragments.some((f) => f.includes(part.trim())),
      );
  for (const path of await files(resolve(root, "scripts"), (p) => p.endsWith("smoke.mjs"))) {
    const file = relative(root, path);
    const source = await readFile(path, "utf8");
    for (const [, text] of source.matchAll(TEXT_ASSERTION))
      if (
        han.test(text) &&
        !text.includes("${") &&
        source.split(text).length === 2 &&
        !shipped.includes(text) &&
        !assembled(text)
      )
        add(file, "stale-text-assertion", text);
  }
  return findings;
}

export function compareUiHonesty(findings, baseline) {
  const admitted = new Set(baseline.map((entry) => entry.fingerprint));
  return findings.filter((finding) => !admitted.has(finding.fingerprint));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const findings = await collectUiHonesty();
  const previous = await readFile(baselinePath, "utf8").then(JSON.parse, (error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (process.argv.includes("--write")) {
    if (previous && !process.argv.includes("--init")) {
      const added = compareUiHonesty(findings, previous);
      assert.deepEqual(added, [], "--write only removes fixed entries; fix new findings instead");
    }
    await writeFile(baselinePath, `${JSON.stringify(findings, null, 2)}\n`);
    console.log(JSON.stringify({ written: findings.length }));
  } else {
    assert.ok(previous, "missing design-system/ui-honesty-baseline.json");
    const added = compareUiHonesty(findings, previous);
    for (const finding of added)
      console.error(`${finding.file}: ${finding.kind}: ${finding.snippet}`);
    assert.equal(added.length, 0, "new user-facing internal state or copy");
    const counts = Object.fromEntries(
      [...new Set(findings.map((f) => f.kind))].map((kind) => [
        kind,
        findings.filter((f) => f.kind === kind).length,
      ]),
    );
    console.log(
      JSON.stringify({
        findings: findings.length,
        resolved: previous.length - findings.length,
        counts,
      }),
    );
  }
}
