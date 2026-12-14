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
      const { left, width, height } = el.getBoundingClientRect();
      return {
        id: ids.get(el),
        text: el.textContent,
        left,
        width,
        height,
        opacity: Number(getComputedStyle(el).opacity),
        disabled: el.disabled,
      };
    };
    probe.frames = [];
    function sample(ms) {
      const bar = document.querySelector(
        '[data-testid="chat-view"] .composer-toolbar:not([inert])',
      );
      const find = (selector) => bar?.querySelector(selector);
      const ring = find(".context-ring-value");
      probe.frames.push({
        ms,
        thread: document.querySelector("[data-thread-id][data-view]")?.dataset.threadId,
        bar: node(bar),
        placeholder:
          !!find('[data-testid="composer-placeholder"]') ||
          bar?.dataset.testid === "composer-placeholder",
        model: node(find('[data-testid="composer-model-trigger"]')),
        effort: node(find('button[aria-label^="选择思考强度"]')),
        permission: node(find('[data-composer-collapse-priority="0"] button')),
        meter: node(find('[data-testid="context-meter"]')),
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
    page.evaluate(async () => {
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
    await page.locator(`[data-model-value="test/${longModel}"] label`).click();
    assert.equal(await model.textContent(), longModel);
    await send();
    await wait("open");
    await wait("receipt");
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
    await release("receipt");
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
    const positions = rows.flatMap((row) => (row.model ? [row.model.left] : []));
    const delta = Math.max(...positions) - Math.min(...positions);
    const transitions = (key) =>
      rows.map((row) => row[key]?.opacity).filter((v, i, a) => i === 0 || v !== a[i - 1]);
    report[name] = {
      frames: rows.length,
      delta,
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
      for (const key of ["model", "effort", "permission"])
        check(transitions(key).join(",") === "1,0.45", key + " flicker");
      check(rows.at(-1).stop, "missing pause");
      check(
        rows.every((r) => r.permission?.text === "请求审批" && r.effort?.text === "高"),
        "choice changed",
      );
      check(
        new Set(rows.map((r) => r.model?.id)).size === (name === "first" ? 2 : 1),
        "unexpected remount",
      );
    } else if (name === "queue") {
      check(
        rows[0].send && rows[0].stop && rows.at(-1).stop && !rows.at(-1).send,
        "queue controls",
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
