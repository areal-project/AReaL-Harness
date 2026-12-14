import { defineRule, type ESTree } from "@oxlint/plugins";

function name(node: ESTree.Node, computed = false) {
  if (!computed && node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
}

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep first-party tests enabled and preserve P0 reading assertions." },
  },
  create(context) {
    const file = context.filename.replaceAll("\\", "/");
    if (!/\.(test|spec)\.[cm]?[jt]sx?$/.test(file) || /(^|\/)vendor\//.test(file)) return {};
    const reading = file.endsWith("/scripts/reading-stream-p0.test.mjs");
    const required = new Set(["P0-A", "P0-B"]);

    // 按调用处的词法绑定识别导入，避免误伤同名参数和业务方法。
    function imported(node: ESTree.Node) {
      if (node.type !== "Identifier") return;
      let scope = context.sourceCode.getScope(node);
      while (scope) {
        const binding = scope.set.get(node.name);
        if (binding) {
          const def = binding.defs[0];
          if (def?.type !== "ImportBinding" || def.parent?.type !== "ImportDeclaration") return;
          const source = def.parent.source.value;
          const spec = def.node;
          const key =
            spec.type === "ImportSpecifier"
              ? name(spec.imported)
              : spec.type === "ImportNamespaceSpecifier"
                ? "*"
                : "default";
          if (
            source === "./support/reading-frame-probe.mjs" &&
            key === "assertHoldingDriftContract"
          )
            return "drift";
          if (source !== "vitest" && source !== "node:test") return;
          return key === "default" && source === "node:test" ? "test" : key;
        }
        scope = scope.upper!;
      }
    }

    function runner(node: ESTree.Node) {
      const key =
        node.type === "MemberExpression" && imported(node.object) === "*"
          ? name(node.property, node.computed)
          : imported(node);
      return key === "test" || key === "it" || key === "describe";
    }

    function hasContract(body: ESTree.BlockStatement) {
      // 两个交错场景都必须直接检查本次停止采样的结果，不能用未执行的嵌套函数充数。
      const probes = new Set<string>();
      for (const statement of body.body) {
        if (statement.type === "ReturnStatement" || statement.type === "ThrowStatement")
          return false;
        if (statement.type === "VariableDeclaration" && statement.kind === "const") {
          for (const { id, init } of statement.declarations) {
            if (
              id.type === "Identifier" &&
              init?.type === "AwaitExpression" &&
              init.argument.type === "CallExpression" &&
              name(init.argument.callee) === "stopFrameProbe"
            )
              probes.add(id.name);
          }
        }
        if (statement.type !== "ExpressionStatement") continue;
        const call = statement.expression;
        if (call.type !== "CallExpression" || imported(call.callee) !== "drift") continue;
        const probe = call.arguments[0];
        return (
          call.arguments.length === 2 &&
          probe.type === "Identifier" &&
          probes.has(probe.name) &&
          call.arguments[1].type !== "SpreadElement"
        );
      }
      return false;
    }

    return {
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type === "MemberExpression") {
          const method = name(callee.property, callee.computed);
          if ((method === "skip" || method === "only") && runner(callee.object))
            context.report({
              node,
              message: `Remove .${method}() so the complete test suite runs.`,
            });
        }
        if (
          !reading ||
          node.parent.type !== "ExpressionStatement" ||
          node.parent.parent.type !== "Program" ||
          !runner(callee)
        )
          return;
        const [title, callback] = node.arguments;
        if (title?.type !== "Literal" || typeof title.value !== "string") return;
        const id = title.value.split(" ")[0];
        if (
          required.has(id) &&
          (callback?.type === "ArrowFunctionExpression" ||
            callback?.type === "FunctionExpression") &&
          callback.body?.type === "BlockStatement" &&
          hasContract(callback.body)
        )
          required.delete(id);
      },
      "Program:exit"(node) {
        if (reading && required.size)
          context.report({
            node,
            message: `Keep ${[...required].join(", ")} with assertHoldingDriftContract(probe, label) and its default limits.`,
          });
      },
    };
  },
});
