import { defineRule, type ESTree } from "@oxlint/plugins";

function propertyName(node: ESTree.MemberExpression): string | undefined {
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.property.type === "Literal" && typeof node.property.value === "string")
    return node.property.value;
  return undefined;
}

function unwrapAssignmentRight(node: ESTree.Expression): ESTree.Expression {
  let current = node;
  while (current.type === "AssignmentExpression") {
    current = current.right;
  }
  return current;
}

function isZeroArgResolveCall(node: ESTree.Node | null | undefined): boolean {
  return (
    !!node &&
    node.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "resolve" &&
    node.arguments.length === 0
  );
}

function isSilentResolveHandler(node: ESTree.Expression): boolean {
  if (node.type !== "ArrowFunctionExpression" && node.type !== "FunctionExpression") return false;
  if (node.body.type === "BlockStatement") {
    if (node.body.body.length !== 1) return false;
    const only = node.body.body[0];
    if (only.type === "ExpressionStatement") return isZeroArgResolveCall(only.expression);
    if (only.type === "ReturnStatement") return isZeroArgResolveCall(only.argument);
    return false;
  }
  return isZeroArgResolveCall(node.body);
}

const MUTATING_IDB_PATTERN = /["']readwrite["']|\.(?:put|delete|add|clear)\s*\(/;

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow silently resolving IndexedDB write/delete transaction onabort/onerror handlers without signalling failure.",
    },
  },
  create(context) {
    return {
      AssignmentExpression(node) {
        if (node.left.type !== "MemberExpression") return;
        const prop = propertyName(node.left);
        if (prop !== "onabort" && prop !== "onerror") return;
        const handler = unwrapAssignmentRight(node.right);
        if (!isSilentResolveHandler(handler)) return;

        // 仅拦截 IndexedDB 写/删事务（readwrite 或 put/delete/add/clear），避免误伤只读预热或非 IDB 回调。
        let scope: ESTree.Node | undefined = node.parent;
        while (
          scope &&
          scope.type !== "FunctionExpression" &&
          scope.type !== "ArrowFunctionExpression" &&
          scope.type !== "FunctionDeclaration"
        ) {
          scope = scope.parent;
        }
        const scopeText = scope ? context.sourceCode.getText(scope) : "";
        if (!MUTATING_IDB_PATTERN.test(scopeText)) return;

        context.report({
          node,
          message:
            "IndexedDB mutating transaction onabort/onerror must signal failure (e.g. resolve(false) or reject(tx.error)), not silently resolve().",
        });
      },
    };
  },
});
