import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { testBrowserArgs } from "./test-browser-args.mts";

test("macOS 隔离测试在应用入口前传入一次模拟钥匙串参数", () => {
  const flag = "--use-mock-keychain";
  const args = Object.freeze(["--no-sandbox", "app"]);
  assert.deepEqual(testBrowserArgs(args, "darwin"), [flag, ...args]);
  assert.deepEqual(testBrowserArgs([flag, ...args, flag], "darwin"), [flag, ...args]);
  assert.deepEqual(testBrowserArgs([], "darwin"), [flag]);
});

test("其他平台保留原启动参数", () => {
  for (const platform of ["linux", "win32"]) {
    assert.deepEqual(testBrowserArgs(["app"], platform), ["app"]);
  }
});

test("只有 macOS 临时测试 shell 自动向原生 worker 传入测试标记", async () => {
  const { workerEnvironment } =
    await import("../../packages/browser-automation/src/modeBBroker.ts");
  const shell = { chromium: { path: "/tmp/chrome-headless-shell" } };
  assert.deepEqual(workerEnvironment(shell, "darwin"), { AREAL_BROWSER_TEST_KEYCHAIN: "1" });
  assert.deepEqual(workerEnvironment(shell, "linux"), {});
  assert.deepEqual(workerEnvironment({ ...shell, ephemeral: false }, "darwin"), {});
  assert.deepEqual(workerEnvironment({ ...shell, headed: true }, "darwin"), {});
  assert.deepEqual(workerEnvironment({ chromium: { path: "/tmp/Chromium" } }, "darwin"), {});
});

test("两套 Playwright 的 Chromium 默认参数均只包含一次模拟钥匙串开关", () => {
  for (const owner of ["app", "packages/browser-automation"]) {
    const require = createRequire(new URL(`../../${owner}/package.json`, import.meta.url));
    const library = dirname(require.resolve("playwright-core/package.json"));
    // 升级 Playwright 时核对默认参数，避免在各个 launch 调用中重复添加。
    const { chromiumSwitches } = require(join(library, "lib/server/chromium/chromiumSwitches.js"));
    for (const channel of [undefined, "chrome"]) {
      const args = chromiumSwitches(false, channel);
      assert.equal(args.filter((arg) => arg === "--use-mock-keychain").length, 1, owner);
    }
  }
});
