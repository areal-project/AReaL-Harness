import { evaluateFrames } from "./frame-wait.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";

export async function checkComposerPointer(browser, url, evidence) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const input = page.getByTestId("chat-input");
  const send = page.getByTestId("chat-send-button");
  const model = page.getByTestId("composer-model-trigger").filter({ visible: true });
  const plus = page.getByRole("button", { name: "添加功能与 Skills" });
  const stop = page.locator('[data-action-mode="stop"]');
  const wait = (name) => page.waitForFunction((name) => window.composerProbe.waiting(name), name);
  const release = (name) => page.evaluate((name) => window.composerProbe.release(name), name);
  const project = () => page.evaluate(() => window.composerProbe.project());
  const state = () =>
    input.evaluate((el) => {
      const selection = getSelection();
      return [
        document.activeElement === el,
        selection.toString(),
        selection.anchorOffset,
        selection.focusOffset,
        el.innerText,
      ];
    });
  const result = {};
  try {
    await page.goto(url + "?composer");
    page.setDefaultTimeout(7000);
    await input.click();
    await page.keyboard.insertText("hi");
    await send.click();
    await wait("open");
    await wait("receipt");
    await release("open");
    await page.waitForFunction(() => window.composerProbe.events.includes("meter-A"));
    await project();
    await release("receipt");
    await stop.waitFor();
    await page.evaluate(() => window.composerProbe.complete());
    await page.locator('[data-testid="composer-model-trigger"]:visible:enabled').first().waitFor();
    await input.click();
    await page.keyboard.insertText("alpha bravo charlie");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.insertText("second row");
    const draft = "alpha bravo charlie\nsecond row";
    const surface = page.locator(".composer-surface:visible").filter({ has: input });
    await surface.screenshot({ path: join(evidence, "pointer-light.png") });
    await page.evaluate(() => window.navigationFixture.switchTheme(true));
    await page.waitForFunction(() => document.documentElement.classList.contains("dark"));
    await surface.screenshot({ path: join(evidence, "pointer-dark.png") });
    await page.evaluate(() => window.navigationFixture.switchTheme(false));
    const points = await input.evaluate((el) => {
      const external = document.createElement("input");
      external.id = "external";
      external.style.cssText = "position:fixed;top:60px;left:30px;z-index:1000";
      document.body.append(external);
      const probe = window.composerProbe;
      probe.clicks = [];
      probe.actionClicks = [];
      probe.contexts = 0;
      probe.composition = [];
      for (const kind of ["compositionstart", "compositionend"])
        el.addEventListener(kind, () => probe.composition.push(kind));
      const card = el.closest(".composer-surface");
      document.addEventListener(
        "click",
        (e) => {
          const button = e.target.closest("button");
          if (button && card.contains(button)) {
            probe.clicks.push(button.ariaLabel);
            if (button.dataset.actionMode)
              probe.actionClicks.push({
                mode: button.dataset.actionMode,
                time: e.timeStamp,
                detail: e.detail,
              });
          }
        },
        true,
      );
      el.addEventListener("contextmenu", () => probe.contexts++);
      const band = el.closest(".composer-editor").getBoundingClientRect();
      const line = el.querySelector("p").getBoundingClientRect();
      const word = el.querySelector("span").firstChild;
      const range = document.createRange();
      range.setStart(word, 6);
      range.setEnd(word, 11);
      const r = range.getBoundingClientRect();
      const gap = card.querySelector("[data-composer-leading-actions]").getBoundingClientRect();
      const rect = card.getBoundingClientRect();
      const button = card.querySelector('[type="submit"]').getBoundingClientRect();
      return {
        grid: [band.top + 4, band.top + band.height / 2, band.bottom - 4].flatMap((y) =>
          [band.left + 4, band.left + band.width / 2, band.right - 4].map((x) => [x, y]),
        ),
        left: [band.left + 4, line.top + 10],
        right: [band.right - 4, line.bottom - 10],
        top: [band.left + 53, band.top - 6],
        bottom: [band.left + 72, band.bottom - 3],
        word: [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)],
        gap: [gap.right - 5, gap.top + gap.height / 2],
        button: [button.left + button.width / 2, button.top + button.height / 2],
        border: [rect.right - 1, rect.bottom - 2 - rect.height / 2],
        transcript: [r.left, rect.top - 60],
      };
    });
    const outside = page.locator("#external");
    const archive = async (value) => {
      await page.evaluate((value) => window.composerProbe.archive(value), value);
      await page.waitForFunction(
        (editable) =>
          document.querySelector('[data-testid="chat-input"]')?.isContentEditable === editable,
        !value,
      );
    };
    await input.focus();
    await archive(true);
    await archive(false);
    assert.ok(
      await input.evaluate(
        (el) => document.activeElement === el && el.contains(getSelection().anchorNode),
      ),
    );
    await archive(true);
    await outside.click();
    await archive(false);
    assert.ok(await outside.evaluate((el) => document.activeElement === el));
    const select = async () => {
      await page.mouse.dblclick(...points.word);
      assert.deepEqual(await state(), [true, "bravo", 6, 11, draft]);
    };
    for (const end of ["border", "button", "transcript"]) {
      await page.mouse.click(points.word[0] + 58, points.word[1]);
      await page.mouse.move(...points.word);
      await page.mouse.down();
      await page.mouse.move(points.word[0] + (end === "transcript" ? -25 : 25), points.word[1], {
        steps: 2,
      });
      await page.mouse.move(...points[end], { steps: 10 });
      const selected = await state();
      await page.mouse.up();

      assert.ok(selected[1].length, end);
      assert.equal(selected[1].includes("second row"), end !== "transcript", end);
      assert.deepEqual(await state(), selected, end);
      result[end] = selected[1];
    }
    assert.deepEqual(await page.evaluate(() => window.composerProbe.clicks), []);
    await select();
    await page.mouse.click(...points.word, { clickCount: 3 });
    assert.match((await state())[1], /alpha bravo charlie/);
    await select();
    await page.mouse.click(...points.word, { button: "right" });
    assert.equal(await page.evaluate(() => window.composerProbe.contexts), 1);
    assert.equal((await state())[1], "bravo");
    await select();
    const beforeGap = await state();
    assert.equal(beforeGap[0], true);
    await page.mouse.click(...points.gap);
    assert.deepEqual(
      await state(),
      beforeGap,
      "Toolbar whitespace must preserve selection and focus",
    );
    await outside.click();
    await page.mouse.click(...points.gap);
    assert.equal((await state())[0], false);
    for (const point of points.grid) {
      await outside.click();
      assert.equal((await state())[0], false);
      assert.equal(
        await page.evaluate(
          ([x, y]) => getComputedStyle(document.elementFromPoint(x, y)).cursor,
          point,
        ),
        "text",
        String(point),
      );
      await page.mouse.click(...point);
      assert.equal((await state())[0], true, String(point));
    }
    for (const key of ["left", "right", "top", "bottom"]) {
      await select();
      await outside.click();
      await page.mouse.click(...points[key]);
      result[key] = await state();
      const cursor = await page.evaluate(
        ([x, y]) => getComputedStyle(document.elementFromPoint(x, y)).cursor,
        points[key],
      );

      assert.equal(cursor, "text", key);
      assert.deepEqual(
        result[key],
        key === "left"
          ? [true, "", 0, 0, draft]
          : key === "right"
            ? [true, "", 10, 10, draft]
            : [true, "bravo", 6, 11, draft],
        key,
      );
    }
    await outside.click();
    await page.mouse.click(...points.top, { button: "right" });
    assert.equal((await state())[0], false);
    await page.mouse.move(...points.top);
    await page.mouse.down();
    await page.mouse.move(points.top[0] + 36, points.top[1]);
    await page.mouse.move(...points.top);
    await page.mouse.up();
    assert.equal((await state())[0], false);
    for (const [trigger, panel] of [
      [model, page.locator(".composer-model-menu")],
      [plus, page.getByTestId("composer-catalog")],
    ]) {
      for (const close of ["escape", "outside", "choose"]) {
        await select();
        await trigger.click();
        await panel.waitFor();
        if (close === "outside") await outside.click();
        else if (close === "escape") await page.keyboard.press("Escape");
        else if (trigger === model)
          await panel.locator('[data-model-value="test/short-model"]').getByRole("radio").click();
        else {
          const chooser = page.waitForEvent("filechooser");
          await panel.getByText("上传文件", { exact: true }).click();
          await (await chooser).setFiles([]);
        }
        await panel.waitFor({ state: "detached" });
        if (trigger === model && close === "choose")
          assert.equal(await model.textContent(), "short-model");
        if (close === "outside")
          assert.ok(await outside.evaluate((el) => document.activeElement === el));
        else {
          await page.waitForFunction(() => document.activeElement?.dataset.testid === "chat-input");
          assert.deepEqual(await state(), [true, "bravo", 6, 11, draft], close);
        }
      }
    }
    await select();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text: "中文", selectionStart: 2, selectionEnd: 2 });
    const composing = await state();
    // 候选确认只派发按键，不注入额外的换行字符。
    await input.evaluate((el) =>
      el.addEventListener(
        "keydown",
        (e) => (window.composerProbe.imeKey = [e.key, e.isComposing]),
        { once: true },
      ),
    );
    for (const type of ["rawKeyDown", "keyUp"])
      await cdp.send("Input.dispatchKeyEvent", {
        type,
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
      });
    assert.deepEqual(await page.evaluate(() => window.composerProbe.imeKey), ["Enter", true]);
    assert.deepEqual(await state(), composing);
    assert.deepEqual(await page.evaluate(() => window.composerProbe.composition), [
      "compositionstart",
    ]);
    assert.deepEqual(
      await page.evaluate(() =>
        window.composerProbe.events.filter((n) => ["send", "enqueue", "steer"].includes(n)),
      ),
      ["send"],
    );
    for (const key of ["top", "bottom", "left", "right"]) {
      await page.mouse.click(...points[key]);
      assert.deepEqual(await state(), composing, key);
    }
    await cdp.send("Input.insertText", { text: "中文" });
    assert.equal(await input.innerText(), draft.replace("bravo", "中文"));
    assert.deepEqual(await page.evaluate(() => window.composerProbe.composition), [
      "compositionstart",
      "compositionend",
    ]);
    const transfer = await page.evaluateHandle(() => {
      const data = new DataTransfer();
      data.items.add(new File(["hello"], "pointer.txt", { type: "text/plain" }));
      return data;
    });
    for (const last of ["dragend", "drop"]) {
      await input.dispatchEvent("dragover", { dataTransfer: transfer });
      await page.locator(".composer-surface[data-dragging]").waitFor();
      await input.dispatchEvent(last, { dataTransfer: transfer });
      await page.locator(".composer-surface[data-dragging]").waitFor({ state: "detached" });
      const remove = page.getByRole("button", { name: "移除附件 pointer.txt" });
      if (last === "drop") await remove.click();
      else assert.equal(await remove.count(), 0);
    }
    await input.fill("row\n".repeat(60));
    const viewport = page.locator(".composer-editor:visible").filter({ has: input });
    await viewport.hover();
    for (const delta of [-360, 360]) {
      const start = await viewport.evaluate((el, delta) => {
        el.scrollTop = delta < 0 ? 0 : el.scrollHeight;
        window.composerProbe.wheel = false;
        el.addEventListener("wheel", () => (window.composerProbe.wheel = true), { once: true });
        return [
          el.clientHeight,
          el.scrollHeight,
          el.scrollTop,
          document.querySelector(".messages").scrollTop,
          window.scrollY,
        ];
      }, delta);
      assert.ok(start[1] > start[0]);
      await page.mouse.wheel(0, delta);
      await page.waitForFunction(() => window.composerProbe.wheel);
      const end = await evaluateFrames(viewport, async (el) => {
        await new Promise(requestAnimationFrame);
        return [el.scrollTop, document.querySelector(".messages").scrollTop, window.scrollY];
      });
      assert.deepEqual(end, start.slice(2));
    }
    await input.fill("hi");
    const actions = () =>
      page.evaluate(() => window.composerProbe.events.filter((n) => ["send", "stop"].includes(n)));
    assert.deepEqual(await actions(), ["send"]);
    const box = await send.boundingBox();
    const center = [box.x + box.width / 2, box.y + box.height / 2];
    await page.mouse.click(...center);
    await wait("receipt");
    await project();
    await stop.waitFor();
    assert.equal(
      await page.evaluate(
        ([x, y]) => document.elementFromPoint(x, y).closest("button")?.dataset.actionMode,
        center,
      ),
      "stop",
    );
    // click({ clickCount: 2 }) 会再发送两击，这里只补真实双击的第二次按下与松开。
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    assert.equal(await stop.isEnabled(), true);
    assert.deepEqual(await page.evaluate(() => window.composerProbe.clicks.slice(-2)), [
      "发送",
      "暂停执行",
    ]);
    assert.deepEqual(await actions(), ["send", "send"]);
    await release("receipt");
    await stop.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.composerProbe.events.includes("stop"));
    assert.deepEqual(await actions(), ["send", "send", "stop"]);
    // 两次独立发送，防止第一击消耗 guard 后，长间隔用例无条件通过。
    for (const delay of [150, 400]) {
      await page.evaluate(() => window.composerProbe.complete());
      await send.waitFor();
      await input.fill("hi");
      const previous = await actions();
      const box = await send.boundingBox();
      const x = Math.round(box.x + box.width / 2),
        y = Math.round(box.y + box.height / 2);
      // CDP 事件时间戳排除调度和回执耗时。两个节点各自收到 detail=1 的真实指针事件。
      const start = Date.now() / 1000;
      const click = async (timestamp) => {
        for (const type of ["mousePressed", "mouseReleased"])
          await cdp.send("Input.dispatchMouseEvent", {
            type,
            x,
            y,
            button: "left",
            clickCount: 1,
            timestamp,
          });
      };
      await click(start);
      await wait("receipt");
      await project();
      await release("receipt");
      await stop.waitFor();
      assert.equal(
        await page.evaluate(
          ([x, y]) => document.elementFromPoint(x, y).closest("button")?.dataset.actionMode,
          [x, y],
        ),
        "stop",
      );
      await click(start + delay / 1000);
      const pair = await page.evaluate(() => window.composerProbe.actionClicks.slice(-2));
      assert.deepEqual(
        pair.map((c) => [c.mode, c.detail]),
        [
          ["send", 1],
          ["stop", 1],
        ],
      );
      assert.ok(Math.abs(pair[1].time - pair[0].time - delay) < 2, JSON.stringify(pair));
      if (delay === 150) {
        assert.equal(await stop.isEnabled(), true);
        assert.deepEqual(await actions(), [...previous, "send"]);
      } else {
        await page.waitForFunction(
          () => window.composerProbe.events.filter((n) => n === "stop").length === 2,
        );
        assert.deepEqual(await actions(), [...previous, "send", "stop"]);
      }
    }
    assert.deepEqual(errors, []);
    return result;
  } finally {
    await page.close();
  }
}
