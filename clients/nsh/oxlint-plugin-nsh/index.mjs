const rawColor = /#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|\b(?:rgba?|hsla?|oklch)\s*\(/i;
const palette =
  /^(?:bg|text|border(?:-[trblxyse])?|ring|outline|fill|stroke|shadow|from|via|to|decoration|divide|accent|caret)-(?:white|black|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|[1-9]00|950))(?:\/[^\s]+)?$/;

// 同时检查 JSX、classList 键和辅助函数返回的类名，跳过注释与正则。
function strings(check) {
  return {
    create(context) {
      return {
        Literal(node) {
          if (typeof node.value === "string") check(context, node, node.value);
        },
        TemplateElement(node) {
          check(context, node, node.value.cooked ?? node.value.raw);
        },
      };
    },
  };
}

function utility(word) {
  return word.slice(word.lastIndexOf(":") + 1).replace(/^!|!$/g, "");
}

function inlineProperty(key) {
  return key
    .replace(/^border(?:Top|Right|Bottom|Left)(Width|Color)$/, "border$1")
    .replace(/^border(?:Top|Bottom)(?:Left|Right)Radius$/, "borderRadius");
}

function property(name) {
  if (name.startsWith("bg-")) return "backgroundColor";
  if (name.startsWith("opacity-")) return "opacity";
  if (/^rounded(?:-|$)/.test(name)) return "borderRadius";
  if (/^border(?:-|$)/.test(name)) {
    if (/^border-(solid|dashed|dotted|double|none|hidden)$/.test(name)) return;
    return /^border(?:-[trblxyse])?(?:-\d+|-\[[\d.]+(?:px|rem)?\])?$/.test(name)
      ? "borderWidth"
      : "borderColor";
  }
  if (
    /^text-(?!xs$|sm$|base$|lg$|\d*xl$|left$|right$|center$|justify$|start$|end$|ellipsis$|clip$|\[[\d.]+(?:px|rem)\])/.test(
      name,
    )
  )
    return "color";
}

// 只展开静态可见的候选项，不将条件表达式的判断或调用参数当作类名。
function* values(node) {
  switch (node?.type) {
    case "JSXExpressionContainer":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
      yield* values(node.expression);
      break;
    case "ConditionalExpression":
      yield* values(node.consequent);
      yield* values(node.alternate);
      break;
    case "LogicalExpression":
      if (node.operator !== "&&") yield* values(node.left);
      yield* values(node.right);
      break;
    case "BinaryExpression":
      if (node.operator !== "+") break;
      yield* values(node.left);
      yield* values(node.right);
      break;
    case "ObjectExpression":
      for (const attr of node.properties) {
        if (attr.type === "SpreadElement") yield* values(attr.argument);
        else if (!attr.computed && attr.key.type === "Identifier") yield attr.key.name;
        else yield* values(attr.key);
      }
      break;
    case "TemplateLiteral":
      for (const part of node.quasis) yield part.value.cooked ?? part.value.raw;
      for (const expression of node.expressions) yield* values(expression);
      break;
    case "Literal":
      if (typeof node.value === "string") yield node.value;
  }
}

const cascade = {
  create(context) {
    return {
      JSXOpeningElement(node) {
        const attrs = new Map(
          node.attributes.filter((a) => a.type === "JSXAttribute").map((a) => [a.name.name, a]),
        );
        for (const [name, attr] of attrs) {
          if (!/^(?:class|\w+Class)(?:List)?$/.test(name)) continue;
          const style = attrs.get(
            name.replace(/class(?:List)?$/, "style").replace(/Class(?:List)?$/, "Style"),
          );
          if (!style) continue;
          const keys = new Map();
          for (const key of values(style.value)) keys.set(inlineProperty(key), key);
          for (const value of values(attr.value)) {
            for (const word of value.split(/\s+/)) {
              if (!word.includes(":") || word.includes(":!") || word.endsWith("!")) continue;
              const key = keys.get(property(utility(word)));
              if (key)
                context.report({
                  node: attr,
                  message:
                    "Inline " +
                    key +
                    " overrides " +
                    word +
                    ". Use a theme class or a native state style.",
                });
            }
          }
        }
      },
    };
  },
};

const forbiddenGuiPackages = [
  "@areal/ui-web",
  "@areal/harness-ui",
  "@areal/client",
  "@areal/workbench",
];
const forbiddenGuiPath = /(?:^|\/)(?:clients\/gui|(?:\.\.\/)+gui)(?:\/|$)/;
// 仅豁免既有的纯类型生成协议路径；禁止运行期导入、GUI 组件/应用路径或任何 @areal/* GUI 包。
const allowedGeneratedTypeOnly =
  /^(?:\.\.\/)+gui\/packages\/(?:workbench\/client\/desktop-contract\/generated\/[^/]+|runtime-client\/core)(?:\.[cm]?[jt]s)?$/;

function extractStaticString(node) {
  if (!node) return null;
  switch (node.type) {
    case "Literal":
      return typeof node.value === "string" ? node.value : null;
    case "TemplateLiteral":
      return node.expressions.length === 0 ? (node.quasis[0]?.value.cooked ?? node.quasis[0]?.value.raw ?? "") : null;
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "ParenthesizedExpression":
      return extractStaticString(node.expression);
    case "BinaryExpression": {
      if (node.operator !== "+") return null;
      const left = extractStaticString(node.left);
      const right = extractStaticString(node.right);
      return left !== null && right !== null ? left + right : null;
    }
    case "NewExpression":
      if (node.callee?.type === "Identifier" && node.callee.name === "URL")
        return extractStaticString(node.arguments?.[0]);
      return null;
    default:
      return null;
  }
}

