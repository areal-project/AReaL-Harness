import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";

const require = createRequire(new URL("../../package.json", import.meta.url));
const ts = require("typescript");

// 明确表示真正拉起 Electron 进程的调用名；不把仅读目录夹具或版本元数据的文件误判为 Electron 依赖。
const ELECTRON_LAUNCH_CALLS = new Set([
  "launchDesktop",
  "launchIsolatedDesktop",
  "launchFixtureApplication",
  "launchPackagedApplication",
  "launchElectron",
  "launchApp",
]);

const SCRIPT_REF_RE = /(?:^|\s)(?:\.\/)?scripts\/([\w./-]+\.(?:mjs|cjs|js|mts))(?=\s|$)/g;

const ELECTRON_CMD_RE = /(?:^|\s)(?:exec\s+)?electron(?:\s|$)/;

function isTestUnitFile(filePath) {
  return /\.(?:test|spec)\.(?:mjs|cjs|js|ts|mts)$/.test(filePath);
}

function resolveScriptRef(baseDir, scriptsRoot, raw) {
  const candidates = [resolve(baseDir, raw), resolve(scriptsRoot, raw)];
  for (const candidate of candidates) {
    if (candidate.startsWith(`${scriptsRoot}${sep}`) && existsSync(candidate)) return candidate;
  }
  return null;
}

// 只把模块加载和子进程入口当作可达证据。构造路径、输出文件名都不会运行测试。
function scriptReference(node, bindings) {
  if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) return node.moduleSpecifier;
  if (ts.isExportDeclaration(node) && !node.isTypeOnly) return node.moduleSpecifier;
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
    bindings.set(node.name.text, node.initializer);
  }
  if (!ts.isCallExpression(node)) return;
  const callee = node.expression;
  if (
    callee.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(callee) && callee.text === "require")
  )
    return node.arguments[0];
  if (!ts.isIdentifier(callee)) return;
  let entry;
  if (["fork", "runFeedbackJourney"].includes(callee.text)) {
    entry = node.arguments[0];
  } else if (["spawn", "spawnSync", "execFile", "execFileSync"].includes(callee.text)) {
    const args = node.arguments[1];
    if (!args || !ts.isArrayLiteralExpression(args)) return;
    const index = args.elements.findIndex((arg) => arg.getText() === "process.execPath");
    entry = args.elements[index + 1];
  }
  if (entry && ts.isIdentifier(entry)) entry = bindings.get(entry.text);
  if (entry && ts.isCallExpression(entry) && entry.expression.getText() === "fileURLToPath")
    entry = entry.arguments[0];
  if (
    entry &&
    ts.isNewExpression(entry) &&
    entry.expression.getText() === "URL" &&
    entry.arguments?.[1]?.getText() === "import.meta.url"
  )
    return entry.arguments[0];
  return entry;
}

// 同一入口可由多个命令使用，仅跟踪本次命令启用的可选启动分支。
function optionalFlag(node) {
  if (!ts.isIfStatement(node)) return;
  const condition = node.expression;
  const envVar =
    ts.isBinaryExpression(condition) &&
    condition.operatorToken.kind === ts.SyntaxKind.BarBarToken &&
    ts.isPropertyAccessExpression(condition.right) &&
    condition.right.expression.getText() === "process.env"
      ? condition.right.name.text
      : undefined;
  const check = envVar ? condition.left : condition;
  if (
    ts.isCallExpression(check) &&
    check.expression.getText() === "process.argv.includes" &&
    check.arguments[0] &&
    ts.isStringLiteralLike(check.arguments[0])
  )
    return { flag: check.arguments[0].text, envVar };
}

function expandCommand(scripts, name, seen = new Set()) {
  if (seen.has(name)) return "";
  seen.add(name);
  return (scripts[name] ?? "").replace(/\b(?:pnpm|vp|npm) run (test:[\w:-]+)/g, (_, child) =>
    expandCommand(scripts, child, seen),
  );
}

