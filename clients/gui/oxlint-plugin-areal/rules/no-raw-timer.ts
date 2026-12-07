import { defineRule, type ESTree } from "@oxlint/plugins";

const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self"]);
const RAW_TIMERS = new Set(["setTimeout", "setInterval", "requestIdleCallback"]);

function matchRawTimerName(node: ESTree.Node): string | null {
  if (node.type === "Identifier") {
    return RAW_TIMERS.has(node.name) ? node.name : null;
  }
  if (node.type !== "MemberExpression" || node.object.type !== "Identifier") return null;
  if (!GLOBAL_OBJECTS.has(node.object.name)) return null;
  const { property } = node;
  if (!node.computed && property.type === "Identifier" && RAW_TIMERS.has(property.name)) {
    return property.name;
  }
  if (
    node.computed &&
    property.type === "Literal" &&
    typeof property.value === "string" &&
    RAW_TIMERS.has(property.value)
  ) {
    return property.value;
  }
  return null;
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow calling raw setTimeout/setInterval/requestIdleCallback directly in GUI code; use shared scheduling primitives.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const timerName = matchRawTimerName(node.callee);
        if (!timerName) return;
        context.report({
          node: node.callee,
          message: `R-CHECK-023: Do not call raw ${timerName} directly in GUI code; use scheduleIdleTask, usePolling, or useTransientFlag/useTransientValue from renderer/src/lib/ instead.`,
        });
      },
    };
  },
});
