import { evaluateFrames } from "./frame-wait.mjs";
import { assertFocusRing, measureFocusRing, measureTaskActions } from "./ui-geometry.mjs";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function checkComposerTransitions(browser, url, evidence) {
  const page = await browser.newPage({ viewport: { width: 1510, height: 950 } });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url + "?composer");
  const input = page.getByTestId("chat-input");
  await input.waitFor();
  const { longModel, shortModel, usage } = await page.evaluate(() => {
    const probe = window.composerProbe;
    const ids = new WeakMap();
    let next = 0;
    const node = (el) => {
      if (!el) return null;
      if (!ids.has(el)) ids.set(el, ++next);
      const { left, top, bottom, width, height } = el.getBoundingClientRect();
      return {
        id: ids.get(el),
        text: el.textContent,
        left,
        top,
        bottom,
        width,
        height,
        opacity: Number(getComputedStyle(el).opacity),
        disabled: el.disabled,
        mode: el.dataset?.actionMode,
      };
    };
    probe.frames = [];
    function sample(ms) {
      const bar = document.querySelector(
        '[data-testid="chat-view"] .composer-toolbar:not([inert])',
      );
      const surface = document.querySelector('[data-testid="chat-view"] .composer-surface');
      const find = (selector) => bar?.querySelector(selector);
      const permWrap = find('[data-composer-collapse-priority="0"]');
      const ring = find(".context-ring-value");
      const primaryEl = find(
        '[data-testid="chat-send-button"], [data-action-mode="stop"]:not([data-testid="chat-adjacent-stop-button"]), [data-testid="chat-continue-button"]',
      );
      probe.frames.push({
        ms,
        thread: document.querySelector("[data-thread-id][data-view]")?.dataset.threadId,
        bar: node(bar),
        surface: node(surface),
        placeholder:
          !!find('[data-testid="composer-placeholder"]') ||
          bar?.dataset.testid === "composer-placeholder",
        model: node(find('[data-testid="composer-model-trigger"]')),
        effort: node(find('button[aria-label^="选择思考强度"]')),
        permission: node(permWrap?.querySelector("button")),
        meter: node(find('[data-testid="context-meter"]')),
        primary: node(primaryEl),
        adjacentStop: !!find('[data-testid="chat-adjacent-stop-button"]'),
        compact: permWrap?.getAttribute("data-composer-compact") ?? null,
        modelMaxWidth: bar?.style.getPropertyValue("--composer-model-max-width") ?? "",
        percent:
          ring && getComputedStyle(ring).strokeOpacity !== "0"
            ? Math.round(parseFloat(ring.getAttribute("stroke-dasharray")))
            : null,
        send: !!find('[data-testid="chat-send-button"]'),
        stop: !!find('[data-action-mode="stop"]'),
      });
      requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
    return { longModel: probe.longModel, shortModel: probe.shortModel, usage: probe.usage };
  });
  const frames = {};
  const settle = () =>
    evaluateFrames(page, async () => {
      for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
    });
  const start = async () => {
    await page.evaluate(() => {
      window.composerProbe.frames = [];
    });
    await settle();
  };
  const finish = async (name) => {
    await settle();
    frames[name] = await page.evaluate(() => window.composerProbe.frames);
  };
  const wait = (name) => page.waitForFunction((name) => window.composerProbe.waiting(name), name);
  const release = (name) => page.evaluate((name) => window.composerProbe.release(name), name);
  const project = () => page.evaluate(() => window.composerProbe.project());
  const complete = async () => {
    await page.evaluate(() => window.composerProbe.complete());
    await page.locator('[data-testid="composer-model-trigger"]:visible:enabled').first().waitFor();
  };
  const select = (id) =>
    page
      .getByTestId("task-item-" + id)
      .first()
      .click();
  const meter = (id) =>
    page.waitForFunction(
      (id) => window.composerProbe.frames.at(-1)?.percent === window.composerProbe.usage[id],
      id,
    );
  const toolbar = page.locator('[data-testid="chat-view"] .composer-toolbar:not([inert])');
  const send = async (followUp = false) => {
    await input.click();
    await page.keyboard.insertText("hi");
    await start();
    if (followUp) {
      const queued = await toolbar.evaluate(measureTaskActions);
      assert.ok(queued.coherent, JSON.stringify(queued));
      assert.deepEqual(queued.primary, ["发送"]);
    }
    await page.getByTestId("chat-send-button").click();
  };
  try {
    const model = page.getByTestId("composer-model-trigger").filter({ visible: true });
    assert.equal(await model.textContent(), shortModel);
    await model.click();
    await page.locator(`[data-model-value="test/${longModel}"]`).getByRole("radio").click();
    assert.equal(await model.textContent(), longModel);
    await send();
    await wait("open");
    await settle();
    assert.deepEqual(
      await page.evaluate(() =>
        ["", ":model", ":permission", ":efforts"].map((suffix) =>
          localStorage.getItem("areal-gui:draft:p0:new" + suffix),
        ),
      ),
      [null, null, null, null],
    );
    assert.ok(await model.isDisabled());
    await release("open");
    await meter("A");
    await project();
    await settle();
    await finish("first");
    for (const order of ["projectionFirst", "receiptFirst"]) {
      await complete();
      await send();
      await wait("receipt");
      if (order === "projectionFirst") await project();
      else await release("receipt");
      await settle();
      if (order === "projectionFirst") await release("receipt");
      else await project();
      await finish(order);
    }
    const stop = await toolbar.evaluate(measureTaskActions);
    assert.ok(stop.coherent, JSON.stringify(stop));
    assert.deepEqual(stop.primary, ["暂停执行"]);
    await send(true);
    await wait("queue");
    await settle();
    await release("queue");
    await finish("queue");
    await complete();
    for (const id of ["B", "A", "C", "D", "H", "N", "A"]) {
      await start();
      await select(id);
      if (id === "H" || id === "N") {
        const gate = id === "H" ? "wake" : "config";
        await wait(gate);
        await settle();
        await release(gate);
      }
      await meter(id);
      await finish(id === "A" && frames.A ? "return" : id);
    }
    await start();
    await page.evaluate(() => window.composerProbe.holdNextMeter());
    await select("B");
    await wait("lateMeter");
    await meter("B");
    await select("A");
    await meter("A");
    await release("lateMeter");
    await finish("rapid");
    const transcript = page.locator('.messages[tabindex="0"]:visible');
    await transcript.press("Shift+Tab");
    await page.keyboard.press("Tab");
    assert.ok(
      await transcript.evaluate(
        (el) => el === document.activeElement && el.matches(":focus-visible"),
      ),
      "Tab must focus the transcript",
    );
    assertFocusRing(await transcript.evaluate(measureFocusRing));
    await input.fill("draft after rejection");
    await page
      .getByTestId("chat-view")
      .locator("input[type=file]")
      .setInputFiles({
        name: "binary.txt",
        mimeType: "text/plain",
        buffer: Buffer.from([65, 0, 66]),
      });
    await page.getByTestId("chat-send-button").click();
    await wait("upload");
    await settle();
    await release("upload");
    const rejection = page
      .getByRole("alert")
      .filter({ hasText: /不支持|UTF-8/ })
      .first();
    await rejection.waitFor();
    await settle();
    assert.ok(await rejection.isVisible());
    assert.equal(await input.textContent(), "draft after rejection");
    assert.ok(await page.getByRole("button", { name: "移除附件 binary.txt" }).isVisible());
  } catch (error) {
    console.error(
      await page.evaluate(() => [
        window.composerProbe.events,
        window.composerProbe.frames.at(-1),
        document.body.innerText.slice(-450),
      ]),
      errors,
    );
    throw error;
  } finally {
    await writeFile(join(evidence, "composer.json"), JSON.stringify(frames));
    await page.close();
  }
  assert.deepEqual(errors, []);
  const report = {};
  const failures = [];
  for (const [name, rows] of Object.entries(frames)) {
    const check = (ok, label) => {
      if (!ok) failures.push(name + " " + label);
    };
    const span = (values) => (values.length ? Math.max(...values) - Math.min(...values) : 0);
    const positions = rows.flatMap((row) => (row.model ? [row.model.left] : []));
    const delta = span(positions);
    const dyBottom = span(rows.flatMap((row) => (row.surface ? [row.surface.bottom] : [])));
    const dyBarTop = span(rows.flatMap((row) => (row.bar ? [row.bar.top] : [])));
    const transitions = (key) =>
      rows.map((row) => row[key]?.opacity).filter((v, i, a) => i === 0 || v !== a[i - 1]);
    const firstDimIndex = (key) => rows.findIndex((row) => (row[key]?.opacity ?? 1) < 0.9);
    report[name] = {
      frames: rows.length,
      delta,
      dyBottom,
      dyBarTop,
      opacity: transitions("model"),
      placeholders: rows.filter((r) => r.placeholder).length,
    };
    check(
      rows.every((r) => r.bar && (r.model || r.placeholder)),
      "blank toolbar",
    );
    if (["first", "projectionFirst", "receiptFirst"].includes(name)) {
      check(
        rows.every((r) => r.model?.text === longModel && !r.bar.text.includes("检查操作状态")),
        "fallback or recovery",
      );
      check(delta === 0 && rows.every((r) => !(r.send && r.stop)), "spurious dual actions");
      for (const ctrl of ["permission", "model", "effort", "meter", "primary"]) {
        check(
          span(rows.flatMap((r) => (r[ctrl] ? [r[ctrl].left] : []))) <= 1,
          ctrl + " horizontal shift",
        );
        check(
          span(rows.flatMap((r) => (r[ctrl] ? [r[ctrl].width] : []))) <= 1,
          ctrl + " width shift",
        );
        check(new Set(rows.map((r) => r[ctrl]?.id).filter(Boolean)).size === 1, ctrl + " remount");
      }
      check(dyBottom <= 1 && dyBarTop <= 1, "vertical bottom-edge shift");
      for (const key of ["model", "effort", "permission"])
        check(transitions(key).join(",") === "1,0.45", key + " flicker");
      check(
        firstDimIndex("permission") === firstDimIndex("model") &&
          firstDimIndex("effort") === firstDimIndex("model"),
        "staggered dim wave",
      );
      check(
        rows.every((r) => !(r.primary?.mode === "send" && r.primary.disabled)),
        "disabled send flash",
      );
      check(rows.at(-1).stop, "missing pause");
      check(
        rows.every((r) => r.permission?.text === "请求审批" && r.effort?.text === "高"),
        "choice changed",
      );
    } else if (name === "queue") {
      // 运行中非空输入在固定 28×28 主动作槽位原地切换为发送，零相邻停止按钮与零水平位移；提交清空后原地切回停止。
      check(
        rows[0].send &&
          !rows[0].stop &&
          rows.every((row) => !row.adjacentStop) &&
          rows.at(-1).stop &&
          !rows.at(-1).send,
        "queue controls",
      );
      for (const ctrl of ["permission", "model", "effort", "meter", "primary"]) {
        check(
          span(rows.flatMap((r) => (r[ctrl] ? [r[ctrl].left] : []))) <= 1,
          ctrl + " horizontal shift",
        );
        check(
          span(rows.flatMap((r) => (r[ctrl] ? [r[ctrl].width] : []))) <= 1,
          ctrl + " width shift",
        );
        check(new Set(rows.map((r) => r[ctrl]?.id).filter(Boolean)).size === 1, ctrl + " remount");
      }
      check(
        new Set(rows.map((r) => r.compact)).size <= 1 &&
          new Set(rows.map((r) => r.modelMaxWidth)).size <= 1,
        "toolbar fit churn",
      );
    } else {
      for (const r of rows) {
        if (r.placeholder) {
          check(
            !r.model && !r.permission && r.percent === null && !r.bar.text.includes("完全访问"),
            "unconfirmed choice",
          );
          check(r.bar.height === rows.at(-1).bar.height, "placeholder height");
          if (r.thread === "N") check(r.meter?.width === 28, "missing neutral ring");
          continue;
        }
        check(r.model?.text === (r.thread === "B" ? shortModel : longModel), "wrong model");
        check(
          r.permission?.text ===
            (r.thread === "B" ? "完全访问" : r.thread === "A" ? "请求审批" : "帮我审批"),
          "wrong permission",
        );
        check(
          r.meter?.width === 28 && (r.percent === null || r.percent === usage[r.thread]),
          "wrong meter",
        );
      }
      if (name === "A" || name === "rapid" || name === "return")
        check(
          rows.filter((r) => r.thread === "A").every((r) => r.percent === usage.A),
          "cache miss",
        );
      if (name === "rapid") {
        check(
          rows.filter((r) => r.thread === "B").every((r) => r.percent === usage.B),
          "warm B cache miss",
        );
        check(rows.at(-1).thread === "A", "late B overwrote A");
      }
      if (name === "H")
        check(
          new Set(rows.filter((r) => r.thread === "H" && r.model).map((r) => r.model.id)).size ===
            1,
          "hibernated remount",
        );
      if (name === "D" || name === "N")
        check(report[name].placeholders > 0, "missing neutral state");
    }
  }
  console.log(JSON.stringify(report));
  assert.deepEqual([...new Set(failures)], []);
  return report;
}

