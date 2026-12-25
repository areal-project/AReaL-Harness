import { withFrameTimeout } from "../../frame-wait.mjs";
import { composerViewport, shellSidePaneCase, shellViewports } from "./shell-side-pane.mts";
import { launchTestChromium } from "../../test-browser-launch.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import type { Browser, Page } from "../../../../app/node_modules/playwright-core/index.js";
import { gui } from "../../journey-fixture.mjs";
import {
  createRendererSmokeServer,
  WORKBENCH_BROWSER_OPTIMIZE_DEPS,
} from "../../vite-smoke-server.mjs";
import { cleanupStack, contextCloser } from "../cleanup.mts";
import { environment } from "../live.mts";
import { hash, oracle, OracleFailure, type Failure } from "../plan.mts";
import { checkRelease } from "../release.mts";
import { diagnostic, identity } from "../report.mts";
import { mutationOutcome, summarize, type Series } from "../scorecard.mts";

const mutations = {
  "long-history": "readingAnchor",
  "split-panel": "panelOwner",
  "failed-page": "failureNotice",
  "shell-side-pane": "layoutPhysics",
};
export const projectionCases = Object.keys(mutations);

export function projectionPlan(name: string | undefined, seed: number, mutation: boolean) {
  assert(
    name === "long-history" ||
      name === "split-panel" ||
      name === "failed-page" ||
      name === "shell-side-pane",
  );
  assert(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff);
  const count = 1024 + (seed % 3073);
  const history =
    name === "long-history"
      ? {
          count,
          anchor: Math.floor(count / 4) + (seed % Math.floor(count / 2)),
          size: 8 + (seed % 57),
        }
      : undefined;
  return { version: 1, mode: "projection", case: name, seed, history, mutation } as const;
}
type Recipe = ReturnType<typeof projectionPlan>;
type Observe = (step: string, data: object) => void;

async function historyCase(page: Page, plan: Recipe, mutation: boolean, observe: Observe) {
  const { anchor, count } = plan.history!;
  const root = page.locator("#root");
  await page.locator(`[data-tail="H-${count - 1}"]`).waitFor();
  await page.locator(`section[data-turn-id="H-${count - 1}"]`).waitFor();
  oracle((await root.getAttribute("data-resident")) === String(count), "historyDepth");
  await page.getByRole("button", { name: "Locate" }).click();
  await page.locator("[data-located]").waitFor();
  oracle((await root.getAttribute("data-located")) === "located", "locate");
  const sampling = page.evaluate(async (anchor) => {
    const reader = document.querySelector<HTMLElement>(".messages")!;
    const sample = () => {
      const rows = reader.querySelectorAll("section[data-turn-id]");
      const row = reader.querySelector(`section[data-turn-id="H-${anchor}"]`);
      const rect = row?.getBoundingClientRect();
      const box = reader.getBoundingClientRect();
      return {
        mounted: rows.length,
        scroll: reader.scrollTop,
        top: rect ? rect.top - box.top : null,
        visible:
          !!rect &&
          rect.bottom > box.top &&
          rect.top < box.bottom &&
          !!row?.textContent?.startsWith("Message H-" + anchor + " "),
      };
    };
    const frames = [sample()];
    document.querySelector<HTMLButtonElement>("#append")!.click();
    for (let i = 0; i < 8; i++) {
      await new Promise(requestAnimationFrame);
      frames.push(sample());
    }
    return frames;
  }, anchor);
  const frames = await withFrameTimeout(sampling);
  const resident = Number(await root.getAttribute("data-resident"));
  observe("append", { count, anchor, resident, frames });
  const first = frames[0];
  oracle(first.visible && first.scroll > 0 && first.top !== null, "initialAnchor");
  oracle((await root.getAttribute("data-tail")) === "H-" + count, "append");
  if (mutation) assert(resident === count && frames.at(-1)?.top === null);
  oracle(
    frames.every(
      (frame) =>
        frame.visible &&
        frame.top !== null &&
        Math.abs(frame.top - first.top!) <= 2 &&
        Math.abs(frame.scroll - first.scroll) <= 2,
    ),
    "readingAnchor",
  );
  oracle(resident === count + 1, "historyDepth");
  oracle(
    frames.every((frame) => frame.mounted > 0 && frame.mounted < 100),
    "boundedWindow",
  );
}

