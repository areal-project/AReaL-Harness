import { relative } from "node:path";
import { defineRule, type ESTree } from "@oxlint/plugins";
import { LAYOUT_ROLES, ownsLayoutRole } from "../layout-roles.ts";

function key(node: ESTree.Node | undefined, computed = false) {
  if (!node) return;
  if (!computed && (node.type === "Identifier" || node.type === "JSXIdentifier")) return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && !node.expressions.length)
    return node.quasis[0].value.cooked;
}

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Restrict layout roles to reviewed component owners and physical roles." },
  },
  create(context) {
    const file = relative(context.cwd, context.filename).replaceAll("\\", "/");
    function check(node: ESTree.Node, value: ESTree.Node | null | undefined) {
      const role =
        value?.type === "Literal" && typeof value.value === "string" ? value.value : undefined;
      if (!ownsLayoutRole(file) || !role || !LAYOUT_ROLES.includes(role))
        context.report({
          node,
          message:
            "Use a literal data-layout-role from the closed set in a shared UI or approved shell component.",
        });
    }
    return {
      JSXAttribute(node) {
        if (key(node.name) === "data-layout-role")
          check(
            node,
            node.value?.type === "JSXExpressionContainer" ? node.value.expression : node.value,
          );
      },
      Property(node) {
        if (
          key(node.key, node.computed) === "data-layout-role" &&
          node.parent.type === "ObjectExpression"
        )
          check(node, node.value);
      },
      CallExpression(node) {
        const { callee, arguments: args } = node;
        if (callee.type !== "MemberExpression") return;
        const method = key(callee.property, callee.computed);
        const index = method === "setAttribute" ? 0 : method === "setAttributeNS" ? 1 : -1;
        if (index >= 0 && key(args[index], true) === "data-layout-role")
          check(node, args[index + 1]);
      },
      AssignmentExpression(node) {
        const { left } = node;
        if (
          left.type === "MemberExpression" &&
          key(left.property, left.computed) === "layoutRole" &&
          left.object.type === "MemberExpression" &&
          key(left.object.property, left.object.computed) === "dataset"
        )
          context.report({ node, message: "Use a literal data-layout-role attribute." });
      },
    };
  },
});
