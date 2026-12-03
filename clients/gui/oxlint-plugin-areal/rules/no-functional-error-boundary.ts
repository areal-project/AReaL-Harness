import { defineRule, type ESTree } from "@oxlint/plugins";

const BOUNDARY_NAME = /ErrorBoundary$/;

function unwrapFunctionInit(
  node: ESTree.Expression | null | undefined,
): ESTree.FunctionExpression | ESTree.ArrowFunctionExpression | null {
  let current = node ?? null;
  while (current) {
    if (current.type === "FunctionExpression" || current.type === "ArrowFunctionExpression") {
      return current;
    }
    if (current.type === "TSAsExpression" || current.type === "TSSatisfiesExpression") {
      current = current.expression;
      continue;
    }
    if (current.type === "CallExpression" && current.arguments.length > 0) {
      const callee = current.callee;
      const calleeName =
        callee.type === "Identifier"
          ? callee.name
          : callee.type === "MemberExpression" &&
              !callee.computed &&
              callee.property.type === "Identifier"
            ? callee.property.name
            : null;
      if (calleeName === "memo" || calleeName === "forwardRef") {
        const first = current.arguments[0];
        if (first && first.type !== "SpreadElement") {
          current = first;
          continue;
        }
      }
    }
    break;
  }
  return null;
}

function jsxElementName(name: ESTree.JSXTagNameExpression): string | null {
  if (name.type === "JSXIdentifier") return name.name;
  if (name.type === "JSXMemberExpression") {
    return name.property.type === "JSXIdentifier" ? name.property.name : null;
  }
  return null;
}

function delegatesToErrorBoundary(root: ESTree.Node, selfName: string): boolean {
  const stack: unknown[] = [root];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    const record = current as Record<string, unknown>;
    if (record.type === "JSXOpeningElement" && record.name) {
      const tag = jsxElementName(record.name as ESTree.JSXTagNameExpression);
      if (tag && BOUNDARY_NAME.test(tag) && tag !== selfName) {
        return true;
      }
    }
    for (const [key, value] of Object.entries(record)) {
      if (key === "parent" || key === "loc" || key === "range") continue;
      if (value && typeof value === "object") stack.push(value);
    }
  }
  return false;
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow functional *ErrorBoundary shells that do not delegate to a class ErrorBoundary.",
    },
  },
  create(context) {
    function check(
      reportNode: ESTree.Node,
      name: string,
      fnNode:
        | ESTree.FunctionDeclaration
        | ESTree.FunctionExpression
        | ESTree.ArrowFunctionExpression,
    ) {
      if (!BOUNDARY_NAME.test(name)) return;
      if (delegatesToErrorBoundary(fnNode.body, name)) return;
      context.report({
        node: reportNode,
        message: `Functional component "${name}" cannot catch React render errors; implement a class ErrorBoundary or delegate to <ErrorBoundary>.`,
      });
    }

    return {
      FunctionDeclaration(node) {
        if (!node.id) return;
        check(node.id, node.id.name, node);
      },
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier") return;
        const fn = unwrapFunctionInit(node.init);
        if (!fn) return;
        check(node.id, node.id.name, fn);
      },
    };
  },
});
