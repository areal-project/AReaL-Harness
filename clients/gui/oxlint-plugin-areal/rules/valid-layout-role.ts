import { relative } from "node:path";
import { defineRule, type ESTree } from "@oxlint/plugins";
import { LAYOUT_ROLES, ownsLayoutRole } from "../layout-roles.ts";

function literal(node: ESTree.Node | null | undefined) {
  return node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;
}

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Restrict layout roles to reviewed component owners and physical roles." },
  },
  create(context) {
    const file = relative(context.cwd, context.filename).replaceAll("\\", "/");
    function check(node: ESTree.Node, value: ESTree.Node | null | undefined) {
      const role = literal(value);
      if (!ownsLayoutRole(file) || !role || !LAYOUT_ROLES.includes(role))
        context.report({
          node,
          message:
            "Use a literal data-layout-role from the closed set in a shared UI or approved shell component.",
        });
    }
    return {
      JSXAttribute(node) {
        if (node.name.type === "JSXIdentifier" && node.name.name === "data-layout-role")
          check(
            node,
            node.value?.type === "JSXExpressionContainer" ? node.value.expression : node.value,
          );
      },
      Property(node) {
        if (literal(node.key) === "data-layout-role" && node.parent.type === "ObjectExpression")
          check(node, node.value);
      },
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee.type === "MemberExpression" &&
          callee.property.type === "Identifier" &&
          callee.property.name === "setAttribute" &&
          literal(node.arguments[0]) === "data-layout-role"
        )
          check(node, node.arguments[1]);
      },
      AssignmentExpression(node) {
        if (
          node.left.type === "MemberExpression" &&
          node.left.property.type === "Identifier" &&
          node.left.property.name === "layoutRole" &&
          node.left.object.type === "MemberExpression" &&
          node.left.object.property.type === "Identifier" &&
          node.left.object.property.name === "dataset"
        )
          context.report({ node, message: "Use a literal data-layout-role attribute." });
      },
    };
  },
});
