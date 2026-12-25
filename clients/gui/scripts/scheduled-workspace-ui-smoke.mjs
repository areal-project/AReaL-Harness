import { launchTestChromium } from "./support/test-browser-launch.mjs";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeTempDir } from "./support/temp.mjs";
import { createRendererSmokeServer } from "./support/vite-smoke-server.mjs";
const evidence = await makeTempDir("areal-scheduled-ui-");
const vite = await createRendererSmokeServer({
  entry: "test-fixtures/scheduled-workspace.tsx",
  server: { hmr: false, watch: null },
  plugins: [
    {
      name: "scheduled-fixture",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url.startsWith("/__scheduled.html")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await server.transformIndexHtml(
              "/__scheduled.html",
              '<html><body style="margin:0"><div id="root"></div><script type="module" src="/test-fixtures/scheduled-workspace.tsx"></script></body></html>',
            ),
          );
        });
      },
    },
  ],
});
let browser,
  page,
  passed = false;
const errors = [],
  recoveryResults = [];
try {
  await vite.listen();
  browser = await launchTestChromium({
    executablePath:
      process.env.AREAL_CHROMIUM_BIN ||
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
  });
  page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  page.on("pageerror", (e) => errors.push(e.message));
  const url = `http://127.0.0.1:${vite.httpServer.address().port}/__scheduled.html`;
  await page.goto(url + "?legacy");
  await page.getByText("当前版本无法读取任务目录。", { exact: false }).waitFor();
  assert.equal(
    (await page.evaluate(() => window.calls)).filter((call) => call.name === "tasks").length,
    0,
  );
  assert.equal(await page.getByText("尚无定时任务", { exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "打开项目以更新", exact: true }).count(), 0);
  await page.screenshot({ path: join(evidence, "00-legacy-catalog.png") });
  await page.evaluate(() => window.publishContract(true));
  await page.getByRole("button", { name: "打开定时任务 每日进展", exact: true }).waitFor();
  await page.evaluate(() => window.publishContract(false));
  await page.getByText("当前版本无法读取任务目录。", { exact: false }).waitFor();
  const readsBeforeFocus = (await page.evaluate(() => window.calls)).filter(
    (call) => call.name === "tasks",
  ).length;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  assert.equal(
    (await page.evaluate(() => window.calls)).filter((call) => call.name === "tasks").length,
    readsBeforeFocus,
  );
  assert.equal(
    await page.getByRole("button", { name: "打开定时任务 每日进展", exact: true }).count(),
    1,
    "loaded tasks survive an incompatible backend",
  );
  await page.goto(url);
  await page.getByRole("button", { name: "打开定时任务 每日进展", exact: true }).waitFor();
  assert.equal(await page.getByRole("combobox", { name: "运行位置筛选" }).count(), 0);
  assert.equal(await page.getByLabel("筛选任务", { exact: true }).count(), 0);
  assert.equal(await page.getByText("项目加载状态", { exact: true }).count(), 0);
  await page
    .getByRole("group", { name: "已开启", exact: true })
    .getByRole("button", { name: "打开定时任务 每日进展" })
    .waitFor();
  await page
    .getByRole("group", { name: "已暂停", exact: true })
    .getByRole("button", { name: "打开定时任务 每周回顾" })
    .waitFor();
  assert.equal(
    await page.locator(".scheduled-workspace").evaluate((el) => getComputedStyle(el).display),
    "flex",
  );
  assert.ok(
    !(await page.locator("body").innerText()).includes("00000000-0000-4000-a000-000000000001"),
  );
  assert.equal(await page.getByRole("button", { name: /整理每日计划/ }).count(), 0);
  await page.screenshot({ path: join(evidence, "01-groups.png") });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((animation) => animation.finished)),
  );
  await page.screenshot({ path: join(evidence, "01-groups-dark.png") });
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
  await page.getByRole("button", { name: "搜索定时任务", exact: true }).click();
  await page.getByRole("textbox", { name: "搜索定时任务", exact: true }).fill("每周");
  assert.equal(await page.getByRole("button", { name: "打开定时任务 每日进展" }).count(), 0);
  await page.getByRole("button", { name: "打开定时任务 每周回顾" }).click();
  await page.getByRole("heading", { name: "每周回顾", exact: true }).waitFor();
  await page.getByTestId("task-center-list").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "返回任务列表", exact: true }).click();
  assert.equal(await page.getByRole("textbox", { name: "搜索定时任务" }).inputValue(), "每周");
  await page.getByRole("button", { name: "搜索定时任务" }).click();
  await page.getByRole("button", { name: "打开定时任务 每日进展" }).click();
  await page.setViewportSize({ width: 480, height: 800 });
  await page.getByTestId("task-center-list").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "返回任务列表", exact: true }).click();
  await page.getByTestId("task-center-list").waitFor();
  await page.evaluate(() => window.openTarget("paused"));
  await page.getByRole("heading", { name: "每周回顾", exact: true }).waitFor();
  await page.evaluate(() => window.openCatalog());
  await page.getByRole("button", { name: "打开定时任务 每日进展" }).click();
  await page.getByTestId("task-center-list").waitFor({ state: "hidden" });
  await page.evaluate(() => window.openCatalog());
  await page.getByTestId("task-center-list").waitFor();
  await page.goto(url + "?empty&readonly");
  await page.getByText("尚无定时任务", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: /新建定时任务|整理每日计划/ }).count(), 0);
  await page.goto(url + "?published&failDetail");
  await page.getByRole("button", { name: "打开定时任务 每日进展", exact: true }).click();
  const retry = page.getByRole("alert").getByRole("button", { name: "重新读取", exact: true });
  await retry.waitFor();
  await page.screenshot({ path: join(evidence, "detail-retry.png") });
  await retry.click();
  await page.locator(".scheduled-task-pinned-summary").waitFor();
  assert.equal(await retry.count(), 0);
  assert.deepEqual(
    await page.evaluate(() =>
      window.calls
        .filter((call) => call.params.operation === "task")
        .map((call) => call.params.taskId),
    ),
    ["active", "active"],
  );
  await page.getByRole("button", { name: "更多操作", exact: true }).click();
  for (const name of ["暂停", "立即运行", "编辑…", "删除…"]) {
    const item = page.getByRole("menuitem", { name, exact: true });
    await item.waitFor();
    assert.ok(await item.isEnabled());
  }
  await page.screenshot({ path: join(evidence, "detail-menu.png") });
  assert.equal(
    await page.evaluate(() => window.calls.some((call) => call.name === "connect")),
    false,
  );
  await page.goto(url + "?published");
  await page.getByRole("button", { name: "打开定时任务 每日进展", exact: true }).click();
  await page.locator(".scheduled-task-pinned-summary").waitFor();
  await page.waitForFunction(() =>
    ["task", "taskChannel", "taskRuns"].every((op) =>
      window.calls.some((call) => call.params.operation === op),
    ),
  );
  assert.equal(await page.getByText(/部分项目未连接|重新加载任务|打开项目以更新/).count(), 0);
  assert.equal(
    await page.evaluate(() =>
      window.calls.some((call) => call.name === "connect" || call.params.operation === "taskWatch"),
    ),
    false,
  );
  await page.evaluate(() => {
    window.coldDetail = document.querySelector(".scheduled-task-pinned-summary");
    window.wakeOwner();
  });
  await page.waitForFunction(() =>
    window.calls.some((call) => call.params.operation === "taskWatch"),
  );
  assert.ok(
    await page.evaluate(
      () => window.coldDetail === document.querySelector(".scheduled-task-pinned-summary"),
    ),
  );
  await page.goto(url + "?empty&published");
  await page.getByRole("button", { name: /整理每日计划/ }).waitFor();
  assert.equal(await page.getByText("尚无定时任务", { exact: true }).count(), 0);
  await page.goto(url + "?empty");
  await page.getByText("尚无定时任务", { exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, "02-narrow-empty.png") });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  // 定时页新建打开弹框，不跳到对话页；创建直接提交到无项目工作区，接在任务自己的对话里运行。
  await page.goto(url + "?empty");
  await page.getByRole("button", { name: "整理每日计划", exact: false }).click();
  await page.getByRole("button", { name: "使用此模板", exact: true }).click();
  const objective = page.getByRole("textbox", { name: "指令", exact: true });
  assert.equal(await objective.inputValue(), "回顾我提供的计划，整理当天待办和需要关注的事项。");
  assert.equal(
    await page.getByText("跟随当前默认", { exact: true }).count(),
    0,
    "advanced starts collapsed",
  );
  await page.screenshot({ path: join(evidence, "02-new-dialog.png") });
  await page.getByRole("button", { name: "创建", exact: true }).click();
  await page.waitForFunction(() =>
    window.calls.some((call) => call.name === "manage" && call.params.operation === "taskCreate"),
  );
  const created = (await page.evaluate(() => window.calls)).find(
    (call) => call.name === "manage" && call.params.operation === "taskCreate",
  ).params;
  assert.equal(created.mode, "scheduled");
  assert.deepEqual(created.model, { providerId: "fixture", modelId: "fixture-model" });
  assert.equal(created.delivery, "thread");
  assert.match(created.cwd, /^\/scratch\/\d{4}-\d{2}-\d{2}-/);
  assert.equal(
    (await page.evaluate(() => window.calls)).filter((call) =>
      ["create", "reconcile"].includes(call.name),
    ).length,
    0,
  );
  assert.equal(
    await page.evaluate(() => localStorage.getItem("areal-gui:ordinary-schedule-creation")),
    null,
  );
  await page.goto(url + "?fail");
  await page.getByRole("button", { name: "打开项目以更新", exact: true }).waitFor();
  assert.equal(await page.getByText("尚无定时任务", { exact: true }).count(), 0);
  await page.evaluate(() => (window.fail = false));
  await page.getByRole("button", { name: "打开项目以更新", exact: true }).click();
  await page.getByRole("button", { name: "打开定时任务 每日进展" }).waitFor();
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto(url + "?empty");
  await page.getByRole("button", { name: "整理每日计划", exact: false }).click();
  await page.getByRole("button", { name: "使用此模板", exact: true }).click();
  await page.getByRole("textbox", { name: "指令", exact: true }).waitFor();
  assert.equal(
    (await page.evaluate(() => window.calls)).filter((call) => call.name === "create").length,
    0,
    "opening the dialog does not allocate a Thread",
  );
  await page.keyboard.press("Escape");
  for (const mode of ["unresolved", "completed", "observed-completed"]) {
    const result = { mode, passed: false };
    try {
      await page.evaluate(() => {
        localStorage.clear();
        sessionStorage.clear();
        // Preserve a pre-draft-flow request to exercise legacy recovery, not new creation.
        localStorage.setItem(
          "areal-gui:ordinary-schedule-creation",
          JSON.stringify({
            prepareId: crypto.randomUUID(),
            requestId: crypto.randomUUID(),
            text: "帮我创建一个定时任务：回顾我提供的计划，整理当天待办和需要关注的事项。",
          }),
        );
      });
      await page.goto(url + "?empty&recovery=" + mode);
      await page.getByRole("button", { name: "整理每日计划", exact: false }).click();
      await page.getByRole("button", { name: "使用此模板", exact: true }).click();
      await page.getByRole("button", { name: "检查操作状态", exact: true }).first().waitFor();
      const original = await page.evaluate(() =>
        JSON.parse(localStorage.getItem("areal-gui:ordinary-schedule-creation")),
      );
      assert.equal(original.pending, true);
      assert.equal(original.projectId, "00000000-0000-4000-a000-000000000001");
      assert.equal(
        original.text,
        "帮我创建一个定时任务：回顾我提供的计划，整理当天待办和需要关注的事项。",
      );
      if (mode === "observed-completed") {
        await page.evaluate(() => window.publishOutcome());
        await page.waitForFunction(
          () =>
            JSON.parse(localStorage.getItem("areal-gui:ordinary-schedule-creation"))?.threadId ===
            "00000000-0000-4000-a000-000000000002",
        );
        assert.deepEqual(
          await page.evaluate(() => window.opened),
          [],
          "observing a receipt does not navigate before explicit confirmation",
        );
        await page.getByRole("button", { name: "检查操作状态", exact: true }).first().click();
      } else {
        await page.getByRole("button", { name: "检查操作状态", exact: true }).first().click();
        await page.waitForFunction(() => window.calls.some((call) => call.name === "reconcile"));
      }
      if (mode === "unresolved") {
        await page.getByRole("button", { name: "检查操作状态", exact: true }).first().waitFor();
        await page.getByRole("button", { name: "关闭", exact: true }).click();
        await page.getByRole("button", { name: "新建定时任务", exact: true }).click();
        await page.waitForFunction(
          () => window.calls.filter((call) => call.name === "reconcile").length === 2,
        );
        assert.deepEqual(await page.evaluate(() => window.opened), []);
        assert.deepEqual(
          await page.evaluate(() =>
            JSON.parse(localStorage.getItem("areal-gui:ordinary-schedule-creation")),
          ),
          original,
        );
      } else {
        await page.waitForFunction(() => window.opened.length > 0, null, { timeout: 3000 });
        assert.deepEqual(await page.evaluate(() => window.opened), [
          { projectId: original.projectId, threadId: "00000000-0000-4000-a000-000000000002" },
        ]);
        assert.equal(
          await page.evaluate(() => localStorage.getItem("areal-gui:ordinary-schedule-creation")),
          null,
        );
        assert.equal(
          await page.evaluate(
            (projectId) =>
              localStorage.getItem(
                "areal-gui:draft:" + projectId + ":00000000-0000-4000-a000-000000000002",
              ),
            original.projectId,
          ),
          original.text,
        );
        assert.equal(
          await page.getByRole("button", { name: "检查操作状态", exact: true }).count(),
          0,
        );
      }
      const calls = await page.evaluate(() => window.calls);
      assert.equal(calls.filter((call) => call.name === "create").length, 1);
      assert.deepEqual(
        calls.filter((call) => call.name === "projectless").map((call) => call.params),
        [{ operation: "prepare", requestId: original.prepareId }],
      );
      assert.equal(
        calls.find((call) => call.name === "create").params.requestId,
        original.requestId,
      );
      const reads = calls.filter(
        (call) => call.name === "workspace" && call.params.operation === "worktreeRead",
      );
      assert.equal(reads.length, mode === "unresolved" ? 2 : mode === "completed" ? 1 : 0);
      assert.ok(
        reads.every(
          (call) =>
            call.params.requestId === original.requestId &&
            call.params.projectId === original.projectId,
        ),
      );
      result.passed = true;
    } catch (error) {
      result.error = error.stack ?? String(error);
    }
    result.calls = await page.evaluate(() => window.calls);
    result.opened = await page.evaluate(() => window.opened);
    result.storage = await page.evaluate(() => ({ ...localStorage }));
    result.body = await page.locator("body").innerText();
    await page.screenshot({ path: join(evidence, "recovery-" + mode + ".png") });
    recoveryResults.push(result);
  }
  assert.equal(errors.length, 0);
  assert.ok(
    recoveryResults.every((result) => result.passed),
    JSON.stringify(
      recoveryResults.map(({ mode, passed, error }) => ({ mode, passed, error })),
      null,
      2,
    ),
  );
  passed = true;
} finally {
  await writeFile(
    join(evidence, "result.json"),
    JSON.stringify(
      {
        passed,
        errors,
        recoveryResults,
        body: await page
          ?.locator("body")
          .innerText()
          .catch(() => ""),
        calls: await page?.evaluate(() => window.calls).catch(() => []),
      },
      null,
      2,
    ),
  );
  await browser?.close();
  await vite.close();
  console.log(JSON.stringify({ passed, evidence }));
}
