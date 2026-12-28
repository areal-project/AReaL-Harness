import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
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

export function migrationRequest(msgs) {
  // 运行时提示也使用 user 角色。保留原下标，让工具回执只匹配当前请求。
  for (let last = msgs.length - 1; last >= 0; last--) {
    const { role, content } = msgs[last];
    if (role !== "user") continue;
    const text =
      typeof content === "string" ? content : (content ?? []).map((x) => x.text ?? "").join("");
    if (!text.startsWith("AReaL runtime context (not a user request):")) return { last, text };
  }
  return { last: -1, text: "" };
}

export function migrationToolState(msgs, last) {
  // 子任务结算会追加上下文并再次请求模型，已答复的工具结果不能让父任务再次等待。
  const turn = msgs.slice(last + 1);
  const tool = turn.findLastIndex((m) => m.role === "tool");
  if (tool === -1) return "none";
  return turn.findLastIndex((m) => m.role === "assistant") > tool ? "answered" : "pending";
}

export async function migrationPreviewMode(packagedResources) {
  const build = JSON.parse(await readFile(join(packagedResources, "desktop-build.json"), "utf8"));
  const mode = build.browserRuntimeMode;
  assert.equal(mode, existsSync(join(packagedResources, "areal-browser")) ? "bundled" : "external");
  if (mode === "bundled") {
    assert.equal(build.browserRuntime, undefined);
  } else {
    const core = JSON.parse(
      await readFile(join(packagedResources, "areal-core/manifest.json"), "utf8"),
    );
    // 本地 slim 包允许不带签名介质，此时桌面与 Core 都不能声明摘要。
    if (build.browserRuntime === undefined && ["debug", "release-local"].includes(core.profile)) {
      assert.equal(core.browserRuntimeDescriptorSha256, undefined);
      return "unavailable";
    }
    assert.match(build.browserRuntime?.descriptorSha256, /^[a-f0-9]{64}$/);
    assert.equal(core.browserRuntimeDescriptorSha256, build.browserRuntime.descriptorSha256);
  }
  return mode;
}
