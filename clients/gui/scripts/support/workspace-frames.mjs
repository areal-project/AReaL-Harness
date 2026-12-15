import assert from "node:assert/strict";

// 共享运行器会偶尔漏帧。只拦截半秒冻结，不把帧率当性能基准。
export function checkFrames(frames, kind, baseline) {
  assert.ok(frames.length >= 3, "Missing transition samples");
  const first = frames[0];
  const last = frames.at(-1);
  const intervals = [];
  const route = kind === "route";
  const toggle = kind === "toggle";
  const target = route ? frames.find((f) => f.id === baseline.id) : first;
  assert.ok(target, "Missing destination");
  for (const [i, f] of frames.entries()) {
    const label = kind + " frame " + i + " " + JSON.stringify(f);
    if (i) {
      const dt = f.time - frames[i - 1].time;
      assert.ok(dt > 0 && dt < 500, "Frame interval " + dt + "ms " + label);
      intervals.push(dt);
    }
    assert.ok(f.active.length <= 1, "Multiple active rows " + label);
    if (kind === "rapid") continue;
    assert.ok(Math.abs(f.gap) <= 1, "Panel seam " + label);
    if (route) {
      assert.ok(!f.lock && !f.animations, "Route motion " + label);
      if (f.time < target.time) continue;
      assert.equal(f.id, baseline.id, label);
      assert.ok(
        Math.abs(f.width - baseline.width) <= 1 && Math.abs(f.column - baseline.column) <= 1,
        "Route width " + label,
      );
      assert.ok(Math.abs(f.scroll - baseline.scroll) <= 4, "Scroll restore " + label);
    }
    assert.equal(f.anchor, baseline.anchor, "Anchor identity " + label);
    assert.ok(Math.abs(f.top - baseline.top) <= (route ? 1 : 2), "Anchor drift " + label);
    if (toggle) {
      assert.deepEqual(f.sidebar, first.sidebar, "Sidebar drift " + label);
      for (const key of ["left", "column", "width"]) {
        const direction = Math.sign(last[key] - first[key]);
        if (i)
          assert.ok((f[key] - frames[i - 1][key]) * direction >= -0.5, "Reverse motion " + label);
      }
    }
  }
  if (toggle) {
    assert.ok((first.width - 820) * (last.width - 820) < 0, "Missing breakpoint crossing");
    assert.ok(
      frames.some((f) => f.animations),
      "Missing motion",
    );
  }
  assert.deepEqual(last.active, [last.id]);
  return intervals;
}

// 切换会话的两次布局提交都不得锁宽或启动面板动画，即使两边的面板开关不同。
export function observePanelLocks() {
  const surface = document.querySelector(".work-surface");
  window.panelLocks = [];
  new MutationObserver((records) => {
    for (const record of records) {
      if (record.attributeName === "data-panel-transition" || record.oldValue?.includes("flex:"))
        window.panelLocks.push(record.attributeName);
    }
  }).observe(surface, {
    attributes: true,
    attributeOldValue: true,
    attributeFilter: ["style", "data-panel-transition"],
  });
}

function startSampling() {
  const frames = [];
  let raf;
  function read() {
    const surface = document.querySelector(".work-surface");
    const pane = document.querySelector(".workspace-side-panel").getBoundingClientRect();
    const rect = surface.getBoundingClientRect();
    const column = surface.querySelector(".message-column")?.getBoundingClientRect();
    const nav = document.querySelector(".sidebar").getBoundingClientRect();
    const reader = surface.querySelector(".messages");
    const y = reader?.getBoundingClientRect().top;
    const anchor = [...surface.querySelectorAll(".messages p")].find(
      (p) => p.getBoundingClientRect().bottom > y,
    );
    return {
      time: performance.now(),
      id: anchor?.textContent.split(" ")[1],
      active: [...document.querySelectorAll('.sidebar .navigation-task-row[aria-current="page"]')]
        .filter((el) => el.getClientRects().length)
        .map((el) => el.dataset.threadId),
      anchor: anchor?.textContent.split(".")[0],
      top: anchor && anchor.getBoundingClientRect().top - y,
      scroll: reader?.scrollTop,
      width: rect.width,
      column: column?.width,
      left: column?.left,
      gap: pane.width
        ? pane.left - rect.right
        : surface.parentElement.getBoundingClientRect().right - rect.right,
      sidebar: [nav.left, nav.width],
      lock: !!surface.style.flex || surface.hasAttribute("data-panel-transition"),
      animations: document
        .getAnimations()
        .filter(
          (a) =>
            a.id === "panel-motion" ||
            a.effect.target === surface ||
            a.effect.target.matches(".message-column, .composer-dock, .workspace-side-panel"),
        ).length,
    };
  }
  function sample() {
    frames.push(read());
    raf = requestAnimationFrame(sample);
  }
  // rAF 早于布局和应用的 ResizeObserver 校正，绘制前仅更新本帧阅读位置，保留原始选中态、时间及动画证据。
  const observer = new ResizeObserver(() => {
    const f = frames.at(-1);
    if (f) {
      const { anchor, top, scroll } = read();
      Object.assign(f, { anchor, top, scroll });
    }
  });
  observer.observe(document.querySelector(".message-column"));
  window.stopSampling = () => {
    observer.disconnect();
    cancelAnimationFrame(raf);
    return frames;
  };
  return new Promise((resolve) =>
    requestAnimationFrame(() => {
      sample();
      resolve(frames[0]);
    }),
  );
}

