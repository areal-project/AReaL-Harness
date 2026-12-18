import { LAYOUT_ROLES, ownsLayoutRole } from "../oxlint-plugin-areal/layout-roles.ts";
import { createRequire } from "node:module";

const require = createRequire(new URL("../renderer/package.json", import.meta.url));
const ts = require("typescript");

const rawColor = /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;
const literalSize = /\b\d+(?:\.\d+)?(?:px|rem|em)\b/;
function declarationFindings(property, value, allowTokenDefinitions = true) {
  const out = [];
  if ((property === "font-size" || property === "font") && literalSize.test(value))
    out.push(`literal typography: ${property}: ${value}`);
  if ((!property.startsWith("--") || !allowTokenDefinitions) && rawColor.test(value))
    out.push(`literal color: ${property}: ${value}`);
  if (
    ["color", "background", "background-color", "border-color"].includes(property) &&
    /^[a-z]+$/i.test(value.trim()) &&
    !/^(inherit|initial|unset|revert|transparent|currentcolor|none)$/i.test(value.trim())
  ) {
    out.push(`literal color: ${property}: ${value}`);
  }
  return out;
}
function cssFindings(css, allowTokenDefinitions = true) {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...source.matchAll(/(?<=[{;])\s*([\w-]+)\s*:\s*([^;{}]+)(?=[;}])/g)].flatMap(
    ([, property, value]) => declarationFindings(property, value, allowTokenDefinitions),
  );
}
function classFindings(value) {
  return value
    .split(/\s+/)
    .filter(Boolean)
    .flatMap((token) => {
      const utility = token
        .split(/:(?![^[]*\])/)
        .at(-1)
        .replace(/^!/, "");
      if (
        /^text-(?:xs|sm|base|lg|xl|[2-9]xl)(?:\/.*)?$/.test(utility) ||
        /^text-\[(?:length:)?\d/.test(utility) ||
        utility.startsWith("[font-size:")
      )
        return [`literal typography class: ${token}`];
      if (
        /^(?:text|bg|border|ring|outline|divide|decoration|shadow|fill|stroke|from|via|to)(?:-[a-z]+)?-(?:(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}|black|white)(?:\/.*)?$/.test(
          utility,
        ) ||
        (/^(?:text|bg|border|ring|outline|fill|stroke)-\[/.test(utility) &&
          !utility.includes("var(--") &&
          !utility.includes("--color-")) ||
        (/^\[(?:color|background(?:-color)?|border-color):/.test(utility) &&
          !utility.includes("var(--"))
      )
        return [`literal color class: ${token}`];
      return [];
    });
}
function tsxFindings(source, allowTokenDefinitions = true) {
  const tree = ts.createSourceFile(
    "settings.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const out = [];
  const strings = (node, visit) => {
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    )
      visit(node.text);
    ts.forEachChild(node, (child) => strings(child, visit));
  };
  const scan = (node) => {
    if (ts.isJsxAttribute(node) && node.initializer) {
      if (node.name.text === "className")
        strings(node.initializer, (value) => out.push(...classFindings(value)));
      if (
        node.name.text === "style" &&
        ts.isJsxExpression(node.initializer) &&
        node.initializer.expression &&
        ts.isObjectLiteralExpression(node.initializer.expression)
      ) {
        for (const property of node.initializer.expression.properties) {
          if (!ts.isPropertyAssignment(property)) continue;
          const name = property.name
            .getText(tree)
            .replace(/^["']|["']$/g, "")
            .replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
          if (ts.isNumericLiteral(property.initializer) && ["font-size", "font"].includes(name))
            out.push(`literal typography style: ${name}: ${property.initializer.text}`);
          strings(property.initializer, (value) =>
            out.push(...declarationFindings(name, value, allowTokenDefinitions)),
          );
        }
      }
    }
    ts.forEachChild(node, scan);
  };
  scan(tree);
  return out;
}

export function nativeControlFindings(source) {
  const tree = ts.createSourceFile(
    "surface.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const out = [];
  const scan = (node) => {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      ts.isIdentifier(node.tagName) &&
      ["button", "input", "select", "textarea"].includes(node.tagName.text)
    ) {
      out.push(
        `native control: <${node.tagName.text}>; use the existing shared control or add a shared variant`,
      );
    }
    ts.forEachChild(node, scan);
  };
  scan(tree);
  return out;
}

// 圆角字面量只进入存量基线，不作为增量硬错误：组件局部几何允许存在，但数量只能减少。
// 0、百分比和 var() 不计入。
function radiusFindings(css) {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [
    ...source.matchAll(
      /(?<=[{;])\s*(border(?:-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius)\s*:\s*([^;{}]+)(?=[;}])/g,
    ),
  ]
    .filter(
      ([, , value]) =>
        !value.includes("var(--") && /(?:^|[\s(,])(?!0(?:px)?\b)\d+(?:\.\d+)?px\b/.test(value),
    )
    .map(([, property, value]) => `literal radius: ${property}: ${value.trim()}`);
}

function layoutFindings(css) {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...source.matchAll(/(?<=[{;])\s*([\w-]+)\s*:\s*([^;{}]+)(?=[;}])/g)].flatMap(
    ([, property, value]) => {
      const findings = [];
      if (
        /^(?:color|background(?:-.+)?|border(?:-.+)?|outline(?:-.+)?|font(?:-.+)?|line-height|letter-spacing|word-spacing|text-(?:shadow|decoration(?:-.+)?|transform)|box-shadow|fill|stroke(?:-.+)?|opacity|filter|backdrop-filter|animation(?:-.+)?|transition(?:-.+)?|cursor)$/i.test(
          property,
        )
      )
        findings.push(`layout CSS contains appearance declaration: ${property}: ${value.trim()}`);
      if (
        [...value.matchAll(/(?<![\w.-])(-?(?:\d+(?:\.\d+)?|\.\d+))(?:px|rem|em|vh|vw)\b/gi)].some(
          (match) => Number(match[1]) !== 0,
        )
      )
        findings.push(`layout dimension needs a token: ${property}: ${value.trim()}`);
      return findings;
    },
  );
}

export { cssFindings, tsxFindings, radiusFindings, layoutFindings };

// 只绑定当前文件，避免解析整个工作区，也让参数和局部声明正确遮蔽导入。
export function implicitButtonFindings(source) {
  if (!source.includes("Button")) return [];
  const tree = ts.createSourceFile("view.tsx", source, ts.ScriptTarget.Latest, true);
  const imports = new Set();
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const path = statement.moduleSpecifier.text;
    if (path !== "@areal/ui-web") continue;
    for (const specifier of statement.importClause?.namedBindings?.elements ?? [])
      if (!specifier.isTypeOnly && (specifier.propertyName ?? specifier.name).text === "Button")
        imports.add(specifier);
  }
  if (!imports.size) return [];
  const options = { noLib: true, noResolve: true, types: [], jsx: ts.JsxEmit.Preserve };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) => (name === tree.fileName ? tree : undefined);
  const checker = ts.createProgram([tree.fileName], options, host).getTypeChecker();
  const printer = ts.createPrinter({ removeComments: true });
  const out = [];
  const visit = (node, owner) => {
    if (
      node.name &&
      (ts.isFunctionLike(node) || ts.isClassDeclaration(node) || ts.isVariableDeclaration(node))
    )
      owner = owner ? `${owner}.${node.name.getText(tree)}` : node.name.getText(tree);
    if (
      (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
      ts.isIdentifier(node.tagName) &&
      checker.getSymbolAtLocation(node.tagName)?.declarations?.some((d) => imports.has(d))
    ) {
      const explicit = (attr) => {
        if (ts.isJsxSpreadAttribute(attr)) {
          const value = attr.expression;
          return !ts.isObjectLiteralExpression(value) || value.properties.some(explicit);
        }
        if (ts.isSpreadAssignment(attr)) return true;
        return attr.name?.text === "variant";
      };
      if (!node.attributes.properties.some(explicit)) {
        const element = ts.isJsxOpeningElement(node) ? node.parent : node;
        const jsx = printer.printNode(ts.EmitHint.Unspecified, element, tree);
        const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
        out.push({
          key: JSON.stringify([owner, jsx]),
          message: `Button requires an explicit variant (${owner || "module"}, line ${line})`,
        });
      }
    }
    ts.forEachChild(node, (child) => visit(child, owner));
  };
  visit(tree, "");
  return out;
}

// JSX、按条件展开的字面量属性和滚动监听中直接写入的属性都计入同一份清单。
export function layoutRoleCounts(file, source) {
  const counts = {};
  if (!source.includes("data-layout-role") && !source.includes("layoutRole")) return counts;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  function staticString(node) {
    return node && ts.isStringLiteralLike(node) ? node.text : undefined;
  }
  function memberName(node) {
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    if (ts.isElementAccessExpression(node)) return staticString(node.argumentExpression);
  }
  function record(value) {
    if (
      !ownsLayoutRole(file) ||
      !value ||
      !ts.isStringLiteral(value) ||
      !LAYOUT_ROLES.includes(value.text)
    )
      throw new Error(file + ": invalid data-layout-role");
    counts[value.text] = (counts[value.text] ?? 0) + 1;
  }
  function visit(node) {
    if (ts.isJsxAttribute(node) && node.name.getText(tree) === "data-layout-role") {
      const init = node.initializer;
      record(init && ts.isJsxExpression(init) ? init.expression : init);
    } else if (ts.isPropertyAssignment(node)) {
      const name = ts.isComputedPropertyName(node.name) ? node.name.expression : node.name;
      if (staticString(name) === "data-layout-role") record(node.initializer);
    } else if (ts.isCallExpression(node)) {
      const method = memberName(node.expression);
      const index = method === "setAttribute" ? 0 : method === "setAttributeNS" ? 1 : -1;
      if (index >= 0 && staticString(node.arguments[index]) === "data-layout-role")
        record(node.arguments[index + 1]);
    } else if (
      ts.isAssignmentExpression(node) &&
      memberName(node.left) === "layoutRole" &&
      memberName(node.left.expression) === "dataset"
    ) {
      throw new Error(file + ": invalid data-layout-role assignment via dataset");
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return counts;
}

// 即使组件经别名或命名空间引入，显式属性和对象展开也不能关闭基础外观。
export function assertPrimitiveAppearance(file, source) {
  const retired = "un" + "styled";
  if (!source.includes(retired)) return;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function visit(node) {
    if (
      (ts.isJsxAttribute(node) ||
        ts.isPropertyAssignment(node) ||
        ts.isShorthandPropertyAssignment(node) ||
        ts.isPropertySignature(node)) &&
      node.name?.text === retired
    ) {
      const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
      throw new Error(`${file}:${line} retired appearance prop: use a variant or size`);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
}
