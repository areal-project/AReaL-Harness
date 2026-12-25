import assert from "node:assert/strict";
import test from "node:test";
import { evaluateFrames, waitForPaint } from "./frame-wait.mjs";
import {
  buildChromiumLaunchOptions,
  resolveTestBrowserExecutable,
} from "./test-browser-launch.mjs";

test("all test browsers preserve scrollbars and default to headless", () => {
  const options = buildChromiumLaunchOptions();
  assert.equal(options.headless, true);
  assert.deepEqual(options.ignoreDefaultArgs, ["--hide-scrollbars"]);
  assert.equal(options.args?.includes("--no-sandbox") ?? false, process.getuid?.() === 0);
});

test("merges flags once, preserves server and persistent context options", () => {
  const args = Object.freeze(["--no-sandbox", "--offline"]);
  const options = buildChromiumLaunchOptions({
    headless: false,
    executablePath: "/test",
    port: 0,
    args,
    ignoreDefaultArgs: ["--hide-scrollbars", "--other"],
  });
  assert.deepEqual(options, {
    headless: false,
    executablePath: "/test",
    port: 0,
    args,
    ignoreDefaultArgs: ["--hide-scrollbars", "--other"],
  });
  assert.deepEqual(
    buildChromiumLaunchOptions({
      channel: "custom",
      preserveScrollbars: false,
      ignoreDefaultArgs: ["--other"],
      args,
    }),
    { channel: "custom", headless: true, ignoreDefaultArgs: ["--other"], args },
  );
});

test("resolves explicit overrides before platform defaults", () => {
  const env = {};
  for (const key of ["AREAL_CHROMIUM_BIN", "AREAL_CHROMIUM", "AREAL_GUI_TEST_BROWSER"]) {
    env[key] = "/" + key;
    assert.deepEqual(
      resolveTestBrowserExecutable(env, "linux", () => true),
      { executablePath: env[key] },
    );
  }
  assert.deepEqual(
    resolveTestBrowserExecutable({}, "linux", () => true),
    { executablePath: "/usr/bin/google-chrome" },
  );
  assert.deepEqual(
    resolveTestBrowserExecutable({}, "linux", () => false),
    { channel: "chrome" },
  );
  assert.deepEqual(
    resolveTestBrowserExecutable({}, "darwin", () => true),
    { channel: "chrome" },
  );
});

test("boolean ignoreDefaultArgs preserves Playwright semantics and scrollbar defaults", () => {
  for (const preserveScrollbars of [true, false]) {
    const options = (ignoreDefaultArgs) =>
      buildChromiumLaunchOptions({ preserveScrollbars, ignoreDefaultArgs });
    assert.equal(options(true).ignoreDefaultArgs, true);
    assert.deepEqual(
      options(false).ignoreDefaultArgs,
      preserveScrollbars ? ["--hide-scrollbars"] : false,
    );
  }
});

test("frame waits preserve real samples and fail when the renderer stops painting", async (t) => {
  const target = { evaluate: async (read, value) => read(value) };
  assert.equal(await evaluateFrames(target, (frame) => frame, 42), 42);
  await assert.rejects(
    evaluateFrames(target, () => {
      throw new Error("page error");
    }),
    /page error/,
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stalled = waitForPaint({ evaluate: () => new Promise(() => {}) });
  t.mock.timers.tick(10_000);
  await assert.rejects(stalled, /Animation frame wait timed out/);
});
