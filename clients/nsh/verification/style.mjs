import { spawnSync } from "node:child_process";
import { accessSync, constants, globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(import.meta.dirname, "..");
// 优先使用 clients/nsh 本地、NODE_PATH 或 PATH 中的开发工具；无本地安装时再回退工作区锁定依赖（只解析第三方工具，不加载 GUI 模块）。
const require = createRequire(import.meta.url);
const fallbackRequire = () => createRequire(new URL("../../gui/package.json", import.meta.url));

function findExecutableOnPath(name) {
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // 继续查找后续 PATH 目录。
    }
  }
  return null;
}

function loadTypeScript() {
  try {
    return require("typescript");
  } catch (error) {
    if (error?.code !== "MODULE_NOT_FOUND") throw error;
  }
  try {
    return fallbackRequire()("typescript");
  } catch (error) {
    if (error?.code !== "MODULE_NOT_FOUND") throw error;
    throw new Error(
      "NSH lint needs TypeScript (install in clients/nsh/node_modules, set NODE_PATH, or run pnpm --dir clients/gui install --frozen-lockfile).",
      { cause: error },
    );
  }
}

const ts = loadTypeScript();

function resolveOxlintCommand() {
  try {
    return {
      command: process.execPath,
      prefixArgs: [join(dirname(require.resolve("oxlint/package.json")), "bin/oxlint")],
    };
  } catch (error) {
    if (error?.code !== "MODULE_NOT_FOUND") throw error;
  }
  const onPath = findExecutableOnPath("oxlint");
  if (onPath) return { command: onPath, prefixArgs: [] };
  for (const req of [require, fallbackRequire()]) {
    try {
      const vp = dirname(req.resolve("vite-plus/package.json"));
      const nestedPkg = req.resolve("oxlint/package.json", { paths: [vp] });
      return { command: process.execPath, prefixArgs: [join(dirname(nestedPkg), "bin/oxlint")] };
    } catch (error) {
      if (error?.code !== "MODULE_NOT_FOUND") throw error;
    }
  }
  throw new Error(
    "NSH lint needs oxlint (install oxlint in clients/nsh/node_modules, put oxlint on PATH, or run pnpm --dir clients/gui install --frozen-lockfile).",
  );
}

const oxlintCommand = resolveOxlintCommand();

export function lint(files, cwd = root) {
  const result = spawnSync(
    oxlintCommand.command,
    [...oxlintCommand.prefixArgs, "-c", join(cwd, "oxlint.nsh-style.json"), "--format=json", ...files],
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