export async function checkWorkspaceFrames(page) {
  const intervals = [];
  const select = (id) =>
    page
      .getByTestId("task-item-" + id)
      .first()
      .click();
  const ready = (id) =>
    page
      .locator(".messages p")
      .first()
      .filter({ hasText: "Session " + id })
      .waitFor();
  const settle = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
  const toggle = () => page.keyboard.press("Control+Shift+g");
  const finish = async (kind, baseline) => {
    await settle();
    const frames = await page.evaluate(() => window.stopSampling());
    intervals.push(...checkFrames(frames, kind, baseline));
    return frames;
  };
  const remember = async (id) => {
    await select(id);
    await ready(id);
    if (id === "B") {
      await toggle();
      await page.locator('.workspace-side-panel[data-open="true"]').waitFor();
      await page.locator(".work-surface:not([data-panel-transition])").waitFor();
    }
    await settle();
    await page
      .locator(".messages")
      .evaluate(
        (el) =>
          (el.scrollTop +=
            el.querySelectorAll("p")[13].getBoundingClientRect().top -
            el.getBoundingClientRect().top +
            4),
      );
    await settle();
    const baseline = await page.evaluate(startSampling);
    await page.evaluate(() => window.stopSampling());
    assert.ok(baseline.scroll > 0 && baseline.id === id);
    return baseline;
  };
  const wide = await remember("C");
  const narrow = await remember("B");
  assert.ok(wide.width > 820 && narrow.width < 820);
  await page.evaluate(observePanelLocks);
  for (const baseline of [wide, narrow]) {
    await page.evaluate(startSampling);
    await select(baseline.id);
    await ready(baseline.id);
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 350)));
    await finish("route", baseline);
    assert.deepEqual(await page.evaluate(() => window.panelLocks), [], baseline.id);
  }

  for (const open of [false, true, false]) {
    const before = await page.evaluate(startSampling);
    if (open) await toggle();
    else await page.getByRole("button", { name: "关闭面板", exact: true }).click();
    await page.locator(`.workspace-side-panel[data-open="${open}"]`).waitFor({ state: "attached" });
    await page.locator(".work-surface:not([data-panel-transition])").waitFor();
    await finish("toggle", before);
  }
  const before = await page.evaluate(startSampling);
  for (const width of [1240, 920, 780, 1080, 1320]) {
    await page.setViewportSize({ width, height: 850 });
    await settle();
  }
  const resize = await finish("resize", before);
  assert.ok(resize.some((f) => f.width < 820) && resize.some((f) => f.width > 820));
  await page.evaluate(startSampling);
  await select("D");
  await ready("D");
  await settle();
  for (const id of ["C", "B", "D", "C", "B", "C"]) await select(id);
  await ready("C");
  await page.waitForFunction(
    () => window.composerProbe.events.filter((name) => name === "D-live").length >= 2,
  );
  const rapid = await finish("rapid");
  assert.deepEqual(rapid.at(-1).active, ["C"]);
  for (const id of ["B", "C", "D"])
    assert.ok(
      rapid.some((f) => f.active.includes(id)),
      "Missing selection " + id,
    );
  intervals.sort((a, b) => a - b);
  const percentile = (p) => Number(intervals[Math.ceil(intervals.length * p) - 1].toFixed(1));
  return {
    samples: intervals.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: percentile(1),
  };
}