async function assertReadableAction(button) {
  const contrast = await button.evaluate((el) => {
    const ctx = document.createElement("canvas").getContext("2d");
    function luminance(color) {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, (v) => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return r * 0.2126 + g * 0.7152 + b * 0.0722;
    }
    const { color, backgroundColor } = getComputedStyle(el);
    const text = luminance(color);
    const background = luminance(backgroundColor);
    return (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
  });
  assert.ok(contrast >= 4.5, (await button.textContent()) + " contrast " + contrast);
}

export async function checkComposerBoundaries(browser, url, evidence) {
  const checks = {};
  const failures = [];
  for (const mode of [
    "history",
    "browser-empty",
    "browser-file",
    "sidebar-filter",
    "rapid-switch",
    "cold-import",
    "cold-same",
    "press-only",
    "imported-catalog",
    "credential-history",
    "blocked-history",
    "offline-catalog",
    "sidebar-switch",
    "credential-recovery",
    "schedule-time",
    "slash",
    "file-race",
    "skill-error",
    "model-light",
    "model-dark",
    "first-launch",
    "empty-project",
    "degraded",
    "schedule-empty",
    "schedule-ready",
    "schedule-chat",
    "mention",
    "no-model",
    "rejected",
    "desktop",
    "unpinned",
    "restricted",
    "web",
  ]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const button = (name) => page.getByRole("button", { name, exact: true });
    const events = () => page.evaluate(() => window.composerProbe.events);
    const input = page.getByTestId("chat-input");
    const shot = (label) => page.screenshot({ path: join(evidence, mode + "-" + label + ".png") });
    try {
      await page.goto(url + "?composer=" + mode);
      await input.waitFor();
      const release = async (gate) => {
        await page.waitForFunction((key) => window.composerProbe.waiting(key), gate);
        await page.evaluate((key) => window.composerProbe.release(key), gate);
      };
      if (mode === "history") {
        const select = (id) =>
          page
            .getByTestId("task-item-" + id)
            .first()
            .click();
        const selected = async (project, id) => {
          await page
            .locator(
              `[data-project-id="${project}"][data-thread-id="${id}"][data-view="workspace"]`,
            )
            .waitFor();
          await page
            .locator(`[data-testid="task-item-${id}"][aria-current="page"]`)
            .first()
            .waitFor();
          await page
            .getByText("History " + id, { exact: true })
            .first()
            .waitFor();
          await page
            .locator(".workspace-header:visible")
            .getByText("Session " + id, { exact: true })
            .waitFor();
        };
        await select("B");
        await selected("p0", "B");
        await select("H");
        await release("wake");
        await selected("p2", "H");
        await select("B");
        await selected("p0", "B");
        for (const keyboard of [false, true]) {
          if (keyboard) await page.keyboard.press("ControlOrMeta+[");
          else await button("后退").click();
          await selected("p2", "H");
          assert.equal(await button("前进").isEnabled(), true);
          if (keyboard) await page.keyboard.press("ControlOrMeta+]");
          else await button("前进").click();
          await selected("p0", "B");
          assert.equal(await button("前进").isDisabled(), true);
        }
        await shot("restored");
      } else if (mode.startsWith("browser-")) {
        const withFile = mode === "browser-file";
        if (withFile) {
          await input.fill("@REA");
          await page
            .getByTestId("composer-catalog")
            .getByText("README.md", { exact: true })
            .waitFor();
          await page.keyboard.press("Enter");
          await input.locator('[data-mention-category="files"]').waitFor();
        }
        await button("展开侧边面板").click();
        await page
          .getByRole("button", { name: /^浏览器/ })
          .first()
          .click();
        await release("create");
        await page.locator('[data-view="workspace"][data-thread-id="A"]').waitFor();
        await button("下载并安装").waitFor();
        assert.equal(
          await input.locator('[data-mention-category="files"]').count(),
          withFile ? 1 : 0,
        );
        assert.equal((await input.textContent()).trim(), withFile ? "README.md" : "");
        assert.deepEqual(
          (await events()).filter((n) => n === "create" || n === "send"),
          ["create"],
        );
        await shot("opened");
      } else if (mode === "sidebar-filter") {
        await page.setViewportSize({ width: 1050, height: 390 });
        const scroll = page.locator(".sidebar-scroll");
        await scroll.evaluate((el) => (el.scrollTop = 45));
        const sample = async () =>
          evaluateFrames(scroll, async (el) => {
            const frames = [];
            for (let i = 0; i < 16; i++) {
              await new Promise(requestAnimationFrame);
              const heading = el.querySelector('[data-sidebar-drop-zone="projects"]');
              const box = heading.getBoundingClientRect();
              frames.push([el.clientWidth, el.scrollTop, box.height, box.width]);
            }
            return frames;
          });
        const active = await sample();
        assert.ok(active[0][1] > 0);
        await button("侧栏整理").click();
        await page.getByTestId("sidebar-toggle-archive-item").click();
        await page.getByTestId("sidebar-exit-archive").waitFor();
        const archived = await sample();
        await page.getByTestId("sidebar-exit-archive").click();
        await page.getByTestId("task-item-B").first().waitFor();
        const restored = await sample();
        assert.deepEqual(
          [...new Set([...active, ...archived, ...restored].map((f) => JSON.stringify(f)))],
          [JSON.stringify(active[0]), JSON.stringify([active[0][0], 0, ...active[0].slice(2)])],
        );
        assert.deepEqual(restored, active);
      } else if (mode === "cold-import" || mode === "cold-same") {
        const row = (id) => page.getByTestId("task-item-" + id).first();
        await page.evaluate(() => localStorage.setItem("areal-gui:thread:imported", "A"));
        await row("N").click();
        await release("config");
        await row("A").click();
        await page.waitForFunction(() => window.composerProbe.waiting("late-history"));
        await row("B").click();
        await page.locator('[data-view="workspace"][data-thread-id="B"]').waitFor();
        await release("late-history");
        const selections = await evaluateFrames(page, async () => {
          const seen = new Set();
          let settled = 0;
          const deadline = performance.now() + 5000;
          while (settled < 12 && performance.now() < deadline) {
            await new Promise(requestAnimationFrame);
            const main = document.querySelector('[data-view="workspace"]');
            const current = document.querySelector('.navigation-task-row[aria-current="page"]');
            seen.add([main?.dataset.threadId, current?.dataset.threadId].join("/"));
            if (window.composerProbe.events.includes("late-history")) settled++;
          }
          if (settled < 12) throw new Error("Cold history did not settle");
          return [...seen];
        });
        assert.deepEqual(selections, ["B/B"]);
        const pid = mode === "cold-import" ? "imported" : "p0";
        await page.getByText("History B", { exact: true }).first().waitFor();
        await page
          .locator(`[data-view="workspace"][data-project-id="${pid}"][data-thread-id="B"]`)
          .waitFor();
        await page
          .locator(".workspace-header:visible")
          .getByText("Session B", { exact: true })
          .waitFor();
      } else if (mode === "press-only") {
        const row = page.getByTestId("task-item-B").first();
        await evaluateFrames(row, async (el) => {
          const pointer = (type, x) =>
            el.dispatchEvent(
              new PointerEvent(type, {
                isPrimary: true,
                bubbles: true,
                button: 0,
                buttons: 0,
                pointerType: "mouse",
                clientX: x,
                clientY: 80,
              }),
            );
          pointer("pointerdown", 0);
          pointer("pointermove", 40);
          await new Promise(requestAnimationFrame);
          pointer("pointerup", 40);
          el.click();
        });
        await row.press("Enter");
        await page.locator('[data-view="workspace"][data-thread-id="B"]').waitFor();
        assert.doesNotMatch(
          await page.locator("body").textContent(),
          /Draggable item .* was dropped/,
        );
        assert.ok(!(await events()).includes("dropSidebar"));
      } else if (mode === "imported-catalog") {
        await button("定时任务").click();
        const list = page.getByTestId("task-center-list");
        await list.locator('[data-task-id="daily"]').waitFor();
        assert.match(await list.innerText(), /Daily review/);
        assert.equal(await page.evaluate(() => window.composerProbe.waiting("wake")), false);
      } else if (mode === "rapid-switch") {
        // 模拟另一窗口留下的旧偏好以及本窗口配额耗尽，当前用户点击必须仍为准。
        await page.evaluate(() => {
          localStorage.setItem("areal-gui:thread:p1", "D");
          const save = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            if (key === "areal-gui:thread:p1") throw new DOMException("full", "QuotaExceededError");
            save.call(this, key, value);
          };
        });
        for (const id of ["D", "B", "C"])
          await page
            .getByTestId("task-item-" + id)
            .first()
            .click();
        await page.waitForFunction(() => window.composerProbe.events.includes("C-live"));
        const selected = await evaluateFrames(page, async () => {
          const frames = new Set();
          for (let i = 0; i < 30; i++) {
            await new Promise(requestAnimationFrame);
            frames.add(document.querySelector('[data-view="workspace"]')?.dataset.threadId);
          }
          return [...frames];
        });
        assert.deepEqual(selected, ["C"]);
      } else if (mode === "blocked-history" || mode === "credential-history") {
        await page.getByTestId("task-item-H").first().click();
        await page.waitForFunction(() => window.composerProbe.events.includes("blocked"));
        await page.getByText("History", { exact: true }).first().waitFor();
        assert.equal(await button("检查设置").count(), 1);
        await button("重试加载对话").click();
        await release("wake");
        await button("检查设置").waitFor({ state: "hidden" });
      } else if (mode === "offline-catalog") {
        await button("定时任务").click();
        const list = page.getByTestId("task-center-list");
        await page.waitForFunction(() => window.composerProbe.waiting("catalog-read"));
        assert.match(await list.innerText(), /正在读取任务/);
        await release("catalog-read");
        const failure = page.locator(".task-center").getByRole("alert").first();
        await failure.waitFor();
        await button("重新读取").waitFor();
        assert.doesNotMatch(await list.innerText(), /整理每日计划/);
        assert.equal(
          await list.getByText("部分项目未连接，任务列表可能不完整。", { exact: true }).count(),
          0,
        );
        await button("重新读取").click();
        await list.locator('[data-task-id="daily"]').waitFor();
        await failure.waitFor({ state: "hidden" });
        assert.match(await list.innerText(), /Daily review/);
        assert.equal(await page.evaluate(() => window.composerProbe.waiting("wake")), false);
      } else if (mode === "sidebar-switch") {
        const row = (id) => page.getByTestId("task-item-" + id).first();
        const selected = async (id) =>
          page
            .locator('[data-testid="task-item-' + id + '"][aria-current="page"]')
            .first()
            .waitFor();
        await row("B").click();
        await selected("B");
        await page.getByTestId("context-meter").waitFor();
        const positions = async () =>
          evaluateFrames(page, async () => {
            const frames = [];
            for (let i = 0; i < 30; i++) {
              await new Promise(requestAnimationFrame);
              const rect = (selector) => document.querySelector(selector)?.getBoundingClientRect();
              const model = rect('[data-testid="composer-model-trigger"]');
              const effort = rect('button[aria-label^="选择思考强度"]');
              const scroll = document.querySelector(".sidebar-scroll");
              frames.push([
                rect('[data-testid="context-meter"]')?.left,
                scroll.clientWidth,
                scroll.scrollTop,
                rect('[data-testid="task-item-B"]')?.top,
                model?.left,
                model && effort ? Number((effort.left - model.right).toFixed(2)) : null,
              ]);
            }
            return frames;
          });
        const span = (rows, i) =>
          Math.max(...rows.map((f) => f[i])) - Math.min(...rows.map((f) => f[i]));
        const framesB = await positions();
        await row("A").click();
        await selected("A");
        const framesA = await positions();
        await button("侧栏整理").click();
        await page.getByText("项目内任务排序", { exact: true }).hover();
        await page.getByRole("menuitemradio", { name: "优先处理" }).click();
        await page.waitForFunction(() => window.composerProbe.events.includes("settings"));
        framesA.push(...(await positions()));
        const frames = [...framesB, ...framesA];
        const box = await row("B").boundingBox();
        const x = box.x + box.width / 2,
          y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 8, y, { steps: 3 });
        const dragging = await page.locator('[data-sidebar-dragging="true"]').count();
        await page.mouse.up();
        // Option 1 移除了 148px 固定思考强度留白，B("默认") 切到 A("Fast · 高") 时模型触发器随紧贴配对自然左移，
        // 跨会话保持右侧锚点与侧栏几何零漂移，并在各自会话稳态（含侧栏整理）内保证模型触发器零漂移与 2px 对间距。
        const crossDelta = [0, 1, 2, 3].map((i) => span(frames, i));
        const modelSteadyDelta = [span(framesB, 4), span(framesA, 4)];
        const pairGapOk = frames.every((f) => f[5] !== null && Math.abs(f[5] - 2) <= 0.5);
        assert.deepEqual(
          { dragging, crossDelta, modelSteadyDelta, pairGapOk },
          { dragging: 0, crossDelta: [0, 0, 0, 0], modelSteadyDelta: [0, 0], pairGapOk: true },
        );
        await selected("B");
        await row("C").click();
        await row("B").click();
        await selected("B");
        await positions();
        await selected("B");
        assert.ok(!(await events()).includes("dropSidebar"));
        assert.doesNotMatch(
          await page.locator("body").innerText(),
          /尚未确认操作结果|还不确定这次操作是否完成/,
        );
      } else if (mode === "credential-recovery") {
        await page.evaluate(() => window.composerProbe.hibernate());
        await input.fill("保留草稿");
        const send = page.getByTestId("chat-send-button");
        assert.ok(await send.isDisabled());
        await shot("blocked");
        await button("前往模型设置").click();
        const dialog = page.getByRole("dialog", { name: "设置", exact: true });
        await dialog.getByRole("heading", { name: "模型设置", exact: true }).waitFor();
        await page.mouse.click(8, 8);
        await dialog.waitFor({ state: "hidden" });
        await button("重新检查").click();
        await button("重新检查").waitFor({ state: "hidden" });
        assert.equal((await events()).filter((e) => e === "recheck").length, 1);
        assert.equal(await input.textContent(), "保留草稿");
        assert.ok(await send.isEnabled());
        await shot("available");
      } else if (mode === "schedule-time") {
        await button("定时任务").click();
        await page.getByText("整理每日计划", { exact: true }).waitFor();
        assert.equal(
          await page.getByText("部分项目未连接，任务列表可能不完整。", { exact: true }).count(),
          0,
        );
        await page.getByText("整理每日计划", { exact: true }).click();
        await button("使用此模板").click();
        const time = page.locator("#scheduled-edit-time");
        const create = button("创建");
        await time.waitFor();
        assert.equal(await time.inputValue(), "09:00");
        await time.fill("");
        await time.blur();
        await shot("missing");
        assert.deepEqual(
          await time.evaluate((el) => [
            el.required,
            el.validity.valid,
            el.getAttribute("aria-invalid"),
          ]),
          [true, false, "true"],
        );
        assert.ok(await create.isDisabled());
        await page.getByText("请选择执行时间。", { exact: true }).waitFor();
        await time.fill("10:30");
        assert.ok(await create.isEnabled());
        assert.equal(await page.getByText("请选择执行时间。").count(), 0);
      } else if (mode === "slash") {
        const list = page.getByTestId("composer-catalog");
        await input.fill("/missing-command");
        await list.getByText(/无匹配/).waitFor();
        await shot("empty");
        assert.match(await list.innerText(), /无匹配命令.*\$.*\+.*Skills/);
        await input.fill("/计划");
        await list.getByText("计划模式", { exact: true }).waitFor();
        assert.doesNotMatch(await list.innerText(), /无匹配命令/);
      } else if (mode === "file-race") {
        await input.fill("@REA");
        const list = page.getByTestId("composer-catalog");
        await list.waitFor();
        await page.waitForFunction(() => window.composerProbe.waiting("files"));
        await page.keyboard.press("Enter");
        assert.equal(await input.textContent(), "@REA");
        await list.getByText("正在搜索文件…", { exact: true }).waitFor();
        await shot("loading");
        await release("files");
        await list.getByRole("option", { name: /文件.*README.md/ }).waitFor();
        await list.getByRole("option", { name: /会话.*READ notes/ }).waitFor();
        await shot("choices");
        await page.keyboard.press("Enter");
        await input.locator('[data-mention-category="files"]').waitFor();
        assert.equal(await input.locator('[data-mention-category="sessions"]').count(), 0);
        await input.press("ControlOrMeta+A");
        await input.press("Backspace");
        await input.fill("@notes");
        await release("files");
        await list.getByRole("option", { name: /会话.*READ notes/ }).waitFor();
        await page.keyboard.press("Enter");
        await input
          .locator('[data-mention-category="sessions"][data-mention-id="session:B"]')
          .waitFor();
      } else if (mode === "skill-error") {
        await button("插件").click();
        await button("Skills").click();
        await page.getByRole("tab", { name: "p0", exact: true }).click();
        const card = page.locator("article").filter({ hasText: "external-skill" }).first();
        await card.waitFor();
        await shot("card");
        assert.match(await card.innerText(), /受信任.*无法加载/);
      } else if (mode.startsWith("model-")) {
        await page.setViewportSize({ width: 980, height: 620 });
        await page.getByTestId("task-item-C").first().click();
        await button("展开侧边面板").click();
        const trigger = page.getByTestId("composer-model-trigger").filter({ visible: true });
        await page
          .locator('[data-testid="composer-model-trigger"]:enabled:visible')
          .first()
          .waitFor();
        await page.keyboard.press("Tab");
        await trigger.focus();
        // 侧栏展开会移动整个工作区。等布局过渡与字体就绪，再测稳态的连续帧。
        await page.evaluate(async () => {
          await document.fonts.ready;
          await Promise.allSettled(
            document
              .getAnimations()
              .filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime))
              .map((animation) => animation.finished),
          );
        });
        await shot("narrow");
        assert.equal(
          await page.evaluate(() => document.documentElement.classList.contains("dark")),
          mode === "model-dark",
        );
        assertFocusRing(await trigger.evaluate(measureFocusRing));
        const name = await page.evaluate(() => window.composerProbe.longModel);
        assert.equal(await trigger.getAttribute("aria-label"), "选择模型 · " + name);
        const frames = await evaluateFrames(trigger, async (el) => {
          const frames = [];
          for (let i = 0; i < 5; i++) {
            await new Promise(requestAnimationFrame);
            const r = el.getBoundingClientRect();
            const suffix = el.querySelector(".composer-model-name span:last-child");
            frames.push([
              r.x,
              r.y,
              r.width,
              r.height,
              document.documentElement.scrollWidth - innerWidth,
              suffix?.textContent,
              !!suffix &&
                suffix.scrollWidth <= suffix.clientWidth &&
                suffix.getBoundingClientRect().right <= r.right,
            ]);
          }
          return frames;
        });
        assert.equal(
          new Set(frames.map((frame) => JSON.stringify(frame))).size,
          1,
          JSON.stringify(frames),
        );
        assert.deepEqual(frames[0].slice(4), [0, name.slice(-6), true]);
      } else if (mode === "first-launch" || mode === "empty-project") {
        if (mode === "empty-project") {
          assert.equal(
            await button("连接模型").count(),
            0,
            "pending catalog is not an empty catalog",
          );
          await page.evaluate(() => window.composerProbe.confirmCatalog());
        }
        await button("连接模型").waitFor();
        await shot("initial");
        if (mode === "first-launch")
          assert.match(await page.getByTestId("sidebar-empty-projects").innerText(), /可选/);
        await input.fill("保留这条草稿");
        await page.keyboard.press("Enter");
        const feedback = page.getByText("请先连接模型再发送，草稿已保留。", { exact: true });
        await feedback.waitFor();
        const bar = await page.locator(".composer-project-bar").boundingBox();
        assert.ok(
          (await feedback.boundingBox()).y >= bar.y + bar.height,
          "feedback leaves workspace controls visible",
        );
        await shot("blocked");
        await button("连接模型").click();
        await page.getByRole("heading", { name: "模型设置", exact: true }).waitFor();
        await page.keyboard.press("Escape");
        await input.waitFor();
        assert.equal(await input.innerText(), "保留这条草稿");
        assert.deepEqual(
          (await events()).filter((n) => ["create", "send"].includes(n)),
          [],
        );
      } else if (mode === "degraded") {
        await button("设置").click();
        await button("模型设置").click();
        await page.waitForFunction(() => window.composerProbe.events.includes("providers.read"));
        const settings = page.locator(".model-settings");
        await shot("failed-read");
        assert.doesNotMatch(await settings.innerText(), /正在读取|正在加载供应商|后台未运行/);
        assert.match(await settings.innerText(), /部分功能暂不可用/);
        const retry = settings.getByRole("button", { name: "重试", exact: true });
        await retry.click();
        await retry.waitFor({ state: "hidden" });
        await settings.locator('.provider-settings[data-provider="chatgpt"]').waitFor();
        await shot("recovered");
        assert.equal((await events()).filter((n) => n === "providers.read").length, 2);
        assert.doesNotMatch(await settings.innerText(), /正在读取|部分功能暂不可用/);
      } else if (mode === "schedule-empty" || mode === "schedule-ready") {
        assert.equal(await button("连接模型").count(), mode === "schedule-empty" ? 1 : 0);
        await button("定时任务").click();
        await button("新建定时任务").click();
        const dialog = page.locator('[data-scheduled-edit="new"]');
        await dialog.waitFor();
        const create = dialog.getByRole("button", { name: "创建", exact: true });
        assert.equal(await create.isDisabled(), true);
        await dialog.getByTestId("scheduled-edit-advanced-toggle").click();
        assert.match(await dialog.innerText(), /通用任务（不绑定项目）/);
        await dialog.getByRole("textbox", { name: "指令", exact: true }).fill("整理书单");
        if (mode === "schedule-ready") {
          await dialog.getByRole("combobox", { name: "任务所属项目", exact: true }).click();
          await page.getByRole("option", { name: "p0", exact: true }).click();
          assert.match(await dialog.innerText(), /\bp0\b/);
        }
        await shot("form");
        assert.equal(await create.isDisabled(), false);
        await create.click();
        await dialog.waitFor({ state: "hidden" });
        const expected =
          mode === "schedule-ready"
            ? "schedule-create:project:p0"
            : "schedule-create:global_internal";
        assert.ok((await events()).includes(expected));
      } else if (mode === "schedule-chat") {
        await page.getByTestId("task-item-B").first().click();
        await button("任务资源").click();
        await shot("resources");
        await button("让助手帮我安排").click();
        await page.getByText("帮我创建一个定时任务：", { exact: true }).waitFor();
        assert.equal(await page.locator('[data-scheduled-edit="new"]').count(), 0);
        assert.deepEqual(
          (await events()).filter((n) => ["create", "send"].includes(n)),
          [],
        );
      } else if (mode === "mention") {
        await input.fill("@REA");
        await page
          .getByTestId("composer-catalog")
          .getByText("README.md", { exact: true })
          .waitFor();
        await page.keyboard.press("Enter");
        const chip = input.locator('[data-mention-category="files"]');
        await chip.waitFor();
        assert.equal(await chip.textContent(), "README.md");
        await page.locator('[data-testid="chat-send-button"]:enabled').waitFor();
        const draft = () =>
          input.evaluate((el) => [
            el.textContent,
            el.querySelector("[data-mention-id]")?.dataset.mentionId,
            localStorage.getItem("areal-gui:draft:p0:new"),
          ]);
        await page.waitForFunction(() =>
          localStorage.getItem("areal-gui:draft:p0:new")?.includes("README.md"),
        );
        const before = await draft();
        await button("设置").click();
        const dialog = page.getByRole("dialog", { name: "设置", exact: true });
        await dialog.waitFor();
        await dialog.evaluate((el) => {
          window.composerProbe.escaped = [];
          document.addEventListener("focusin", (event) => {
            if (
              el.isConnected &&
              !el.contains(event.target) &&
              !event.target.hasAttribute("data-base-ui-focus-guard")
            )
              window.composerProbe.escaped.push(
                event.target.dataset.testid || event.target.tagName,
              );
          });
        });
        for (const tab of ["常规", "外观"])
          await dialog.getByRole("button", { name: tab, exact: true }).click();
        await page.keyboard.type("xyz");
        const typed = await draft();
        await page.keyboard.press("Enter");
        await shot("enter");
        await page.keyboard.press("ControlOrMeta+Enter");
        // 浏览器的 inert 会挡住真实按键，程序化提交也必须被编辑器拒绝。
        await input.evaluate((el) => el.closest("form").requestSubmit());
        const inside = () =>
          evaluateFrames(dialog, async (el) => {
            // Base UI 的循环焦点哨兵在下一帧把焦点移回弹窗。
            if (document.activeElement?.hasAttribute("data-base-ui-focus-guard"))
              await new Promise(requestAnimationFrame);
            return el.contains(document.activeElement);
          });
        const contained = [await inside()];
        for (const key of ["Shift+Tab", ...Array(40).fill("Tab")]) {
          await page.keyboard.press(key);
          contained.push(await inside());
        }
        const escaped = await page.evaluate(() => window.composerProbe.escaped);
        const commands = (await events()).filter((n) =>
          ["create", "send", "enqueue", "steer"].includes(n),
        );
        assert.deepEqual(
          { escaped, commands, typed, draft: await draft(), contained: contained.every(Boolean) },
          { escaped: [], commands: [], typed: before, draft: before, contained: true },
        );
        await dialog.getByRole("button", { name: "常规", exact: true }).click();
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        await page.waitForFunction(
          () => document.activeElement?.getAttribute("aria-label") === "设置",
        );
        assert.deepEqual(await draft(), before);
      } else {
        const unsent = mode === "no-model" || mode === "rejected";
        if (unsent) await input.fill("保留这条草稿");
        else {
          await page.getByTestId("task-item-B").first().click();
          await page.locator('[data-thread-id="B"]').first().waitFor();
        }
        await button("展开侧边面板").click();
        await page
          .getByRole("button", { name: /^浏览器/ })
          .first()
          .click();
        const install = button("下载并安装");
        if (unsent) {
          const banner = page.getByText("命令未受理，请刷新状态后检查草稿");
          const notice = page.getByText(
            mode === "no-model"
              ? "请先在模型设置中连接模型，再打开浏览器。"
              : "未能创建会话，草稿已保留。请重试。",
          );
          await notice.or(banner).first().waitFor();
          await shot("browser");
          await assertReadableAction(button("打开浏览器"));
          if (mode === "no-model") {
            await button("前往模型设置").click();
            const dialog = page.getByRole("dialog", { name: "设置", exact: true });
            await dialog.getByRole("heading", { name: "模型设置", exact: true }).waitFor();
            await page.mouse.click(8, 8);
            await dialog.waitFor({ state: "hidden" });
          }
          const visible = await notice.isVisible();
          const sticky = [await banner.isVisible()];
          if (await button("打开侧边面板标签页").isVisible()) {
            await button("打开侧边面板标签页").click();
            await page.getByRole("menuitem", { name: /^文件/ }).click();
          } else await page.getByRole("button", { name: /^文件/ }).first().click();
          await page.locator('[data-file-path="README.md"]').waitFor();
          sticky.push(await banner.isVisible());
          await button("关闭面板").click();
          await button("关闭面板").waitFor({ state: "hidden" });
          sticky.push(await banner.isVisible());
          assert.deepEqual(
            {
              visible,
              sticky,
              draft: await input.textContent(),
              creates: (await events()).filter((n) => n === "create").length,
            },
            {
              visible: true,
              sticky: [false, false, false],
              draft: "保留这条草稿",
              creates: mode === "no-model" ? 0 : 1,
            },
          );
        } else if (mode === "desktop") {
          await assertReadableAction(install);
          await install.click();
          await page.waitForFunction(() => window.composerProbe.events.includes("install:p0:B"));
          assert.equal((await events()).filter((n) => n.startsWith("install:")).length, 1);
        } else {
          const message = {
            unpinned: "此版本不支持安装浏览器，请换用含浏览器运行时的版本。",
            restricted: "当前连接没有安装权限，请联系本机管理员。",
            web: "内嵌浏览器需要桌面应用。",
          }[mode];
          await page.getByText(message).waitFor();
          assert.equal(await install.count(), 0);
          assert.equal(await button("离线导入已签名介质").count(), 0);
        }
        await shot("result");
      }
      assert.deepEqual(errors, []);
      checks[mode] = await events();
    } catch (error) {
      await shot("failure");
      failures.push(new Error(mode + ": " + error.message));
    } finally {
      await page.close();
    }
  }
  if (failures.length) throw new AggregateError(failures, "Composer and browser boundaries");
  return checks;
}
