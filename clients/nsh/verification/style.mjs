import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(import.meta.dirname, "..");
// 与 nsh-typecheck 共用锁定的开发工具，只解析第三方依赖，不加载 GUI 模块。
const require = createRequire(import.meta.url);
let ts;
try {
  ts = require("typescript");
} catch (error) {
  if (
    error.code !== "MODULE_NOT_FOUND" ||
    !error.message.startsWith("Cannot find module 'typescript'")
  )
    throw error;
  throw new Error(
    "NSH lint needs TypeScript. Install clients/gui dependencies with pnpm --dir clients/gui install --frozen-lockfile, then run npm --prefix clients/nsh run lint from the repository root.",
    { cause: error },
  );
}
const vp = dirname(require.resolve("vite-plus/package.json"));
const oxlint = join(dirname(require.resolve("oxlint/package.json", { paths: [vp] })), "bin/oxlint");

export function lint(files, cwd = root) {
  const result = spawnSync(
    process.execPath,
    [oxlint, "-c", join(cwd, "oxlint.nsh-style.json"), "--format=json", ...files],
    { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 1) throw Error(result.stderr || result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  const { diagnostics, number_of_files } = JSON.parse(result.stdout);
  if (result.status && !diagnostics.length) throw Error("Oxlint failed without diagnostics");
  if (number_of_files !== files.length)
    throw Error("Incomplete NSH lint: " + number_of_files + "/" + files.length);
  return diagnostics;
}

const layout =
  /^(?:gap|rowGap|columnGap|(?:min|max)(?:Width|Height)|width|height|top|right|bottom|left|inset\w*|(?:padding|margin)\w*|border\w*(?:Width|Radius)|flexBasis)$/;
export function measure(file, source) {
  const counts = { styles: 0, layoutNumbers: 0, overlaps: 0 };
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  function visit(node) {
    if (ts.isJsxAttributes(node)) {
      const attrs = node.properties.filter(ts.isJsxAttribute);
      const style = attrs.find((a) => a.name.text === "style")?.initializer;
      if (style && ts.isJsxExpression(style)) {
        counts.styles++;
        if (attrs.some((a) => a.name.text === "class" || a.name.text === "classList"))
          counts.overlaps++;
        const count = (child) => {
          if (ts.isPropertyAssignment(child) && layout.test(child.name.text)) {
            const value = child.initializer;
            if (
              ts.isNumericLiteral(value) ||
              (ts.isPrefixUnaryExpression(value) && ts.isNumericLiteral(value.operand))
            )
              counts.layoutNumbers++;
          }
          ts.forEachChild(child, count);
        };
        ts.forEachChild(style, count);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return counts;
}

export function checkBudget(counts, budget) {
  for (const [metric, value] of Object.entries(counts)) {
    if (!(value <= budget[metric]))
      throw Error(metric + " increased: " + value + " > " + budget[metric]);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = globSync("**/*.{ts,tsx}", {
    cwd: root,
    exclude: [
      "**/target/**",
      "**/node_modules/**",
      "types/**",
      "**/tests/**",
      "**/*.test.*",
      "**/*.d.ts",
    ],
  }).sort();
  const diagnostics = lint(files);
  for (const d of diagnostics) {
    const { line, column } = d.labels[0].span;
    console.error(d.filename + ":" + line + ":" + column, d.code, d.message);
  }
  if (diagnostics.length) process.exitCode = 1;
  const counts = { styles: 0, layoutNumbers: 0, overlaps: 0 };
  for (const file of files) {
    const metrics = measure(file, readFileSync(join(root, file), "utf8"));
    for (const key of Object.keys(counts)) counts[key] += metrics[key];
  }
  console.log("NSH style:", files.length, "files,", diagnostics.length, "errors", counts);
  const budget = JSON.parse(readFileSync(join(import.meta.dirname, "style-budget.json"), "utf8"));
  checkBudget(counts, budget);
  // 每次减少都要同步收紧上限，避免后续改动重新用掉已经消除的存量。
  if (Object.keys(counts).some((key) => counts[key] < budget[key]))
    throw Error("Lower verification/style-budget.json to " + JSON.stringify(counts));
}