async function inspectScriptGraph(entryFiles, scriptsRoot, root, command, declared) {
  const tokens = command.split(/\s+/);
  const visited = new Set();
  const unitOnly = entryFiles.every(isTestUnitFile);
  const queue = [...entryFiles];
  let hit = null;

  while (queue.length) {
    const filePath = queue.pop();
    if (visited.has(filePath) || !filePath.startsWith(`${scriptsRoot}${sep}`)) continue;

    const text = await readFile(filePath, "utf8").catch((error) => {
      if (error.code === "ENOENT" || error.code === "EISDIR") return null;
      throw error;
    });
    if (text === null) continue;
    visited.add(filePath);

    const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
    const rel = relative(root, filePath);
    const isUnit = isTestUnitFile(filePath);
    const bindings = new Map();

    // 单测导入可独立执行的 smoke 以验证纯函数，不调用它的主入口。
    const inspectElectron =
      !unitOnly || isUnit || declared.includes(rel) || rel.startsWith("scripts/support/");
    const visit = (node) => {
      const option = optionalFlag(node);
      if (
        option &&
        !tokens.includes(option.flag) &&
        !(option.envVar && tokens.some((token) => token.startsWith(`${option.envVar}=`)))
      ) {
        if (node.elseStatement) visit(node.elseStatement);
        return;
      }
      const ref = scriptReference(node, bindings);
      if (ref && ts.isStringLiteralLike(ref) && /\.(?:mjs|cjs|mts|js)$/.test(ref.text)) {
        const next = resolveScriptRef(dirname(filePath), scriptsRoot, ref.text);
        if (next) queue.push(next);
      }
      if (!inspectElectron || hit) return ts.forEachChild(node, visit);
      // 1. 直接加载 "electron" 模块（不含仅读版本号的 "electron/package.json"）
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const mod = node.moduleSpecifier;
        if (mod && ts.isStringLiteralLike(mod) && mod.text === "electron") {
          hit = `${rel}:import("electron")`;
          return;
        }
      }
      if (ts.isCallExpression(node)) {
        const firstArg = node.arguments[0];
        const isElectronLoadCall =
          (ts.isIdentifier(node.expression) && node.expression.text === "require") ||
          node.expression.kind === ts.SyntaxKind.ImportKeyword;
        if (
          isElectronLoadCall &&
          firstArg &&
          ts.isStringLiteralLike(firstArg) &&
          firstArg.text === "electron"
        ) {
          hit = `${rel}:require("electron")`;
          return;
        }
        // 2. 直接调用已知 Electron 启动助手（单测文件里测假可执行文件不计入）
        if (!isUnit) {
          const callName = ts.isIdentifier(node.expression)
            ? node.expression.text
            : ts.isPropertyAccessExpression(node.expression)
              ? node.expression.name.text
              : null;
          if (callName && ELECTRON_LAUNCH_CALLS.has(callName)) {
            hit = `${rel}:${callName}()`;
            return;
          }
        }
      }
      // 3. 使用 playwright 的 _electron 驱动
      if (ts.isPropertyAccessExpression(node) && node.name.text === "_electron") {
        hit = `${rel}:_electron`;
        return;
      }
      if (ts.isBindingElement(node)) {
        const prop = node.propertyName;
        if (
          (prop && ts.isIdentifier(prop) && prop.text === "_electron") ||
          (!prop && ts.isIdentifier(node.name) && node.name.text === "_electron")
        ) {
          hit = `${rel}:{_electron}`;
          return;
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(source);
  }
  return { visited, hit };
}

/**
 * 校验 test-manifest.json 中 `requires` 的 `electron` 声明与脚本实际执行行为一致，
 * 防止无 Electron 脚本虚标依赖，或真实拉起 Electron 的脚本漏标依赖。
 */
export async function auditManifestRequirements(root, manifest) {
  const scriptsRoot = resolve(root, "scripts");
  const packageScripts =
    JSON.parse(await readFile(resolve(root, "package.json"), "utf8")).scripts ?? {};
  const violations = [];

  for (const entry of manifest) {
    const command = expandCommand(packageScripts, entry.script);
    const declaresElectron = entry.requires.includes("electron");
    const entryFiles = command
      .split(/&&|[;|]/)
      .filter((part) => /(?:^|\s)node\s/.test(part))
      .flatMap((part) => {
        const matches = [...part.matchAll(SCRIPT_REF_RE)];
        return /\bnode\s+--test\b/.test(part) ? matches : matches.slice(0, 1);
      })
      .map((match) => resolve(scriptsRoot, match[1]))
      .filter((filePath) => existsSync(filePath));

    const { visited, hit } = await inspectScriptGraph(
      entryFiles,
      scriptsRoot,
      root,
      command,
      entry.testFiles ?? [],
    );
    for (const file of entry.testFiles ?? []) {
      if (!visited.has(resolve(root, file))) {
        violations.push({ type: "unreachable", script: entry.script, evidence: file });
      }
    }
    const commandUsesElectron = ELECTRON_CMD_RE.test(command);
    const graphHit = commandUsesElectron ? `${entry.script}:command(electron)` : hit;

    if (graphHit && !declaresElectron) {
      violations.push({
        type: "missing-electron",
        script: entry.script,
        evidence: graphHit,
      });
    } else if (!graphHit && declaresElectron && entryFiles.length > 0) {
      violations.push({
        type: "unused-electron",
        script: entry.script,
        evidence: entryFiles.map((filePath) => relative(root, filePath)).join(", "),
      });
    }
  }
  return violations;
}
