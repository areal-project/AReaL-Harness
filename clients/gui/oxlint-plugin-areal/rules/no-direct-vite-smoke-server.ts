import { defineRule, type ESTree } from "@oxlint/plugins";

const VITE_PACKAGES = new Set(["vite", "vite-plus"]);

function stringLiteralValue(node: ESTree.Node | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (
    node.type === "TemplateLiteral" &&
    node.expressions.length === 0 &&
    node.quasis.length === 1
  ) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  }
  return undefined;
}

function propertyName(node: ESTree.Node | null | undefined, computed = false): string | undefined {
  if (!node) return undefined;
  if (!computed && node.type === "Identifier") return node.name;
  return stringLiteralValue(node);
}

function isViteSpecifier(source: string | undefined): boolean {
  return source !== undefined && VITE_PACKAGES.has(source);
}

function unwrap(node: ESTree.Node | null | undefined): ESTree.Node | null | undefined {
  let current = node;
  while (
    current &&
    (current.type === "AwaitExpression" ||
      current.type === "ChainExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "ParenthesizedExpression")
  ) {
    current =
      (current as { argument?: ESTree.Node; expression?: ESTree.Node }).expression ??
      (current as { argument?: ESTree.Node }).argument;
  }
  return current;
}

function containsViteLiteral(node: ESTree.Node | null | undefined): boolean {
  const target = unwrap(node);
  if (!target) return false;
  if (isViteSpecifier(stringLiteralValue(target))) return true;
  if (target.type === "CallExpression") {
    return (
      containsViteLiteral(target.callee) ||
      target.arguments.some((arg) =>
        containsViteLiteral(arg.type === "SpreadElement" ? arg.argument : arg),
      )
    );
  }
  if (target.type === "MemberExpression") {
    return (
      containsViteLiteral(target.object) ||
      (target.computed && containsViteLiteral(target.property))
    );
  }
  return false;
}

function isViteModuleLoader(node: ESTree.Node | null | undefined): boolean {
  const target = unwrap(node);
  if (!target) return false;
  if (target.type === "ImportExpression") {
    return containsViteLiteral(target.source);
  }
  if (
    target.type === "CallExpression" &&
    target.callee.type === "Identifier" &&
    target.callee.name === "require" &&
    target.arguments.length >= 1
  ) {
    return isViteSpecifier(stringLiteralValue(target.arguments[0]));
  }
  return false;
}

function objectPatternExtractsCreateServer(pattern: ESTree.ObjectPattern): boolean {
  return pattern.properties.some(
    (prop) => prop.type === "Property" && propertyName(prop.key, prop.computed) === "createServer",
  );
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow importing createServer directly from vite or vite-plus in GUI scripts; use createRendererSmokeServer instead.",
    },
  },
  create(context) {
    const viteNamespaces = new Set<string>();
    const report = (node: ESTree.Node) =>
      context.report({
        node,
        message:
          "Do not import createServer directly from vite or vite-plus in scripts; use createRendererSmokeServer from ./support/vite-smoke-server.mjs instead.",
      });

    return {
      ImportDeclaration(node) {
        if (!isViteSpecifier(stringLiteralValue(node.source))) return;
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
            propertyName(specifier.imported) === "createServer"
          ) {
            report(specifier);
          } else if (
            specifier.type === "ImportNamespaceSpecifier" ||
            specifier.type === "ImportDefaultSpecifier"
          ) {
            viteNamespaces.add(specifier.local.name);
          }
        }
      },
      VariableDeclarator(node) {
        if (!node.init || !isViteModuleLoader(node.init)) return;
        if (node.id.type === "ObjectPattern" && objectPatternExtractsCreateServer(node.id)) {
          report(node);
        } else if (node.id.type === "Identifier") {
          viteNamespaces.add(node.id.name);
        }
      },
      MemberExpression(node) {
        if (propertyName(node.property, node.computed) !== "createServer") return;
        const object = unwrap(node.object);
        if (object?.type === "Identifier" && viteNamespaces.has(object.name)) {
          report(node);
        } else if (isViteModuleLoader(object)) {
          report(node);
        }
      },
    };
  },
});
