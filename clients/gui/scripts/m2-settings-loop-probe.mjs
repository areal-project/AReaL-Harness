import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { closeSmokeApplication } from "./application-cleanup.mjs";
import { readCoreThread } from "./support/core-observation.mjs";
import { until } from "./support/desktop-fixture.mjs";
import { callHost } from "./support/host-command-test-helper.mts";
import { readHostSnapshot } from "./support/host-observation.mts";
import { installHostTransportBarrier } from "./support/host-transport-barrier.mjs";
import { coreBin, gui, playwright, sendReady, startModel } from "./support/journey-fixture.mjs";
import { elapsed, observePageErrors, runProbe, services } from "./support/real-host-probe.mjs";
import { testBrowserArgs } from "./support/test-browser-args.mts";

const require = createRequire(new URL("../app/package.json", import.meta.url));
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const providerName = "Persistence fixture";
const defaultModel = { providerId: "fixture", modelId: "fixture-alt" };
const server = { command: "/usr/bin/true", args: ["fixture", "--local"] };
const skill = "loop-skill";
const hook = {
  name: "loop-hook",
  event: "PreToolUse",
  matcher: "*",
  argv: ["/usr/bin/true"],
  timeoutMs: 10000,
};

async function rejectedBeta(page, path, toggle) {
  const before = await readFile(path, "utf8");
  await page.evaluate(installHostTransportBarrier);
  await page.evaluate(() => {
    globalThis.barrier = globalThis.createHostTransportBarrier((frame) => {
      if (frame.method !== "library.command" || frame.params.key !== "betaUpdates") return;
      const evidence = (globalThis.rejection = {
        id: frame.id,
        commandId: frame.commandId,
        value: frame.params.value,
      });
      // 保留原命令、请求 ID 和连接，只把布尔值改为非法输入，由真实 Host 做拒绝决定。
      return {
        data: JSON.stringify({ ...frame, params: { ...frame.params, value: "invalid" } }),
        onResponse(reply) {
          evidence.reply = reply.id;
          evidence.code = reply.error?.code;
        },
      };
    });
  });
  try {
    await toggle.click();
    await page.waitForFunction(() => globalThis.rejection?.reply);
    const rejected = await page.evaluate(() => globalThis.rejection);
    assert.equal(rejected.id, rejected.reply);
    assert.ok(rejected.commandId);
    assert.equal(rejected.value, false);
    assert.equal(rejected.code, "INVALID_PARAMS");
    const alert = page.getByRole("alert");
    await alert.waitFor();
    const message = await alert.innerText();
    assert.match(message, /[\u4e00-\u9fff]/);
    assert.doesNotMatch(message, /INVALID_PARAMS|Error:|\bat [^ ]+\(/);
    assert.equal(await toggle.isChecked(), true);
    assert.equal(await toggle.isEnabled(), true);
    assert.equal((await readHostSnapshot(page)).library.settings.betaUpdates, true);
    assert.equal(await readFile(path, "utf8"), before);
    return rejected.code;
  } finally {
    await page.evaluate(() => globalThis.barrier.restore());
  }
}

await runProbe("m2", startModel, async ({ env, scene, generation, report, model }) => {
  // 桌面默认以同一配置根启动 Host 与项目，确保用户插件库也正是活动项目读到的库。
  env.AREAL_HARNESS_HOME = env.AREAL_HARNESS_SERVICE_HOME;
  const library = join(env.AREAL_CORE_HOME, "library.json");
  const plugins = join(env.AREAL_HARNESS_SERVICE_HOME, "plugins");
  const diskPlugin = () => readJson(join(plugins, "state.json"));
  const errors = [];
  let threadId, projectId;
  const run = async (write) =>
    generation(async ({ ready, onClose }) => {
      const app = await playwright._electron.launch({
        executablePath: require("electron"),
        args: testBrowserArgs([
          ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
          join(gui, "app"),
        ]),
        env,
      });
      onClose(() => closeSmokeApplication(app));
      const page = await app.firstWindow();
      observePageErrors(page, errors);
      page.setDefaultTimeout(12000);
      const button = (name) => page.getByRole("button", { name, exact: true });
      const field = (name) => page.getByLabel(name, { exact: true });
      const call = (name, params) => callHost(page, name, params);
      const providers = () => call("providers", { operation: "list" });
      const resources = (operation, params = {}) => call("resources", { operation, ...params });
      const manage = (operation, params = {}) => call("manage", { operation, ...params });
      const workbench = page.getByTestId("areal-workbench");
      const assertHealthy = async (area) => {
        assert.deepEqual(errors, []);
        assert.equal(await page.getByRole("alert").count(), 0, "unexpected alert in " + area);
      };
      const check = async (area, test) => {
        console.error("M2", write ? "write" : "reread", area);
        const start = performance.now();
        await test();
        await assertHealthy(area);
        report.results.push({ area, write, ms: elapsed(start) });
      };
      await page.getByTestId("chat-input").waitFor();
      await ready();
      await assertHealthy("startup");
      await check("permissions", async () => {
        if (write) {
          await app.evaluate(({ dialog }, folder) => {
            dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
          }, scene.project);
          if ((await button("项目分类").getAttribute("aria-expanded")) === "false")
            await button("项目分类").click();
          await button("打开项目").click();
          const create = button("在项目 demo 中新建对话");
          await create.hover();
          await create.click();
          const input = page.getByTestId("chat-input");
          await input.fill("取消后的继续消息");
          await sendReady(page);
          await input.press("Enter");
          await page
            .locator('section[data-turn-status="completed"]')
            .filter({ hasText: "取消后继续完成" })
            .waitFor();
          threadId = await workbench.getAttribute("data-thread-id");
          projectId = await workbench.getAttribute("data-project-id");
          assert.ok(threadId && projectId);
          await page.getByRole("button", { name: /^更改权限/ }).click();
          await page.getByRole("menuitemradio", { name: /^请求审批/ }).click();
        } else {
          await page
            .locator(`[data-testid="areal-workbench"][data-thread-id="${threadId}"]`)
            .waitFor();
          assert.equal(await workbench.getAttribute("data-project-id"), projectId);
          await call("connect", { projectId });
          await until(
            async () =>
              (await services(env)).some(
                (s) => s.workspace === scene.project && s.state === "ready",
              ),
            "restarted project service",
          );
        }
        await button("更改权限 · 请求审批").waitFor();
        const thread = await readCoreThread({
          binary: coreBin,
          gui,
          env,
          workspace: scene.project,
          threadId,
        });
        assert.equal(thread.desktop.configuration.options.permissionPreset, "ask");
        const stored = await readJson(
          join(env.AREAL_CORE_HOME, projectId, "state", threadId + ".json"),
        );
        assert.equal(stored.thread.id, threadId);
        assert.equal(stored.thread.desktop.configuration.options.permissionPreset, "ask");
        assert.equal(
          stored.thread.desktop.configuration.revision,
          thread.desktop.configuration.revision,
        );
        report.threadId = threadId;
        assert.equal(thread.turns.length, 1);
      });
      await button("设置").click();
      await check("providers", async () => {
        await button("模型设置").click();
        const name = field("供应商名称");
        if (write) {
          await name.fill(providerName);
          await button("保存").click();
          await until(async () => {
            const catalog = await providers();
            return catalog.data.some((p) => p.name === providerName) && !catalog.pendingApply;
          }, "provider applied");
          await call("providers", {
            operation: "defaultAndApply",
            expectedRevision: (await providers()).revision,
            model: defaultModel,
          });
        }
        await until(async () => {
          const status = await providers();
          return status.defaultModel?.modelId === defaultModel.modelId && !status.pendingApply;
        }, "default model applied");
        const catalog = await providers();
        assert.deepEqual(catalog.defaultModel, defaultModel);
        assert.equal(catalog.data.find((p) => p.id === "fixture").name, providerName);
        assert.equal(await name.inputValue(), providerName);
        assert.ok(
          catalog.data
            .find((p) => p.id === "fixture")
            .models.some((m) => m.id === defaultModel.modelId && m.enabled),
        );
        await page
          .getByRole("switch", { name: "启用模型 fixture-alt", exact: true, checked: true })
          .waitFor();
        const disk = JSON.parse(
          execFileSync(
            "python3",
            [
              "-c",
              `import json, sys, tomllib
with open(sys.argv[1], "rb") as source:
    model = tomllib.load(source)["model"]
provider = model["providers"]["fixture"]
print(json.dumps([model["provider"], model["name"], provider["name"], [m["id"] for m in provider["models"] if m["enabled"]]]))`,
              env.AREAL_CORE_CONFIG,
            ],
            { encoding: "utf8" },
          ),
        );
        assert.deepEqual(disk, [
          "fixture",
          "fixture-alt",
          providerName,
          ["fixture", "fixture-alt"],
        ]);
      });
      await check("hooks", async () => {
        await button("钩子").click();
        if (write) {
          await button("添加钩子").click();
          await field("钩子名称").fill(hook.name);
          await field("命令参数（JSON 数组）").fill(JSON.stringify(hook.argv));
          await button("保存钩子").click();
        }
        await page.getByText(hook.name, { exact: true }).waitFor();
        const saved = await resources("hooks");
        assert.deepEqual(saved.hooks, [hook]);
        assert.equal(saved.path, join(env.AREAL_CORE_HOME, "tool-extensions.json"));
        assert.deepEqual((await readJson(saved.path)).hooks, [hook]);
        assert.equal(await page.evaluate(() => localStorage.getItem("areal-hooks-editor")), null);
      });
      await page
        .getByLabel("集成", { exact: true })
        .getByRole("button", { name: "插件", exact: true })
        .click();
      const tab = (name) =>
        page
          .getByRole("tablist", { name: "已安装资源类型" })
          .getByRole("tab", { name, exact: true })
          .click();
      await check("MCP + plugin", async () => {
        await tab("MCP");
        if (write) {
          await button("新增 MCP").click();
          await field("服务 ID").fill("loop");
          await field("命令").fill(server.command);
          await field("参数（每行一个）").fill(server.args.join("\n"));
          await button("保存 MCP 配置").click();
        }
        await button("编辑 MCP loop").waitFor();
        const row = page.getByRole("article", { name: "loop", exact: true });
        assert.ok((await row.innerText()).includes([server.command, ...server.args].join(" ")));
        const installed = await manage("mcp");
        const entry = installed.data.find((item) => item.name === "loop");
        assert.deepEqual(entry.server, server);
        assert.equal(entry.id, "loop@local-mcp");
        if (write) {
          assert.equal((await diskPlugin()).user[entry.id], true);
          await manage("pluginConfigure", {
            projectId,
            id: entry.id,
            scope: "user",
            enabled: false,
            expectedRevision: installed.revision,
          });
        }
        const state = await diskPlugin();
        assert.equal(state.user[entry.id], false);
        const plugin = await manage("plugin", { projectId, id: entry.id });
        assert.equal(plugin.installed, true);
        assert.equal(plugin.enabled, false);
        assert.equal((await manage("mcp")).revision, state.revision);
        assert.deepEqual(
          (await readJson(join(plugins, "local-mcp/plugins/loop/.mcp.json"))).mcpServers.loop,
          server,
        );
        if (!write) {
          await tab("插件");
          await page
            .getByRole("switch", {
              name: "在当前项目启用插件 " + entry.id,
              exact: true,
              checked: false,
            })
            .waitFor();
        }
      });
      await check("skills", async () => {
        const skills = () => resources("skills", { scope: "user" });
        if (write)
          await resources("skillSave", {
            scope: "user",
            id: skill,
            name: skill,
            description: "Local fixture",
            content: "Inspect the fixture.",
            expectedRevision: (await skills()).revision,
          });
        await tab("Skills");
        const toggle = page.getByRole("switch", { name: /Skills loop-skill/ });
        if (write) {
          assert.equal(await toggle.isChecked(), true);
          await toggle.click();
        }
        await page.getByRole("switch", { name: /Skills loop-skill/, checked: false }).waitFor();
        const current = await skills();
        assert.equal(current.data.find((item) => item.id === skill).enabled, false);
        const disk = await readJson(join(env.AREAL_CORE_HOME, "resources.json"));
        assert.equal(disk.revision, current.revision);
        assert.equal(disk.skills.user[skill], false);
        const content = await readFile(join(env.HOME, ".agents/skills", skill, "SKILL.md"), "utf8");
        assert.ok(content.includes("Inspect the fixture."));
      });
      const betaToggle = page.getByRole("switch", { name: "接收 Beta 版本", exact: true });
      await check("betaUpdates", async () => {
        await button("常规").click();
        await page.getByText("高级", { exact: true }).click();
        if (write) {
          assert.equal(await betaToggle.isChecked(), false);
          await betaToggle.click();
        }
        await page.getByRole("switch", { name: "接收 Beta 版本", checked: true }).waitFor();
        assert.equal((await readJson(library)).settings.betaUpdates, true);
        assert.equal((await readHostSnapshot(page)).library.settings.betaUpdates, true);
      });
      if (write) report.rejection = await rejectedBeta(page, library, betaToggle);
      await button("返回应用").click();
      await button("设置").waitFor();
      await assertHealthy("workbench");
    });
  await run(true);
  await run(false);
  assert.deepEqual(errors, []);
  report.consoleAndPageErrors = errors.length;
  assert.equal(model.requests.filter((r) => r.userText === "取消后的继续消息").length, 1);
});
