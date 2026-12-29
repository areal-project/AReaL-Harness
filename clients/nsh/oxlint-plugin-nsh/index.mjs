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

export default {
  meta: { name: "areal-nsh" },
  rules: {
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