async function splitCase(page: Page, mutation: boolean, observe: Observe) {
  await page.locator('[data-shows="A"]').waitFor();
  const sampling = page.evaluate(async () => {
    const sample = () => {
      const root = document.getElementById("root")!;
      const reader = root.querySelector<HTMLElement>(".messages");
      const panel = root.querySelector<HTMLElement>(".browser-surface");
      const address = panel?.querySelector<HTMLInputElement>("input")?.value;
      const left = reader?.getBoundingClientRect();
      const right = panel?.getBoundingClientRect();
      return {
        selected: root.dataset.owner === JSON.stringify(["project-B", "thread-B", false]),
        message: !!reader?.innerText.includes("Message B-0"),
        stale: !!root.innerText.includes("Message A-0") || address === "https://a.invalid/",
        panelB: address === "https://b.invalid/",
        width: left?.width,
        panelWidth: right?.width,
        fits:
          !!left &&
          !!right &&
          left.height > 0 &&
          right.height > 0 &&
          left.right <= right.left &&
          right.right <= innerWidth &&
          right.bottom <= innerHeight &&
          reader!.scrollWidth <= reader!.clientWidth &&
          panel!.scrollWidth <= panel!.clientWidth,
      };
    };
    document.querySelector<HTMLButtonElement>("#switch")!.click();
    const frames = [];
    for (let i = 0; i < 16; i++) {
      await new Promise(requestAnimationFrame);
      const frame = sample();
      frames.push(frame);
      if (frame.panelB && frame.selected && frame.message) break;
    }
    const releasedAt = frames.length;
    document.querySelector<HTMLButtonElement>("#release")!.click();
    for (let i = 0; i < 8; i++) {
      await new Promise(requestAnimationFrame);
      frames.push(sample());
    }
    return { frames, releasedAt };
  });
  const { frames, releasedAt } = await withFrameTimeout(sampling);
  await page.locator('[data-shows="AB"][data-late="A"]').waitFor();
  const overwritten = (await page.locator("#root").getAttribute("data-overwrite")) === "A";
  observe("release", { frames, releasedAt, overwritten });
  if (mutation) assert(overwritten && frames.slice(releasedAt).some((frame) => frame.stale));
  const committed = frames.slice(frames.findIndex((frame) => frame.selected));
  oracle(frames[releasedAt - 1].panelB && frames[releasedAt - 1].selected, "initialPanel");
  oracle(
    committed.every((frame) => frame.selected && frame.message),
    "selection",
  );
  oracle(
    committed.every((frame) => !frame.stale) &&
      frames.slice(releasedAt).every((frame) => frame.panelB),
    "panelOwner",
  );
  oracle(
    frames.every((frame) => frame.fits && frame.width === 420 && frame.panelWidth === 420),
    "geometry",
  );
}

export async function advance(page: { clock: { runFor(ms: number): Promise<void> } }, ms: number) {
  assert(Number.isInteger(ms) && ms > 0 && ms <= 6000);
  await page.clock.runFor(ms);
}

async function failedPage(page: Page, mutation: boolean, observe: Observe) {
  const retry = page.getByRole("button", { name: "重试打开" });
  await page.locator('[data-opens="1"][data-reads="1"]').waitFor();
  await page.getByText("正在启动浏览器页面…").waitFor();
  await advance(page, 5999);
  oracle(!(await retry.isVisible()), "earlyHint");
  await advance(page, 1);
  await retry.waitFor();
  observe("advance", { domain: "renderer", beforeMs: 5999, hintMs: 6000 });
  await page
    .getByText("Release", { exact: true })
    .evaluate((button: HTMLButtonElement) => button.click());
  await page.locator('[data-failure="PROVIDER_LOST"]').waitFor();
  const open = page.getByRole("button", { name: "打开浏览器" });
  await open.waitFor();
  const notice = page.getByText("页面操作未确认，请检查页面状态。", { exact: true });
  const swallowed = await page.locator("#root").getAttribute("data-swallowed");
  assert.equal(swallowed, mutation ? "PROVIDER_LOST" : null);
  const visible = await notice.isVisible();
  observe("failure", { code: "PROVIDER_LOST", swallowed, visible });
  oracle(visible, "failureNotice");
  oracle((await open.isEnabled()) && !(await retry.isVisible()), "retryAvailable");
  await open.click();
  await page.getByText("准备就绪，开始浏览").waitFor();
  await page.locator('[data-opens="2"][data-reads="2"][data-shows="retry"]').waitFor();
  oracle(
    !(await notice.isVisible()) &&
      !(await open.isVisible()) &&
      (await page.locator(".browser-location input").isEnabled()),
    "recovered",
  );
  // 首次打开和重试各由 ready 在写入前核对一次页面清单。
  observe("retry", { opens: 2, reads: 2, page: "retry" });
}

