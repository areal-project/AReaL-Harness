import { defineRule, type ESTree } from "@oxlint/plugins";

function key(node: ESTree.Node, computed = false) {
  if (!computed && node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && !node.expressions.length)
    return node.quasis[0].value.cooked;
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Route Chromium launches through test-browser-launch.mjs to preserve scrollbars.",
    },
  },
  create(context) {
    const names = new Set(["chromium"]);
    function isChromium(node: ESTree.Node): boolean {
      if (node.type === "Identifier") return names.has(node.name);
      if (node.type === "MemberExpression") return key(node.property, node.computed) === "chromium";
      if (
        node.type === "ChainExpression" ||
        node.type === "TSAsExpression" ||
        node.type === "TSSatisfiesExpression" ||
        node.type === "TSTypeAssertion" ||
        node.type === "TSNonNullExpression"
      )
        return isChromium(node.expression);
      return false;
    }
    function check(node: ESTree.Node, name: string | null | undefined) {
      if (!name || !["launch", "launchServer", "launchPersistentContext"].includes(name)) return;
      context.report({
        node,
        message: "Use scripts/support/test-browser-launch.mjs to retain native scrollbars.",
      });
    }
    function bind(pattern: ESTree.Node, fromChromium: boolean) {
      if (pattern.type === "Identifier" && fromChromium) names.add(pattern.name);
      if (pattern.type === "AssignmentPattern")
        bind(pattern.left, fromChromium || isChromium(pattern.right));
      if (pattern.type !== "ObjectPattern") return;
      for (const prop of pattern.properties) {
        if (prop.type !== "Property") continue;
        const name = key(prop.key, prop.computed);
        if (fromChromium) check(prop, name);
        bind(prop.value, name === "chromium");
      }
    }
    return {
      ImportSpecifier(node) {
        if (key(node.imported) === "chromium") names.add(node.local.name);
      },
      VariableDeclarator(node) {
        if (node.init) bind(node.id, isChromium(node.init));
      },
      AssignmentExpression(node) {
        if (node.operator === "=") bind(node.left, isChromium(node.right));
      },
      MemberExpression(node) {
        if (isChromium(node.object)) check(node, key(node.property, node.computed));
      },
    };
  },
});
