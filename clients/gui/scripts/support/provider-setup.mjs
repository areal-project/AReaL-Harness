// 只接入 Rust 测试进程已认证的隔离 Host，不把模拟凭据交给系统钥匙串。
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createProjectConversation } from "../smoke-navigation.mjs";
import { applicationFixture } from "../application-fixture.mjs";
import { testBrowserArgs } from "./test-browser-args.mts";
import { readHostSnapshot } from "./host-observation.mts";

// 专用入口必须运行共存断言。按 Cargo 返回的本次产物定位夹具，禁止猜测旧哈希路径。
async function buildTestHost(gui) {
  const { stdout } = await promisify(execFile)(
    "cargo",
    [
      "test",
      "-p",
      "areal-host",
      "--lib",
      "--no-run",
      "--message-format=json-render-diagnostics",
      "--",
      "--test-threads=2",
    ],
    { cwd: resolve(gui, "../.."), maxBuffer: 16 * 1024 * 1024 },
  );
  const artifact = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find(
      (row) =>
        row.reason === "compiler-artifact" &&
        row.target.name === "areal_host" &&
        row.profile.test &&
        row.executable,
    );
  assert.ok(artifact, "Cargo did not return the isolated Host test binary");
  return artifact.executable;
}

export async function setupHost(testBinary, binary, root, host) {
  const gui = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const require = createRequire(join(gui, "app/package.json"));
  const { _electron: electron } = require("playwright-core");
  const env = { ...process.env };
  for (const name of Object.keys(env))
    if (/^(AREAL_|OPENAI_|ANTHROPIC_)/.test(name)) delete env[name];
  Object.assign(env, {
    HOME: join(root, "user"),
    AREAL_CORE_USER_HOME: join(root, "user"),
    AREAL_CORE_BIN: binary,
    AREAL_CORE_HOME: join(root, "core"),
    AREAL_GUI_USER_DATA: join(root, "electron"),
    NO_PROXY: "127.0.0.1,localhost,::1",
  });
  await mkdir(env.AREAL_GUI_USER_DATA, { mode: 0o700 });
  const child = spawn(
    testBinary || (await buildTestHost(gui)),
    ["--exact", "server::tests::isolated_provider_setup_host", "--nocapture", "--test-threads=2"],
    {
      env: { ...env, AREAL_SETUP_TEST_BIN_DIR: dirname(binary) },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const lines = createInterface({ input: child.stdout });
  const key = randomUUID();
  let home;
  try {
    for await (const line of lines) {
      const match = line.match(/SETUP_HOME=(.+)$/);
      if (match) {
        home = match[1];
        break;
      }
    }
    assert.ok(home);
    await host.connect(home);
    assert.equal(host.identity.pid, child.pid);
    assert.ok(host.capabilities.includes("runtimeMetadataV1"));
    assert.ok(!host.capabilities.includes("providerSetupV1"));
    assert.equal(host.hello.runtimeVersion, host.identity.executableVersion);
    assert.equal(host.hello.stagedRuntime, false);
    assert.equal(host.hello.appRunId, undefined);
  } catch (error) {
    child.kill();
    throw error;
  }
  env.AREAL_HARNESS_HOME = env.AREAL_HARNESS_SERVICE_HOME = home;
  const cli = (args, extra = {}) => {
    const output = promisify(execFile)(binary, args, {
      env: { ...env, ...extra },
      cwd: root,
      timeout: 60000,
    });
    output.child.stdin.end();
    return output;
  };
  const requests = { cli: 0, gui: 0, schedule: 0 };
  let phase = "cli";
  return {
    home,
    requests,
    authenticate(request) {
      assert.ok(
        request.headers.authorization === "Bearer " + key,
        "expected the saved fixture credential",
      );
    },
    recordTurn(messages) {
      const marker = {
        cli: "CLI_SETUP_CHECK",
        gui: "GUI_SETUP_CHECK",
        schedule: "SCHEDULE_HIBERNATION",
      }[phase];
      assert.ok(JSON.stringify(messages).includes(marker), "unexpected prompt for " + phase);
      requests[phase]++;
    },
    async save(endpoint) {
      const saved = await cli(
        [
          "setup",
          "--save-key-env",
          "FIXTURE_KEY",
          "--provider",
          "fixture",
          "--model",
          "fixture",
          "--endpoint",
          endpoint,
        ],
        { FIXTURE_KEY: key },
      );
      const id = saved.stderr.match(/Setup request ([\w-]+)/)?.[1];
      assert.ok(id);
      const receipt = JSON.parse((await cli(["setup", "--receipt", id])).stdout);
      assert.equal(receipt.generation, host.generation);
      assert.equal(receipt.state, "completed");
      assert.equal(receipt.slotRevision, 1);
      assert.equal(
        JSON.parse((await cli(["models", "--json"])).stdout).models[0].credentialBinding,
        "vault_bound_unverified",
      );
      assert.match(
        (await cli(["config", "validate"])).stdout,
        /runtime availability verified on connect/,
      );
      assert.ok(!(await readFile(join(home, "config.toml"), "utf8")).includes(key));
      assert.equal((await host.status()).generation, host.generation);
    },
    async exercise(until) {
      const workspace = join(root, "gui-project");
      const cliProject = join(root, "cli-project");
      await mkdir(cliProject);
      await mkdir(workspace);
      await promisify(execFile)("git", ["init", "-b", "main"], { cwd: workspace, env });
      const fixture = await applicationFixture(gui, join(root, "app"));
      let app;
      try {
        app = await electron.launch({
          executablePath: require("electron"),
          args: testBrowserArgs([fixture.path]),
          env,
          timeout: 120000,
        });
        const page = await app.firstWindow();
        await page.getByTestId("areal-workbench").waitFor({ timeout: 120000 });
        await until(
          async () => (await readHostSnapshot(page)).connection?.state === "ready",
          "GUI ready",
        );
        const cliResponse = await cli([
          "exec",
          "--no-session-name",
          "--workspace",
          cliProject,
          "CLI_SETUP_CHECK",
        ]);
        assert.match(cliResponse.stdout, /SCHEDULE_HIBERNATION_DONE/);
        assert.ok(requests.cli > 0);
        assert.equal((await host.status()).generation, host.generation);
        phase = "gui";
        await app.evaluate(({ dialog }, workspace) => {
          dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
        }, workspace);
        const categories = page.locator('button[aria-label="项目分类"]');
        if ((await categories.getAttribute("aria-expanded")) === "false") await categories.click();
        await page.locator('button[aria-label="打开项目"]').click();
        const choice = page.getByRole("menuitem").first();
        if (await choice.isVisible()) await choice.click();
        await until(
          async () =>
            (await readHostSnapshot(page)).projects.some(
              (row) => row.root === workspace && row.state?.connected,
            ),
          "GUI project ready",
        );
        await createProjectConversation(page, "gui-project");
        await page.getByTestId("chat-input").fill("GUI_SETUP_CHECK");
        await page.getByTestId("chat-send-button").click();
        await page.getByText("SCHEDULE_HIBERNATION_DONE", { exact: true }).first().waitFor();
        const snapshot = await readHostSnapshot(page);
        const selected = await page.getByTestId("areal-workbench").getAttribute("data-project-id");
        assert.ok(snapshot.projects.some((row) => row.root === workspace && row.id === selected));
        assert.ok(requests.gui > 0);
        await page.screenshot({ path: join(root, "gui.png") });
        const process = app.process();
        await app.evaluate(({ Menu }) =>
          Menu.getApplicationMenu()
            .items[0].submenu.items.find((item) => item.accelerator === "CmdOrCtrl+Q")
            .click(),
        );
        await until(() => process.exitCode !== null, "ordinary GUI exit");
        assert.equal(process.exitCode, 0);
        app = null;
        assert.equal((await host.status()).generation, host.generation);
        phase = "schedule";
      } catch (error) {
        await app
          ?.windows()[0]
          ?.screenshot({ path: join(root, "failure.png") })
          .catch(() => {});
        throw error;
      } finally {
        await app?.close();
        await fixture.close();
      }
    },
    cleanup() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    },
  };
}