function isForbiddenGuiImport(specifier, typeOnly) {
  if (forbiddenGuiPackages.some((pkg) => specifier === pkg || specifier.startsWith(pkg + "/")))
    return true;
  const normalized = specifier.replaceAll("\\", "/");
  if (!forbiddenGuiPath.test(normalized)) return false;
  if (typeOnly && allowedGeneratedTypeOnly.test(normalized)) return false;
  return true;
}

const noGuiImports = {
  create(context) {
    function checkSpecifier(node, specifier, typeOnly) {
      if (typeof specifier !== "string" || !isForbiddenGuiImport(specifier, typeOnly)) return;
      context.report({
        node,
        message:
          "Do not import from clients/gui or GUI packages (" +
          specifier +
          ") in clients/nsh. Use clients/client-ts or packages/ui-tokens instead.",
      });
    }

    return {
      ImportDeclaration(node) {
        const typeOnly =
          node.importKind === "type" ||
          (node.specifiers.length > 0 && node.specifiers.every((s) => s.importKind === "type"));
        checkSpecifier(node.source, node.source?.value, typeOnly);
      },
      ExportNamedDeclaration(node) {
        if (!node.source) return;
        const typeOnly =
          node.exportKind === "type" ||
          (node.specifiers.length > 0 && node.specifiers.every((s) => s.exportKind === "type"));
        checkSpecifier(node.source, node.source.value, typeOnly);
      },
      ExportAllDeclaration(node) {
        if (!node.source) return;
        checkSpecifier(node.source, node.source.value, node.exportKind === "type");
      },
      ImportExpression(node) {
        checkSpecifier(node.source, extractStaticString(node.source), false);
      },
      CallExpression(node) {
        const { callee } = node;
        const isRequireCall =
          (callee.type === "Identifier" &&
            (callee.name === "require" || callee.name === "createRequire")) ||
          (callee.type === "MemberExpression" &&
            !callee.computed &&
            callee.property?.type === "Identifier" &&
            callee.property.name === "createRequire");
        const isChainedCreateRequire =
          callee.type === "CallExpression" &&
          ((callee.callee?.type === "Identifier" && callee.callee.name === "createRequire") ||
            (callee.callee?.type === "MemberExpression" &&
              !callee.callee.computed &&
              callee.callee.property?.type === "Identifier" &&
              callee.callee.property.name === "createRequire"));
        if (!isRequireCall && !isChainedCreateRequire) return;
        const firstArg = node.arguments?.[0];
        checkSpecifier(firstArg ?? node, extractStaticString(firstArg), false);
      },
    };
  },
};

const forbiddenFeaturePatterns = [
  /(?:^|\/)transports(?:\/|$)/,
  /(?:^|\/)app-shell(?:\/|$)/,
  /(?:^|\/)ext(?:\/|$)/,
  /(?:^|\/)core\/host(?:\/|$)/,
];
const forbiddenFeaturePackages = ["areal-nsh-native", "electron"];

function isFeatureSourceFile(filename) {
  if (typeof filename !== "string") return false;
  const normalized = filename.replaceAll("\\", "/");
  return /(?:^|\/)features\//.test(normalized);
}

function isForbiddenFeatureImport(specifier) {
  if (typeof specifier !== "string") return false;
  const normalized = specifier.replaceAll("\\", "/");
  if (normalized.startsWith("node:")) return true;
  if (
    forbiddenFeaturePackages.some(
      (pkg) => normalized === pkg || normalized.startsWith(pkg + "/"),
    )
  ) {
    return true;
  }
  return forbiddenFeaturePatterns.some((pattern) => pattern.test(normalized));
}

const noFeatureBoundaryImports = {
  create(context) {
    const filename = context.filename ?? context.getFilename?.() ?? "";
    if (!isFeatureSourceFile(filename)) return {};

    function checkSpecifier(node, specifier) {
      if (typeof specifier !== "string" || !isForbiddenFeatureImport(specifier)) return;
      context.report({
        node,
        message:
          "Feature modules under clients/nsh/features/** must not import " +
          specifier +
          " directly. Use clients/nsh/shared/** (DomainTransport, SlotContext) instead.",
      });
    }

    return {
      ImportDeclaration(node) {
        checkSpecifier(node.source, node.source?.value);
      },
      ExportNamedDeclaration(node) {
        if (node.source) checkSpecifier(node.source, node.source.value);
      },
      ExportAllDeclaration(node) {
        if (node.source) checkSpecifier(node.source, node.source.value);
      },
      ImportExpression(node) {
        checkSpecifier(node.source, extractStaticString(node.source));
      },
      CallExpression(node) {
        const { callee } = node;
        if (callee.type === "Identifier" && callee.name === "require") {
          const firstArg = node.arguments?.[0];
          checkSpecifier(firstArg ?? node, extractStaticString(firstArg));
        }
      },
    };
  },
};

export default {
  meta: { name: "areal-nsh" },
  rules: {
    "no-gui-imports": noGuiImports,
    "no-feature-boundary-imports": noFeatureBoundaryImports,
    "no-style-override-state-class": cascade,
    "no-raw-color-literal": strings((context, node, text) => {
      const literal = text.match(rawColor)?.[0];
      if (literal)
        context.report({ node, message: "Use a semantic token instead of " + literal + "." });
    }),
    "no-palette-classes": strings((context, node, text) => {
      for (const word of text.split(/\s+/)) {
        if (palette.test(utility(word)))
          context.report({ node, message: "Replace " + word + " with a semantic token." });
      }
    }),
  },
};
