import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const repo = join(root, "../..");
const sources = ["clients/gui", "packages/ui-tokens", "packages/browser-automation"];
const inCI =
  process.env.GITHUB_ACTIONS === "true" || ![undefined, "", "0", "false"].includes(process.env.CI);
const base = process.env.AREAL_CHECK_BASE || process.env.AREAL_DESIGN_BASE;
assert.ok(!inCI || base, "CI requires AREAL_CHECK_BASE or AREAL_DESIGN_BASE");

const git = (args) =>
  execFileSync("git", ["--no-optional-locks", ...args], {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
const revision = git([
  "rev-parse",
  "--verify",
  "--end-of-options",
  `${base || "HEAD"}^{commit}`,
]).trim();
const files = [
  ...new Set(
    [
      git([
        "diff",
        "--relative",
        "--name-only",
        "-z",
        "--no-renames",
        "--diff-filter=ACMT",
        revision,
        "--",
        ...sources,
      ]),
      git(["ls-files", "--others", "--exclude-standard", "-z", "--", ...sources]),
    ]
      .join("\0")
      .split("\0")
      .filter(Boolean),
  ),
]
  .filter((file) => lstatSync(join(repo, file), { throwIfNoEntry: false })?.isFile())
  .sort()
  // vp 对工作区外的绝对路径不应用格式忽略规则。生成物由 verify:ui 校验。
  .filter(
    (file) =>
      !file.startsWith("packages/ui-tokens/src/generated/") &&
      file !== "packages/ui-tokens/token-reference.md",
  )
  .map((file) =>
    file.startsWith("clients/gui/") ? "./" + file.slice("clients/gui/".length) : join(repo, file),
  );

const vp = fileURLToPath(new URL("../node_modules/vite-plus/bin/vp", import.meta.url));
if (files.length === 0) {
  console.log("No changed GUI files to check.");
  process.exit(0);
}

const result = spawnSync(
  process.execPath,
  [vp, "check", "--no-error-on-unmatched-pattern", ...process.argv.slice(2), ...files],
  { cwd: root, stdio: "inherit" },
);
if (result.error) throw result.error;
if (result.signal) console.error(`vp check terminated by ${result.signal}`);
process.exit(result.status ?? 1);
