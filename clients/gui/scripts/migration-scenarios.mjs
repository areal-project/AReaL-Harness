import { parseArgs } from "node:util";
const scenarios = ["resources", "turns", "workspace", "recovery"];

export function migrationSelection(args, resourceOnly) {
  if (!args.some((arg) => arg === "--scenario" || arg.startsWith("--scenario=")))
    return resourceOnly ? "resource-only" : "all";
  const {
    values: { scenario },
  } = parseArgs({
    args,
    options: { scenario: { type: "string", multiple: true } },
  });
  const [name] = scenario;
  if (resourceOnly || scenario.length !== 1 || !scenarios.includes(name))
    throw new Error(`Expected --scenario <${scenarios.join("|")}> alone`);
  return name;
}

// 聚合入口保留同一会话和原有顺序。单跑恢复只需要真实后台 Turn，子对话恢复由资源场景覆盖。
export async function runMigration(selection, steps, mark) {
  async function run(name, ...args) {
    const start = performance.now();
    try {
      return await steps[name](...args);
    } finally {
      mark?.(name, start);
    }
  }
  const all = selection === "all";
  const resources = all || selection === "resources" || selection === "resource-only";
  const recovery = all || selection === "recovery";
  const children = resources ? await run("resources") : undefined;
  if (selection === "resource-only") return;
  if (all || selection === "turns") await run("turns");
  if (all || selection === "workspace") await run("workspace");
  if (resources || recovery) {
    const background = await run("background");
    if (resources) await run("restoreChildren", children, background);
    if (recovery) await run("recovery", background);
  }
}
