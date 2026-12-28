import { defineRule, type ESTree } from "@oxlint/plugins";

function property(node: ESTree.MemberExpression): string | undefined {
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.property.type === "Literal" && typeof node.property.value === "string")
    return node.property.value;
}

function browserGlobal(node: ESTree.Node): boolean {
  return node.type === "Identifier" && (node.name === "globalThis" || node.name === "window");
}

function socketConstructor(node: ESTree.Node): boolean {
  return (
    (node.type === "Identifier" && node.name === "WebSocket") ||
    (node.type === "MemberExpression" &&
      browserGlobal(node.object) &&
      property(node) === "WebSocket")
  );
}

function transportPrototype(node: ESTree.Node): boolean {
  return (
    node.type === "MemberExpression" &&
    property(node) === "prototype" &&
    (socketConstructor(node.object) ||
      (node.object.type === "Identifier" && node.object.name === "ServiceConnection"))
  );
}

function transportMember(node: ESTree.Node): boolean {
  return (
    socketConstructor(node) || (node.type === "MemberExpression" && transportPrototype(node.object))
  );
}

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep migrated smoke interception on the Host barrier." },
  },
  create(context) {
    const report = (node: ESTree.Node) =>
      context.report({
        node,
        message: "Use the shared Host transport barrier instead of patching transport internals.",
      });
    return {
      ClassDeclaration(node) {
        if (node.superClass && socketConstructor(node.superClass)) report(node.superClass);
      },
      ClassExpression(node) {
        if (node.superClass && socketConstructor(node.superClass)) report(node.superClass);
      },
      AssignmentExpression(node) {
        if (transportMember(node.left)) report(node.left);
      },
      UnaryExpression(node) {
        if (node.operator === "delete" && transportMember(node.argument)) report(node.argument);
      },
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== "MemberExpression") return;
        if (
          property(callee) === "defineProperty" &&
          callee.object.type === "Identifier" &&
          (callee.object.name === "Object" || callee.object.name === "Reflect") &&
          node.arguments[0] &&
          (transportPrototype(node.arguments[0]) ||
            (browserGlobal(node.arguments[0]) &&
              node.arguments[1]?.type === "Literal" &&
              node.arguments[1].value === "WebSocket"))
        )
          report(node);
        if (
          property(callee) === "require" &&
          callee.object.type === "MemberExpression" &&
          property(callee.object) === "mainModule" &&
          callee.object.object.type === "Identifier" &&
          callee.object.object.name === "process"
        )
          report(node);
      },
    };
  },
});
