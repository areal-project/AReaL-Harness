import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";

const require = createRequire(new URL("../../packages/ui/package.json", import.meta.url));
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

const SCRIPT_REF_RE = /(?:[\w.-]+\/)*scripts\/([\w./-]+\.(?:mjs|cjs|js))\b/g;
const CHILD_SCRIPT_RE = /^[a-z0-9._/-]+\.(?:mjs|cjs)$/;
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

async function inspectScriptGraph(entryFiles, scriptsRoot, root) {
  const visited = new Set();
  const queue = [...entryFiles];

  while (queue.length) {
    const filePath = queue.pop();
    if (visited.has(filePath) || !filePath.startsWith(`${scriptsRoot}${sep}`)) continue;
    visited.add(filePath);
    const text = await readFile(filePath, "utf8").catch((error) => {
      if (error.code === "ENOENT" || error.code === "EISDIR") return null;
      throw error;
    });
    if (text === null) continue;

    const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
    const rel = relative(root, filePath);
    const isUnit = isTestUnitFile(filePath);
    let hit = null;

    const visit = (node) => {
      if (hit) return;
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
      // 4. 追踪子进程显式拉起的同目录脚本（非单测文件，避免单测 import 辅助函数造成误报）
      if (!isUnit && ts.isStringLiteralLike(node) && CHILD_SCRIPT_RE.test(node.text)) {
        const next = resolveScriptRef(dirname(filePath), scriptsRoot, node.text);
        if (
          next &&
          !isTestUnitFile(next) &&
          !next.startsWith(`${resolve(scriptsRoot, "support")}${sep}`)
        ) {
          queue.push(next);
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(source);
    if (hit) return hit;
  }
  return null;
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
    const command = packageScripts[entry.script] ?? "";
    const declaresElectron = entry.requires.includes("electron");
    const entryFiles = [...command.matchAll(SCRIPT_REF_RE)]
      .map((match) => resolve(scriptsRoot, match[1]))
      .filter((filePath) => existsSync(filePath));

    const commandUsesElectron = ELECTRON_CMD_RE.test(command);
    const graphHit = commandUsesElectron
      ? `${entry.script}:command(electron)`
      : await inspectScriptGraph(entryFiles, scriptsRoot, root);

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
