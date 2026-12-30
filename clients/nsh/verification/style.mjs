import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  globSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, join, resolve } from "node:path";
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

const METRIC_KEYS = ["styles", "layoutNumbers", "overlaps"];
const ZERO_COUNTS = Object.freeze({ styles: 0, layoutNumbers: 0, overlaps: 0 });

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

export function attributeFeature(file) {
  const normalized = file.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalized.startsWith("features/")) return null;
  const rest = normalized.slice("features/".length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  return rest.slice(0, slash);
}

/**
 * Single whole-tree AST walk (`D4`): computes global style totals AND per-feature sub-budget
 * attribution in one pass without re-parsing any file.
 */
export function measureTree(files, readSource) {
  const counts = { styles: 0, layoutNumbers: 0, overlaps: 0 };
  const rawFeatures = new Map();
  for (const file of files) {
    const metrics = measure(file, readSource(file));
    for (const key of METRIC_KEYS) counts[key] += metrics[key];
    const feat = attributeFeature(file);
    if (feat) {
      let bucket = rawFeatures.get(feat);
      if (!bucket) {
        bucket = { styles: 0, layoutNumbers: 0, overlaps: 0 };
        rawFeatures.set(feat, bucket);
      }
      for (const key of METRIC_KEYS) bucket[key] += metrics[key];
    }
  }
  const features = {};
  for (const feat of [...rawFeatures.keys()].sort()) {
    features[feat] = rawFeatures.get(feat);
  }
  return { counts, features };
}

function buildBudgetSnapshot(counts, featureCounts, includeFeatures) {
  if (!includeFeatures) {
    return {
      styles: counts.styles,
      layoutNumbers: counts.layoutNumbers,
      overlaps: counts.overlaps,
    };
  }
  const sortedFeatures = {};
  for (const feat of Object.keys(featureCounts ?? {}).sort()) {
    const entry = featureCounts[feat];
    sortedFeatures[feat] = {
      styles: entry.styles,
      layoutNumbers: entry.layoutNumbers,
      overlaps: entry.overlaps,
    };
  }
  return {
    styles: counts.styles,
    layoutNumbers: counts.layoutNumbers,
    overlaps: counts.overlaps,
    features: sortedFeatures,
  };
}

export function checkBudget(counts, budget, options = {}) {
  const { strictRatchet = false, featureCounts } = options;
  for (const metric of METRIC_KEYS) {
    const value = counts[metric];
    if (!(value <= budget[metric]))
      throw Error(metric + " increased: " + value + " > " + budget[metric]);
  }
  const lowered = METRIC_KEYS.filter((key) => counts[key] < budget[key]);

  const hasFeatureBudgets =
    budget && typeof budget.features === "object" && budget.features !== null;
  if (hasFeatureBudgets && featureCounts) {
    const allFeatures = new Set([
      ...Object.keys(budget.features),
      ...Object.keys(featureCounts),
    ]);
    for (const feat of [...allFeatures].sort()) {
      const actual = featureCounts[feat] ?? ZERO_COUNTS;
      // Unlisted net-new features default to a 0/0/0 inline-style sub-budget ceiling.
      const ceiling = budget.features[feat] ?? ZERO_COUNTS;
      for (const metric of METRIC_KEYS) {
        if (!(actual[metric] <= ceiling[metric])) {
          throw Error(
            `feature "${feat}" ${metric} increased: ${actual[metric]} > ${ceiling[metric]}`,
          );
        }
        if (actual[metric] < ceiling[metric]) {
          lowered.push(`features.${feat}.${metric}`);
        }
      }
    }
  }

  if (lowered.length) {
    const targetPayload = buildBudgetSnapshot(
      counts,
      featureCounts,
      Boolean(hasFeatureBudgets && featureCounts),
    );
    const message = "Lower verification/style-budget.json to " + JSON.stringify(targetPayload);
    if (strictRatchet) throw Error(message);
    return { lowered, message };
  }
  return { lowered: [], message: null };
}

function writeBudgetAtomic(budgetPath, payload) {
  const serialized = JSON.stringify(payload, null, 2) + "\n";
  const tempPath = join(
    dirname(budgetPath),
    `.${basename(budgetPath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    writeFileSync(tempPath, serialized, "utf8");
    renameSync(tempPath, budgetPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

export function parseStyleCliArgs(argv) {
  let strictRatchet = false;
  let writeRatchet = false;
  let cwd = root;
  let budgetPath = join(import.meta.dirname, "style-budget.json");
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--strict-ratchet") {
      strictRatchet = true;
    } else if (arg === "--write-ratchet" || arg === "--ratchet") {
      writeRatchet = true;
    } else if (arg === "--root") {
      const value = argv[++i];
      if (!value) throw Error("Missing value for --root");
      cwd = resolve(value);
    } else if (arg === "--budget") {
      const value = argv[++i];
      if (!value) throw Error("Missing value for --budget");
      budgetPath = resolve(value);
    } else {
      throw Error("Unknown argument: " + arg);
    }
  }
  if (strictRatchet && writeRatchet) {
    throw Error("Cannot combine --strict-ratchet with --write-ratchet/--ratchet");
  }
  return { strictRatchet, writeRatchet, cwd, budgetPath };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { strictRatchet, writeRatchet, cwd, budgetPath } = parseStyleCliArgs(process.argv.slice(2));
  const files = globSync("**/*.{ts,tsx}", {
    cwd,
    exclude: [
      "**/target/**",
      "**/node_modules/**",
      "types/**",
      "**/tests/**",
      "**/*.test.*",
      "**/*.d.ts",
    ],
  }).sort();
  const diagnostics = lint(files, cwd);
  for (const d of diagnostics) {
    const { line, column } = d.labels[0].span;
    console.error(d.filename + ":" + line + ":" + column, d.code, d.message);
  }
  if (diagnostics.length) process.exitCode = 1;
  const { counts, features } = measureTree(files, (file) =>
    readFileSync(join(cwd, file), "utf8"),
  );
  console.log(
    "NSH style:",
    files.length,
    "files,",
    diagnostics.length,
    "errors",
    counts,
    "features:",
    Object.keys(features).length,
  );
  const budget = JSON.parse(readFileSync(budgetPath, "utf8"));
  const includeFeatures =
    (budget && typeof budget.features === "object" && budget.features !== null) ||
    Object.keys(features).length > 0;
  const { lowered, message } = checkBudget(counts, budget, {
    strictRatchet,
    featureCounts: features,
  });
  if (lowered.length) {
    if (writeRatchet) {
      if (!diagnostics.length) {
        const nextBudget = buildBudgetSnapshot(counts, features, includeFeatures);
        writeBudgetAtomic(budgetPath, nextBudget);
        console.log("Updated style budget:", budgetPath, JSON.stringify(nextBudget));
      }
    } else {
      // 默认仅告警不阻断，避免各 PR 同时改 style-budget.json 制造合并冲突；由周期任务用 --write-ratchet 统一收紧。
      console.warn(
        "WARN:",
        message,
        "(warning-only by default; run with --write-ratchet to update or --strict-ratchet to fail)",
      );
    }
  }
}
