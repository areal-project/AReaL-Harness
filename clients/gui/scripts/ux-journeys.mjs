// 高频操作基线：在真实 Host、Core 和 Chromium 共享工作台（无 Electron）上走三条旅程，
// 每步截图并跑 ux-checks 的确定性体验检查。
// 旅程 1 没配模型去配置；旅程 3 打开项目、发消息、审批时继续排队；旅程 4 右上角摘要。
// 只有外部模型是本地假模型，状态全在临时目录里，不碰本机真实数据。
// 先构建 Core（make build）和界面（pnpm --dir clients/gui build），再运行：
//   node clients/gui/scripts/ux-journeys.mjs [--out <截图目录>]
import { launchTestChromium } from "./support/test-browser-launch.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  coreBin,
  createScene,
  sendReady,
  startModel,
  submitProjectPath,
} from "./support/journey-fixture.mjs";
import {
  cleanupSyntheticHostKeychain,
  makeFixtureDirectoriesWritable,
  readFixtureHost,
  settleFixtureHostAfterQuit,
} from "./application-cleanup.mjs";
import { expectFeedback, inspectPage, recordToasts } from "./ux-checks.mjs";

const outIndex = process.argv.indexOf("--out");
const shots = resolve(outIndex > 0 ? process.argv[outIndex + 1] : join(tmpdir(), "areal-ux-shots"));
await mkdir(shots, { recursive: true });
const results = [];
let current; // 失败时给最后打开的页面留截图和正文，方便判断卡在哪
const record = (result) => {
  results.push(result);
  if (result.problems.length) console.log(`✗ ${result.step}: ${result.problems.join("；")}`);
  else console.log(`✓ ${result.step}`);
};
const model = await startModel();
const scene = await createScene("areal-ux-");
const chromiumPath = process.env.AREAL_CHROMIUM || process.env.AREAL_GUI_TEST_BROWSER;

