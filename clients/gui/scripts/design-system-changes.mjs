import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cssFindings,
  tsxFindings,
  nativeControlFindings,
  implicitButtonFindings,
  layoutFindings,
} from "./design-system-rules.mjs";

const prefix = "clients/gui/renderer/src/";
const productionUI = (file) =>
  file.startsWith(prefix) &&
  /\.(?:css|tsx|jsx)$/.test(file) &&
  !file.startsWith(`${prefix}design-system/`);
function findings(file, source) {
  const result = file.endsWith(".css")
    ? cssFindings(source, file === `${prefix}styles.css`)
    : tsxFindings(source, false);
  // 基础控件所有者可实现原生元素，颜色/字号仍受同一增量约束。
  if (!file.endsWith(".css")) result.push(...nativeControlFindings(source));
  if (!/\.css$|\.(?:test|spec)\.[jt]sx$|\/(?:__tests__|generated|vendor)\//.test(file))
    result.push(...implicitButtonFindings(source));
  return result;
}
const fingerprint = (finding) => finding.key ?? finding.replace(/\s+/g, "");

export async function auditDesignChanges({
  repoRoot,
  base = process.env.AREAL_DESIGN_BASE || (process.env.GITHUB_ACTIONS === "true" ? null : "HEAD"),
} = {}) {
  const git = (args) =>
    execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
  repoRoot ??= git(["rev-parse", "--show-toplevel"]).trim();
  assert.ok(
    base,
    "GitHub Actions requires AREAL_DESIGN_BASE; HEAD would miss committed UI changes",
  );
  let revision;
  try {
    revision = git(["rev-parse", "--verify", `${base}^{commit}`]).trim();
  } catch {
    throw new Error(
      `Unavailable design audit base: ${base}. Fetch the base commit; do not skip the audit.`,
    );
  }

  // 同时比较已提交分支、索引和工作树；保留 Git 能识别的重命名来源。
  const entries = git([
    "diff",
    "--name-status",
    "-z",
    "--find-renames",
    "--diff-filter=ACMRT",
    revision,
    "--",
    prefix,
  ])
    .split("\0")
    .filter(Boolean);
  const candidates = new Map();
  for (let i = 0; i < entries.length;) {
    const status = entries[i++],
      oldPath = entries[i++];
    const file = status.startsWith("R") ? entries[i++] : oldPath;
    if (productionUI(file)) candidates.set(file, status === "A" ? null : oldPath);
  }
  for (const file of git(["ls-files", "--others", "--exclude-standard", "-z", "--", prefix])
    .split("\0")
    .filter(Boolean)) {
    if (productionUI(file)) candidates.set(file, null);
  }
  const violations = [];
  let existingFindings = 0;
  for (const [file, oldPath] of [...candidates].sort(([a], [b]) => a.localeCompare(b))) {
    // 仅在读取拆包前的 Git 快照时将旧 Button 入口映射到同一符号。
    // 仍按组件、完整 JSX 与出现次数逐条扣减，新增或改写的按钮必须明示 variant。
    const previous = oldPath
      ? findings(
          oldPath,
          git(["show", `${revision}:${oldPath}`]).replace(
            /(\bfrom\s*["'])(?:@areal\/ui|(?:\.\.?\/)+components\/ui\/button(?:\.js)?)(?=["'])/g,
            "$1@areal/ui-web",
          ),
        )
      : [];
    const remaining = new Map();
    for (const finding of previous) {
      const key = fingerprint(finding);
      remaining.set(key, (remaining.get(key) || 0) + 1);
    }
    const current = await readFile(join(repoRoot, file), "utf8");
    if (file.endsWith(".css") && oldPath !== file && !file.endsWith(".layout.css"))
      violations.push({ file, finding: "new renderer CSS must use .layout.css" });
    if (file.endsWith(".layout.css"))
      violations.push(...layoutFindings(current).map((finding) => ({ file, finding })));
    for (const finding of findings(file, current)) {
      const key = fingerprint(finding),
        count = remaining.get(key) || 0;
      if (count) {
        remaining.set(key, count - 1);
        existingFindings++;
      } else violations.push({ file, finding: finding.message ?? finding });
    }
  }
  return { base: revision, files: [...candidates.keys()].sort(), existingFindings, violations };
}

export async function verifyStyleExceptions({
  root = fileURLToPath(new URL("../", import.meta.url)),
} = {}) {
  const policy = JSON.parse(
    await readFile(join(root, "design-system/style-exceptions.json"), "utf8"),
  );
  assert.equal(policy.schemaVersion, 2, "unsupported style exception schema");
  assert.equal(policy.rootEntry, "renderer/src/styles.css");
  assert.deepEqual(policy.styles, [], "feature style exceptions are closed");
  const actual = (await readdir(join(root, "renderer/src"), { recursive: true }))
    .map((file) => file.replaceAll("\\", "/"))
    .filter(
      (file) =>
        file.endsWith(".css") &&
        !file.endsWith(".layout.css") &&
        !file.startsWith("design-system/"),
    )
    .map((file) => `renderer/src/${file}`)
    .sort();
  assert.deepEqual(actual, [policy.rootEntry], "only the app root may contain non-layout CSS");
  const entry = await readFile(join(root, policy.rootEntry), "utf8");
  // 应用入口仅含编译指令与全局主题变量，禁止借入口恢复组件样式。
  const body = entry
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@(import|source|plugin|layer|custom-variant)\s[^;]*;/g, "")
    .replace(
      /@utility cursor-pointer\s*\{\s*cursor:\s*var\(--interactive-cursor, pointer\);\s*\}/g,
      "",
    );
  assert.equal(
    body
      .replace(
        /(?:^|(?<=\}))\s*(?:@theme|:root|\.dark|\.theme-areal-(?:light|dark))\s*\{(?:\s*--[\w-]+\s*:[^{};]+;)*\s*\}/g,
        "",
      )
      .trim(),
    "",
    "app root accepts only theme declarations",
  );
  return { nonLayoutCssFiles: actual.length, legacyStyleExceptions: policy.styles.length };
}
