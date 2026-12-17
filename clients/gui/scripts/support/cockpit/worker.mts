import { launchTestChromiumServer } from "../test-browser-launch.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import { readFixtureHost } from "../../application-cleanup.mjs";
import {
  approveWebWorkbench,
  createScene,
  playwright,
  startWebWorkbenchHost,
} from "../journey-fixture.mjs";
import { cleanupStack, contextCloser, settle, type HostGeneration } from "./cleanup.mts";
import { negativeLaunch } from "./release.mts";
import { startProvider } from "./provider.mts";
import { router } from "./router.mts";
import { validatePlan, OracleFailure, isFault, faults, type Observation } from "./plan.mts";
import { scenario } from "./scenario.mts";
import type { Result } from "./live.mts";

assert(process.send && process.env.HOME === join(process.cwd(), "web/home"));
const kind = process.argv[2];
const incoming = kind === "scenario" ? once(process, "message") : undefined;
const stack = cleanupStack();
const result: Result = { stage: "scene", passed: false, cleanup: stack.evidence };
const controller = new AbortController();
const abort = () => controller.abort();
process.on("SIGINT", abort);
process.on("SIGTERM", abort);
process.on("disconnect", abort);
const { signal } = controller;
process.send({ workerPid: process.pid });

async function run() {
  const plan = incoming ? validatePlan((await incoming)[0]) : undefined;
  result.step = plan?.steps[0].ref ?? "T";
  const events: Observation[] = [];
  result.events = events;
  const record = (event: string, source: Observation["source"]) => {
    if (events.length >= 128) {
      abort();
      return;
    }
    events.push({ event, source, step: result.step! });
  };
  const options = { scratch: process.cwd(), baseEnv: process.env };
  const scene = await createScene("ck-", options);
  result.stage = "provider";
  const provider = await startProvider(
    Number(process.argv[3]),
    plan?.case === "empty-stream-retry" && plan.variant === "mutation"
      ? faults[plan.case].mutationScript
      : isFault(plan?.case)
        ? faults[plan.case].script
        : undefined,
  );
  result.requests = provider.records;
  stack.defer("provider", () => provider.close());
  const env: NodeJS.ProcessEnv = await scene.environment("web", provider.port);
  signal.throwIfAborted();
  result.stage = "host";
  let original: HostGeneration | undefined;
  let crashed: HostGeneration | undefined;
  stack.defer("host", () => settle(env, stack.evidence, original, crashed));
  const launch = () =>
    startWebWorkbenchHost({
      env,
      defaultProfile: undefined,
      desktopConfig: undefined,
      legacyServiceHome: undefined,
    });
  let host = await launch();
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
  const server = await launchTestChromiumServer({
    host: "127.0.0.1",
    port: 0,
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
  stack.defer("browser", () => server.close());
  const browserPid = server.process().pid;
  assert(browserPid && browserPid > 1);
  process.send!({ browserPid });
  const browser = await playwright.chromium.connect(server.wsEndpoint(), { timeout: 30000 });
  result.browserVersion = browser.version();
  signal.throwIfAborted();
  result.stage = "context";
  const wire = router((event) => record(event, "wire"));
  result.stats = wire.stats;
  if (plan) {
    stack.defer("streams", () => provider.cancel());
    stack.defer("router", () => wire.close());
  }
  const context = await browser.newContext({
    locale: "zh-CN",
    viewport: { width: 1440, height: 900 },
    serviceWorkers: "block",
  });
  const closeContext = contextCloser(context);
  stack.defer("context", closeContext);
  const closeOnAbort = () => {
    void closeContext().catch(() => {});
  };
  signal.addEventListener("abort", closeOnAbort, { once: true });
  signal.throwIfAborted();
  if (plan)
    await context.addInitScript(() => {
      localStorage.setItem(
        "areal-gui:application-preferences",
        JSON.stringify({ nextPromptSuggestions: false }),
      );
    });
  if (plan) await context.routeWebSocket(/\/host\/socket$/, wire.route);
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  result.stage = "approval";
  await approveWebWorkbench(page, host, "areal-workbench", 30000);
  await page.getByTestId("chat-input").first().waitFor();
  result.stage = "negative-launch";
  if (plan)
    await scenario(plan, {
      page,
      host,
      crash(pid) {
        assert(plan.case === "host-restart-retirement" && original?.pid === pid && pid > 1);
        const { hostId, generation } = original;
        process.kill(pid, "SIGKILL");
        crashed = { pid, hostId, generation };
        process.send!({ crashed });
      },
      async relaunch() {
        signal.throwIfAborted();
        original = undefined;
        host = await launch();
        original = await readFixtureHost(env);
        assert(
          original &&
            host.sourceId &&
            host.hostId === original.hostId &&
            host.generation === original.generation,
        );
        assert.equal(host.origin, "http://127.0.0.1:" + host.port);
        return host;
      },
      workspace: scene.project,
      wire,
      provider,
      result,
      record,
      signal,
    });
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
} catch (error) {
  if (error instanceof OracleFailure)
    result.failure = { kind: "business", action: result.step!, assertionId: error.message };
  if (signal.aborted) {
    result.stage = "interrupted";
    delete result.failure;
  }
} finally {
  await stack.close();
  if (process.connected) {
    process.send!(result);
    process.disconnect();
  }
}