async function launch(name, withModel) {
  const startedAt = performance.now();
  const workbenchHost = await scene.launchWebWorkbench(name, withModel ? model.port : undefined);
  const originalHost = await readFixtureHost(workbenchHost.env);
  const browser = await launchTestChromium({
    ...(chromiumPath ? { executablePath: chromiumPath } : { channel: "chrome" }),
    args: process.getuid?.() === 0 ? ["--no-sandbox"] : [],
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
  });
  await context.addInitScript(recordToasts);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  current = { page, name };
  const close = async () => {
    await browser.close().catch(() => {});
    await workbenchHost.close();
    await settleFixtureHostAfterQuit(coreBin, workbenchHost.env, shots, { host: originalHost });
    await cleanupSyntheticHostKeychain(workbenchHost.env.AREAL_HARNESS_SERVICE_HOME, scene.scratch);
  };
  try {
    await page.goto(`${workbenchHost.origin}/`);
    const pending = page.getByText(/areal host web approve [0-9a-f-]{36}/);
    await pending.waitFor({ timeout: 60_000 });
    const device = (await pending.innerText()).match(/approve ([0-9a-f-]{36})/)[1];
    execFileSync(
      coreBin,
      ["host", "web", "approve", device, "--scope", "observe,submit,approve,manage"],
      { env: workbenchHost.env, stdio: "ignore" },
    );
    await page.getByText("检查批准状态").click();
    await page.getByTestId("chat-input").first().waitFor({ timeout: 60_000 });
    console.log(
      `… ${name} 无 Electron 网页工作台已就绪（${Math.round(performance.now() - startedAt)}ms）`,
    );
    return {
      page,
      workbenchHost,
      close,
      shot: (step) => page.screenshot({ path: join(shots, `${name}-${step}.png`) }),
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

async function openProjectInWeb(page, projectDir) {
  const categories = page.locator('button[aria-label="项目分类"]');
  if ((await categories.getAttribute("aria-expanded")) === "false") await categories.click();
  await page.locator('button[aria-label="打开项目"]').click();
  const choice = page.getByRole("menuitem").first();
  if (await choice.isVisible().catch(() => false)) await choice.click();
  await submitProjectPath(page, projectDir);
  const create = page.locator('button[aria-label="在项目 demo 中新建对话"]');
  await create.waitFor({ timeout: 60_000 });
  await page.waitForFunction(
    () => {
      const button = document.querySelector('button[aria-label="在项目 demo 中新建对话"]');
      return button instanceof HTMLButtonElement && !button.disabled;
    },
    { timeout: 60_000 },
  );
  await create.click({ force: true });
}

try {
  // 旅程 1：没有模型时，输入框旁明确提示暂无可用模型，用户可经设置进入模型设置。
  {
    const { page, shot, close } = await launch("j1", false);
    try {
      await page.getByText("暂无可用模型", { exact: true }).waitFor();
      record(await inspectPage(page, "旅程1 没模型的首页"));
      const settingsButton = page.getByRole("button", { name: "设置", exact: true });
      record(
        await expectFeedback(page, "旅程1 打开设置", () => settingsButton.click(), {
          until: page.getByRole("heading", { name: "模型设置", exact: true }),
        }),
      );
      assert.equal(
        await page.locator('.settings-navigation-item[aria-current="page"]').innerText(),
        "模型设置",
        "设置导航打开的是模型设置页",
      );
      await shot("settings");
      record(await inspectPage(page, "旅程1 模型设置页"));
    } finally {
      await close();
    }
  }
  // 旅程 3、4：打开项目、发消息、审批时继续输入，再看右上角摘要。
  {
    const { page, shot, close } = await launch("j3", true);
    try {
      await openProjectInWeb(page, scene.project);
      const input = page.getByTestId("chat-input").first();
      await page.getByRole("button", { name: /^选择模型/ }).click();
      await page.getByRole("radio", { name: "fixture", exact: true }).click();
      await input.fill("给 src/math.ts 加一个 clamp 函数");
      await sendReady(page);
      record(
        await expectFeedback(page, "旅程3 回车发送", () => input.press("Enter"), {
          until: page.locator(".messages").getByText("给 src/math.ts 加一个 clamp 函数"),
        }),
      );
      const approval = page.locator('.decision-card[data-interaction="approval"]');
      await approval.waitFor({ timeout: 60_000 });
      await shot("approval");
      assert.equal(await input.isVisible(), true, "审批时输入框仍在");
      record(await inspectPage(page, "旅程3 等审批"));
      await input.fill("顺便把 README 也更新");
      record(
        await expectFeedback(page, "旅程3 审批中排队", () => input.press("Enter"), {
          until: page.locator(".composer-queue"),
        }),
      );
      await page.locator(".composer-queue").waitFor();
      await shot("queued");
      record(await inspectPage(page, "旅程3 审批卡与排队消息"));
      await approval.getByRole("button", { name: /允许/ }).first().click();
      await page.getByText("已添加 clamp").first().waitFor({ timeout: 60_000 });
      record(await inspectPage(page, "旅程3 本轮完成"));

      const summary = page.locator('button[aria-label="任务资源"]');
      record(await expectFeedback(page, "旅程4 打开右上角摘要", () => summary.click()));
      const popup = page.locator(".task-resources-popup");
      await popup.waitFor();
      await shot("summary");
      record(await inspectPage(page, "旅程4 摘要卡"));
      await page.mouse.click(500, 450);
      await popup.waitFor({ state: "hidden" });
    } finally {
      await close();
    }
  }
} catch (error) {
  if (current) {
    await current.page
      .screenshot({ path: join(shots, `${current.name}-failure.png`) })
      .catch(() => {});
    const text = await current.page
      .locator("body")
      .innerText()
      .catch(() => "");
    console.log(`失败时页面正文（${current.name}）：\n${text.slice(0, 2000)}`);
  }
  throw error;
} finally {
  await makeFixtureDirectoriesWritable(scene.scratch).catch(() => {});
  await rm(scene.scratch, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  model.close();
}
const failed = results.filter((result) => result.problems.length);
console.log(`${results.length - failed.length}/${results.length} 步通过；截图在 ${shots}`);
process.exit(failed.length ? 1 : 0);
