import assert from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import { readFixtureHost } from "../../application-cleanup.mjs";
import {
  approveWebWorkbench,
  createScene,
  playwright,
  startModel,
  startWebWorkbenchHost,
} from "../journey-fixture.mjs";
import { cleanupStack, settle } from "./cleanup.mts";
import { negativeLaunch } from "./release.mts";
import type { Result } from "./live.mts";

assert(process.send && process.env.HOME === join(process.cwd(), "web/home"));
const kind = process.argv[2];
const stack = cleanupStack();
const result: Result = { stage: "scene", passed: false, cleanup: stack.evidence };
const controller = new AbortController();
const abort = () => controller.abort();
process.on("SIGINT", abort);
process.on("SIGTERM", abort);
process.on("disconnect", abort);
const { signal } = controller;

async function run() {
  const scene = await createScene("ck-", { scratch: process.cwd(), baseEnv: process.env });
  result.stage = "provider";
  const provider = await startModel();
  stack.defer("provider", () => provider.close());
  const env = await scene.environment("web", provider.port);
  signal.throwIfAborted();
  result.stage = "host";
  let original: Awaited<ReturnType<typeof readFixtureHost>>;
  stack.defer("host", () => settle(env, stack.evidence, original));
  const host = await startWebWorkbenchHost({ env });
  stack.defer("source", () => host.close());
  original = await readFixtureHost(env);
  assert(
    original &&
      host.sourceId &&
      host.hostId === original.hostId &&
      host.generation === original.generation,
  );
  assert.equal(host.origin, "http://127.0.0.1:" + host.port);
  result.pid = original.pid;
  result.port = host.port;
  signal.throwIfAborted();
  result.stage = "browser";
  const browser = await playwright.chromium.launch({
    executablePath:
      kind === "partial" ? join(scene.scratch, "missing-browser") : env.AREAL_CHROMIUM,
    env,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    args: [
      "--disable-background-networking",
      "--no-proxy-server",
      "--password-store=basic",
      "--use-mock-keychain",
    ],
    timeout: 30000,
  });
  stack.defer("browser", () => browser.close());
  signal.throwIfAborted();
  result.stage = "context";
  const context = await browser.newContext({
    locale: "zh-CN",
    viewport: { width: 1440, height: 900 },
    serviceWorkers: "block",
  });
  stack.defer("context", () => context.close());
  const closeOnAbort = () => {
    void context.close().catch(() => {});
  };
  signal.addEventListener("abort", closeOnAbort, { once: true });
  signal.throwIfAborted();
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  result.stage = "approval";
  await approveWebWorkbench(page, host, "areal-workbench", 30000);
  await page.getByTestId("chat-input").first().waitFor();
  result.stage = "negative-launch";
  if (kind === "boot") await negativeLaunch(page);
  if (kind === "interrupt") {
    process.send!("ready");
    await once(signal, "abort");
  }
  signal.throwIfAborted();
  result.stage = "done";
  result.passed = true;
}

try {
  await run();
} catch {
  if (signal.aborted) result.stage = "interrupted";
} finally {
  await stack.close();
  if (process.connected) {
    process.send!(result);
    process.disconnect();
  }
}
