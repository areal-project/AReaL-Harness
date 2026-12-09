import { defineRule, type ESTree } from "@oxlint/plugins";

const OBJECT_ENUMERATION_METHODS = new Set(["keys", "entries", "values"]);

function propertyName(node: ESTree.Node | null | undefined, computed = false): string | undefined {
  if (!node) return undefined;
  if (!computed && node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
}

function memberProperty(node: ESTree.MemberExpression): string | undefined {
  return propertyName(node.property, node.computed);
}

function unwrap(node: ESTree.Node | null | undefined): ESTree.Node | null | undefined {
  let current = node;
  while (
    current &&
    (current.type === "ChainExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "ParenthesizedExpression")
  ) {
    current = (current as { expression: ESTree.Node }).expression;
  }
  return current;
}

function isExportsExpression(
  node: ESTree.Node | null | undefined,
  exportsBindings: Set<string>,
): boolean {
  const target = unwrap(node);
  if (!target) return false;
  if (target.type === "MemberExpression") {
    return memberProperty(target) === "exports";
  }
  if (target.type === "Identifier") {
    return target.name === "exports" || exportsBindings.has(target.name);
  }
  return false;
}

function isExportsScrapeCall(node: ESTree.CallExpression, exportsBindings: Set<string>): boolean {
  const callee = unwrap(node.callee);
  if (!callee || callee.type !== "MemberExpression") return false;
  const object = unwrap(callee.object);
  const method = memberProperty(callee);
  if (
    object?.type === "Identifier" &&
    object.name === "Object" &&
    method &&
    OBJECT_ENUMERATION_METHODS.has(method)
  ) {
    return isExportsExpression(node.arguments[0], exportsBindings);
  }
  return false;
}

function containsExportsScrape(
  node: ESTree.Node | null | undefined,
  exportsBindings: Set<string>,
  scrapedBindings: Set<string>,
): boolean {
  const target = unwrap(node);
  if (!target) return false;
  if (target.type === "CallExpression") {
    if (isExportsScrapeCall(target, exportsBindings)) return true;
    const callee = unwrap(target.callee);
    if (
      callee?.type === "MemberExpression" &&
      containsExportsScrape(callee.object, exportsBindings, scrapedBindings)
    ) {
      return true;
    }
    return target.arguments.some((arg) =>
      containsExportsScrape(
        arg.type === "SpreadElement" ? arg.argument : arg,
        exportsBindings,
        scrapedBindings,
      ),
    );
  }
  if (target.type === "ArrayExpression") {
    return target.elements.some((el) =>
      el
        ? containsExportsScrape(
            el.type === "SpreadElement" ? el.argument : el,
            exportsBindings,
            scrapedBindings,
          )
        : false,
    );
  }
  if (target.type === "Identifier") {
    return scrapedBindings.has(target.name);
  }
  return false;
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow scraping package.json exports into Vite optimizeDeps in smoke scripts.",
    },
  },
  create(context) {
    let optimizeDepsDepth = 0;
    const exportsBindings = new Set<string>();
    const scrapedBindings = new Set<string>();

    const report = (node: ESTree.Node) =>
      context.report({
        node,
        message:
          "Use createRendererSmokeServer / resolveWorkbenchOptimizeDeps from ./support/vite-smoke-server.mjs instead of scraping package.json exports into optimizeDeps.",
      });

    return {
      VariableDeclarator(node) {
        if (node.id.type === "Identifier" && node.init) {
          if (isExportsExpression(node.init, exportsBindings)) {
            exportsBindings.add(node.id.name);
          } else if (containsExportsScrape(node.init, exportsBindings, scrapedBindings)) {
            scrapedBindings.add(node.id.name);
          }
        } else if (node.id.type === "ObjectPattern") {
          for (const prop of node.id.properties) {
            if (
              prop.type === "Property" &&
              propertyName(prop.key, prop.computed) === "exports" &&
              prop.value.type === "Identifier"
            ) {
              exportsBindings.add(prop.value.name);
            }
          }
        }
      },
      Property(node) {
        if (propertyName(node.key, node.computed) === "optimizeDeps") {
          optimizeDepsDepth++;
        }
      },
      "Property:exit"(node) {
        if (propertyName(node.key, node.computed) === "optimizeDeps") {
          optimizeDepsDepth = Math.max(0, optimizeDepsDepth - 1);
        }
      },
      CallExpression(node) {
        if (optimizeDepsDepth > 0 && isExportsScrapeCall(node, exportsBindings)) {
          report(node);
        }
      },
      Identifier(node) {
        if (optimizeDepsDepth > 0 && scrapedBindings.has(node.name)) {
          const parent = (node as ESTree.Node & { parent?: ESTree.Node }).parent;
          if (
            parent?.type === "Property" &&
            !parent.computed &&
            parent.key === node &&
            !parent.shorthand
          ) {
            return;
          }
          report(node);
        }
      },
    };
  },
});