async function runRecipe(
  page: Page,
  url: string,
  plan: Recipe,
  out: string,
  mutation: boolean,
  observe: Observe,
) {
  page.setDefaultTimeout(15000);
  if (plan.case === "failed-page") {
    await page.clock.install({ time: new Date("2025-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2025-01-01T00:01:00Z"));
  }
  const target = new URL("/test-fixtures/cockpit.html", url);
  target.searchParams.set("case", plan.case);
  if (mutation) target.searchParams.set("mutation", "1");
  for (const [key, value] of Object.entries(plan.history ?? {}))
    target.searchParams.set(key, String(value));
  await page.goto(target.href);
  if (plan.case === "shell-side-pane") {
    await page.locator('#root[data-shell-ready="true"]').waitFor({ state: "attached" });
    return shellSidePaneCase(page, mutation, out, observe);
  }
  await page.locator("#root main").waitFor();
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  switch (plan.case) {
    case "long-history":
      return historyCase(page, plan, mutation, observe);
    case "split-panel":
      return splitCase(page, mutation, observe);
    case "failed-page":
      return failedPage(page, mutation, observe);
  }
}

export async function project(plan: Recipe, signal: AbortSignal, series: Series) {
  const started = performance.now();
  const runId = randomUUID();
  const path = resolve(
    series.reportPath ?? join(gui, "../../target/cockpit", runId, "report.json"),
  );
  const out = dirname(path);
  await mkdir(out, { recursive: true, mode: 0o700 });
  const write = (name: string, value: unknown) =>
    writeFile(join(out, name), JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  const fixture = await readFile(join(gui, "renderer/test-fixtures/cockpit.tsx"), "utf8");
  await write("plan.json", { ...plan, fixtureHash: hash(fixture) });
  const stack = cleanupStack();
  const terminalFacts = plan.mutation ? ["control", "mutation"] : ["control"];
  const facts = terminalFacts.map((id) => ({
    id,
    status: "pending",
    evidence: ["observations.json"],
  }));
  const observations: object[] = [];
  const reached: string[] = [];
  const viewport =
    plan.case === "shell-side-pane" ? shellViewports[0] : { width: 900, height: 800 };
  let firstFailure: Failure | null = null;
  let release;
  let stage = "preflight";
  try {
    signal.throwIfAborted();
    release = await checkRelease();
    signal.throwIfAborted();
    // 独立服务模式下 Vite 收到 SIGTERM 会直接退出。由 CLI 持有监听端口，先清理再落盘。
    const server = createServer();
    const serverOptions = {
      entry: "test-fixtures/cockpit.tsx",
      // 首次挂载真实工作台时避免依赖重优化在同一页面加载第二份 React。
      include: [
        ...WORKBENCH_BROWSER_OPTIMIZE_DEPS,
        "@dnd-kit/core",
        "@dnd-kit/sortable",
        "@dnd-kit/utilities",
        "kubai-icons-react/line",
      ],
      // 关闭热更新后客户端仍会连接开发服务器，复用本轮回环端口以免并发投影争用默认端口。
      server: { middlewareMode: true, watch: null, hmr: false, ws: { server } },
    };
    const vite = await createRendererSmokeServer(serverOptions);
    stack.defer("vite", async () => {
      try {
        // 冷启动中断时，等预构建写完再删缓存，避免后台写入重新创建目录。
        const deps = vite.environments.client.depsOptimizer?.metadata.discovered ?? {};
        await Promise.all(Object.values(deps).map((dep) => dep.processing));
      } finally {
        await vite.close();
      }
    });
    signal.throwIfAborted();
    server.on("request", vite.middlewares);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    stack.defer("http", () => server[Symbol.asyncDispose]());
    signal.throwIfAborted();
    const address = server.address();
    assert(address && typeof address !== "string");
    const url = "http://127.0.0.1:" + address.port;
    const scratch = await mkdtemp("/tmp/ck-projection-");
    stack.defer("scratch", () => rm(scratch, { recursive: true, force: true }));
    const env = environment(scratch);
    await mkdir(env.HOME, { recursive: true });
    await mkdir(env.TMPDIR);
    await mkdir(env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    const browser: Browser = await launchTestChromium({
      env,
      executablePath: env.AREAL_CHROMIUM,
      headless: true,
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
    for (const fact of facts) {
      signal.throwIfAborted();
      stage = fact.id;
      const context = await browser.newContext({ viewport, locale: "zh-CN" });
      const close = contextCloser(context);
      stack.defer(stage, close);
      reached.push(stage);
      fact.status = "failed";
      const abort = () => void close().catch(() => {});
      signal.addEventListener("abort", abort, { once: true });
      const watchdog = setTimeout(abort, plan.case === "shell-side-pane" ? 60000 : 30000);
      const mutation = stage === "mutation";
      let crash = false;
      const observe: Observe = (step, data) => {
        assert(observations.length < (plan.case === "shell-side-pane" ? 96 : 12));
        observations.push({
          sequence: observations.length + 1,
          source: "renderer",
          stage,
          step,
          ...data,
        });
      };
      try {
        signal.throwIfAborted();
        await context.route("**/*", (route) =>
          new URL(route.request().url()).origin === url ? route.continue() : route.abort(),
        );
        const page: Page = await context.newPage();
        page.on("pageerror", () => {
          crash = true;
        });
        page.on("crash", () => {
          crash = true;
        });
        try {
          await runRecipe(page, url, plan, out, mutation, observe);
          oracle(!mutation, "mutationEscaped");
        } catch (error) {
          if (
            !(error instanceof OracleFailure) ||
            !mutation ||
            error.message !== mutations[plan.case]
          )
            throw error;
          observe("caught", { assertionId: error.message });
        }
        assert(!crash);
        signal.throwIfAborted();
        fact.status = "passed";
      } finally {
        clearTimeout(watchdog);
        signal.removeEventListener("abort", abort);
        await close();
      }
    }
  } catch (error) {
    firstFailure =
      error instanceof OracleFailure && !signal.aborted
        ? { kind: "business", action: stage, assertionId: error.message }
        : {
            kind: "infrastructure",
            action: stage,
            assertionId: diagnostic(error, signal, release ? "fixture" : "release"),
          };
  } finally {
    await stack.close();
  }
  const cleanup = stack.evidence;
  const clean = stack.complete;
  cleanup.status = clean ? "passed" : "failed";
  if (!firstFailure && !clean)
    firstFailure = { kind: "infrastructure", action: stage, assertionId: "cleanup" };
  const status = !firstFailure ? "passed" : firstFailure.kind === "business" ? "failed" : "blocked";
  series.samples.push({
    durationMs: Math.round(performance.now() - started),
    mutation: mutationOutcome(facts),
    failure: firstFailure,
    cleanupFailures: clean ? 0 : Math.max(1, cleanup.failures.length),
    releaseExclusionClean: Boolean(release),
  });
  const scorecard = summarize(series.samples);
  await write("observations.json", observations);
  await write("cleanup.json", cleanup);
  const report = {
    schemaVersion: 1,
    runId,
    mode: "projection",
    boundary: "renderer-only",
    journeyId: plan.case === "shell-side-pane" ? "layout-physics" : plan.case,
    ...(plan.case === "shell-side-pane"
      ? { viewports: [...shellViewports, composerViewport] }
      : { viewport }),
    locale: "zh-CN",
    identity: identity(),
    terminalFacts,
    facts,
    firstFailure,
    reached,
    unreached: terminalFacts.slice(reached.length),
    cleanup: { status: cleanup.status, evidence: ["cleanup.json"] },
    status,
    release,
    scorecard,
  };
  await writeFile(path, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  console.log(JSON.stringify(report));
  return status === "passed" ? 0 : status === "blocked" ? 2 : 1;
}
