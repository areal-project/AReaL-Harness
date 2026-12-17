import { defineRule, type ESTree } from "@oxlint/plugins";

// 只允许尚未迁移的调用，按脚本和启动方法逐项扣减，迁移时同步删除。
const remainingLaunches: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "backend-toast-ui-smoke.mjs": ["launch"],
  "bounded-history-ui-smoke.mjs": ["launch"],
  "bug-report-ui-smoke.mjs": ["launch"],
  "cloud-lifecycle-smoke.mjs": ["launch"],
  "connection-recovery-smoke.mjs": ["launch"],
  "conversation-dual-product-t3-functional.mjs": [
    "launch",
    "launchPersistentContext",
    "launchPersistentContext",
    "launch",
  ],
  "conversation-dual-product-t3.mjs": ["launch"],
  "conversation-flow-smoke.mjs": ["launch"],
  "execution-artifact-ui-smoke.mjs": ["launch"],
  "execution-trace-ui-smoke.mjs": ["launch"],
  "feedback-ui-smoke.mjs": ["launch"],
  "history-navigation-ui-smoke.mjs": ["launch"],
  "history-upgrade-smoke.mjs": ["launch"],
  "layout-shift-audit.mjs": ["launchPersistentContext", "launchPersistentContext", "launch"],
  "message-derivation-ui-smoke.mjs": ["launch"],
  "provider-startup-recovery.mjs": ["launch"],
  "remote-gui-quit-e2e.mjs": ["launch"],
  "remote-network-settings.test.mjs": ["launch", "launch"],
  "scheduled-workspace-ui-smoke.mjs": ["launch"],
  "session-load-performance.mjs": ["launch"],
  "sidebar-p0-ui-smoke.mjs": ["launch"],
  "sidebar-p2-ui-smoke.mjs": ["launch"],
  "stop-turn-smoke.mjs": ["launch"],
  "theme-evidence.mjs": ["launch"],
  "thread-restoration-ui-smoke.mjs": ["launch"],
  "tool-detail-ui-smoke.mjs": ["launch"],
  "trajectory-ui-smoke.mjs": ["launch"],
  "ux-journeys.mjs": ["launch"],
  "web-journeys.mjs": ["launch"],
  "web-partial-migration-smoke.mjs": ["launch"],
  "worktree-ui-smoke.mjs": ["launch"],
});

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
    const path = context.filename.replaceAll("\\", "/").split("/scripts/")[1] ?? "";
    const remaining = [...(remainingLaunches[path] ?? [])];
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
      const index = remaining.indexOf(name);
      if (index >= 0) remaining.splice(index, 1);
      else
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
      "Program:exit"(node) {
        if (remaining.length)
          context.report({
            node,
            message: "Unused Chromium launch allowance for " + path + ": " + remaining.join(", "),
          });
      },
    };
  },
});
