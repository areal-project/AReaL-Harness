import assert from "node:assert/strict";

export async function checkColdPanels(browser, url, evidence) {
  const page = await browser.newPage({ viewport: { width: 920, height: 850 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const reports = [];
  try {
    await page.goto(url + "?panels");
    await page.locator("[data-panel]").waitFor();
    await page.evaluate(() => window.selectMain("home"));
    const event = (name) => page.waitForFunction((name) => window.coldEvents.includes(name), name);
    const input = page.getByTestId("side-chat-input");
    for (const id of ["run", "v2", "agent", "v2", "cancel", "v1", "v2"]) {
      await page.evaluate((id) => {
        const probe = (window.panelProbe = { frames: 0, bad: [], running: true });
        window.selectPanel(id);
        const sample = () => {
          if (!probe.running) return;
          const pane = document.querySelector("[data-panel]");
          const body = pane?.innerText ?? "";
          if (pane?.dataset.panel === id) {
            probe.frames++;
            if (
              /正在启动|正在读取|正在恢复侧边|正在确认这个侧边|连接中断|Starting|Waking|Restoring Side|Loading Side/.test(
                body,
              ) ||
              pane.querySelector(
                "[role=progressbar],.animate-spin,.composer-skeleton,.conversation-loading",
              ) ||
              [...body.matchAll(/History (\w+)/g)].some((m) => m[1] !== id)
            )
              probe.bad.push(body.slice(0, 180));
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      }, id);
      await page
        .getByText("History " + id, { exact: true })
        .first()
        .waitFor();
      if (id === "v1")
        assert.ok(await page.locator(".side-chat-toolbar button").first().isDisabled());
      const events = await page.evaluate(() => window.coldEvents);
      const sending =
        id === "v1" ||
        id === "cancel" ||
        (id === "v2" && reports.some((r) => r.id === "agent") && !events.includes("ready:cold"));
      if (!reports.some((r) => r.id === "agent"))
        assert.ok(!events.some((v) => v.startsWith("project.activate")));
      await page.screenshot({ path: evidence + "/panel-" + id + ".png" });
      if (sending) {
        const project = id === "v1" ? "early" : id === "cancel" ? "rapid" : "cold";
        await input.fill("侧栏发送" + id);
        await page.getByTestId("side-chat-send").waitFor();
        await input.press("Enter");
        await input.press("Enter");
        await event("project.activate:" + project);
        if (id !== "v1") await page.getByTestId("pending-message").waitFor();
        await page.evaluate((id) => window.selectMain("other-" + id), id);
        if (id === "cancel") {
          await page
            .getByTestId("pending-message")
            .getByRole("button", { name: "取消", exact: true })
            .click();
          await page.getByTestId("pending-message").waitFor({ state: "hidden" });
          assert.match(await input.innerText(), /侧栏发送cancel/);
        } else {
          await event("sent:" + project + ":" + id + ":live");
          await page.waitForFunction(
            () => !document.querySelector('[data-testid="side-chat-input"]')?.innerText?.trim(),
          );
        }
        await event("watch:" + project + ":" + id + ":live");
        assert.equal(await page.getByText("History " + id, { exact: true }).count(), 1);
      }
      const report = await page.evaluate(() => {
        window.panelProbe.running = false;
        return window.panelProbe;
      });
      assert.ok(report.frames > 0);
      assert.deepEqual(report.bad.slice(0, 2), []);
      reports.push({ id, frames: report.frames, bad: report.bad.length });
    }
    const events = await page.evaluate(() => window.coldEvents);
    for (const entry of ["cold:v2", "cold:agent", "cold:run", "early:v1", "rapid:cancel"])
      assert.ok(events.includes("watch:" + entry + ":disk"), entry);
    assert.deepEqual(
      events.filter((e) => e.startsWith("session.send:")),
      ["session.send:cold", "session.send:early"],
    );
    assert.deepEqual(
      events.filter((e) => e.startsWith("project.activate:")),
      ["project.activate:cold", "project.activate:rapid", "project.activate:early"],
    );
    assert.deepEqual(
      events.filter((e) => e.startsWith("session.open:")),
      [
        "session.open:home",
        "session.open:other-v2",
        "session.open:other-cancel",
        "session.open:other-v1",
      ],
    );
    assert.deepEqual(errors, []);
    return { reports, events };
  } catch (error) {
    await page.screenshot({ path: evidence + "/panel-error.png" });
    console.error(
      "Panel evidence",
      evidence,
      errors.slice(0, 4),
      await page.evaluate(() => [
        document.body.innerText.slice(0, 330),
        window.coldEvents?.slice(-30),
      ]),
    );
    throw error;
  } finally {
    await page.close();
  }
}
