const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { ModeBSidecar } = require("../dist/index.cjs");
const { annotation } = require("../dist/features/annotation.cjs");

module.exports = async function ({ headed = false } = {}) {
  assert(annotation.enabled);
  const side = await ModeBSidecar.launch({
    headless: !headed,
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  });
  const { page } = side;

  let capture, selection, trialId, revision;
  const ctx = {
    pages: { tabs: new Map([["tab", { side }]]) },
    pageId: "tab",
    window: side.input,
    grants: new Map(),
    captureGranted: true,
    side: { devtoolsActive: async () => false },
    capture: async (id) => (id === capture?.id ? capture : undefined),
    selection: async (id) => (id === selection?.id ? selection : undefined),
    resetCapture(id) {
      if (id !== capture?.id) return false;
      capture = selection = undefined;
      return true;
    },
    png: () => side.pixels("png"),
  };
  const seen = new Set();
  const call = async (op, args = {}) => {
    const query = op === "styleTrialState";
    const params = {
      op,
      ...(query
        ? { trialId }
        : op === "beginStyleTrial" || op === "endRegion"
          ? {}
          : { trialId, revision }),
      ...args,
    };
    const result = await annotation.handle({
      ...ctx,
      params,
      method: query ? "browser.annotation.query" : "browser.annotation.command",
    });
    if (result.confirmed && !result.rejected) {
      seen.add(op);
      trialId = result.trialId ?? trialId;
      revision = result.revision ?? revision;
    }
    return result;
  };
  const pick = async () => {
    const { cssLayoutViewport: view } = await side.input.send("Page.getLayoutMetrics");
    const point = { x: 40 + view.pageX, y: 40 + view.pageY };
    const hit = await side.hit(point.x, point.y);
    const { frameId } = await side.input.send("DOM.getNodeForLocation", point);
    capture = { id: randomUUID() };
    selection = { id: randomUUID(), point, hit, frameId, captureId: capture.id };
    return { captureId: capture.id, selectionId: selection.id };
  };
  const begin = async () => {
    const args = await pick();
    const reply = await call("beginStyleTrial", args);
    assert.equal(reply.revision, 1);
    assert(!capture && !selection);
    return reply;
  };
  const edit = (property, value) => call("applyStyleTrial", { property, value });
  const state = () => call("styleTrialState");
  const clear = async () => {
    assert.equal((await call("clearStyleTrial")).rejected, undefined);
    assert((await state()).rejected);
  };
  const content =
    '<style>body{margin:0;height:1800px}</style><div id="target" style="width:120px;height:80px;color:red!important;margin-left:3px">Example</div>';
  try {
    await page.setContent(content);
    assert((await call("beginStyleTrial", await pick())).rejected);
    await side.userTakeover();
    const old = await pick(),
      fresh = await pick();
    assert((await call("endRegion", old)).rejected);
    assert.equal(capture.id, fresh.captureId);
    assert((await call("endRegion", fresh)).confirmed);
    assert(!capture && !selection);
    assert((await call("beginStyleTrial", fresh)).rejected);
    const revoked = await pick();
    ctx.captureGranted = false;
    assert((await call("beginStyleTrial", revoked)).rejected);
    ctx.captureGranted = true;
    assert((await call("beginStyleTrial", revoked)).rejected);
    const stale = await pick();
    assert((await call("beginStyleTrial", { ...stale, selectionId: randomUUID() })).rejected);
    await page.evaluate(() => target.replaceWith(target.cloneNode(true)));
    assert((await call("beginStyleTrial", stale)).rejected);
    await begin();
    for (const [property, value] of [
      ["width", "url(https://invalid/)"],
      ["color", "expression(alert())"],
      ["position", "fixed"],
      ["font-family", "x; color: red"],
      ["text", "\0"],
      ["font-weight", "999"],
      ["padding", "-1px"],
    ])
      assert((await edit(property, value)).rejected);
    assert((await call("undoStyleTrial", { revision: 0 })).rejected);
    assert((await call("redoStyleTrial", { trialId: randomUUID() })).rejected);
    assert.equal((await edit("color", "#abc")).revision, 2);
    assert.equal((await edit("text", "Updated")).revision, 3);
    await call("undoStyleTrial");
    assert.equal(await page.textContent("#target"), "Example");
    assert((await state()).canRedo);
    await call("redoStyleTrial");
    assert.equal(await page.textContent("#target"), "Updated");
    await call("undoStyleTrial");
    await edit("padding", "4px");
    assert.equal((await state()).steps, 2);
    assert(!(await state()).canRedo);
    assert((await call("redoStyleTrial")).rejected);
    const png = await call("captureStyleTrialAfter");
    assert.equal(
      Buffer.from(png.bytes, "base64").subarray(0, 8).toString("hex"),
      "89504e470d0a1a0a",
    );
    await page.evaluate(() => document.body.append(document.createElement("input")));
    assert((await call("captureStyleTrialAfter")).blocked);
    await page.evaluate(() => {
      document.querySelector("input").remove();
      target.style.paddingLeft = "9px";
    });
    assert((await call("undoStyleTrial")).rejected);
    assert((await state()).stale);
    await clear();
    assert.deepEqual(
      await page.evaluate(() => [
        target.style.color,
        target.style.getPropertyPriority("color"),
        target.style.paddingLeft,
        target.style.paddingRight,
      ]),
      ["red", "important", "9px", ""],
    );
    await begin();
    for (let i = 1; i <= 20; i++)
      assert.equal((await edit("width", 100 + i + "px")).revision, i + 1);
    assert((await edit("width", "222px")).rejected);
    for (let i = 0; i < 20; i++) {
      await call("undoStyleTrial");
      await call("redoStyleTrial");
    }
    assert.equal((await state()).revision, 61);
    assert((await call("undoStyleTrial")).rejected);
    await clear();
    await begin();
    await edit("width", "155px");
    ctx.captureGranted = false;
    assert((await state()).stale);
    assert((await call("captureStyleTrialAfter")).rejected);
    ctx.captureGranted = true;
    await clear();
    assert.equal(await page.evaluate(() => target.style.width), "155px");
    for (const invalidate of [
      () => page.evaluate(() => scrollTo(0, 100)),
      () => page.setViewportSize({ width: 620, height: 380 }),
      () => page.evaluate(() => target.replaceWith(target.cloneNode(true))),
    ]) {
      await page.evaluate(() => scrollTo(0, 0));
      await begin();
      await invalidate();
      assert((await state()).stale);
      await clear();
    }
    await page.setContent(
      '<iframe style="border:0" srcdoc="<button style=width:100px;height:90px>Frame</button>"></iframe>',
    );
    await begin();
    assert.equal((await edit("text", "Nested")).revision, 2);
    assert.equal(await page.frames()[1].textContent("button"), "Nested");
    await clear();
    let cases = 0;
    let maxError = 0;
    for (const dpr of [1, 2])
      for (const zoom of [0.8, 1, 1.25, 1.5])
        for (const width of [360, 1280]) {
          await page.setViewportSize({ width, height: 720 });
          await side.input.send("Emulation.setDeviceMetricsOverride", {
            width,
            height: 720,
            deviceScaleFactor: dpr,
            mobile: false,
          });
          await page.setContent(
            `<body style="margin:0;height:1800px"><iframe style="position:absolute;left:7px;top:${410 / zoom}px;zoom:${zoom};border:0" srcdoc="<button style=width:100px;height:90px>Frame</button>"></iframe>`,
          );
          await page.evaluate(() => scrollTo(0, 400));
          assert(Math.abs((await page.evaluate(() => devicePixelRatio)) - dpr) < 0.001);
          const expected = await page.frameLocator("iframe").locator("button").boundingBox();
          assert(expected);
          const args = await pick();
          const { x, y, width: w, height: h } = selection.hit.rect;
          maxError = Math.max(
            maxError,
            Math.abs(x - expected.x),
            Math.abs(y - expected.y),
            Math.abs(w - expected.width),
            Math.abs(h - expected.height),
          );
          assert.equal((await call("beginStyleTrial", args)).revision, 1);
          assert.equal((await edit("text", "Scaled")).revision, 2);
          assert((await call("captureStyleTrialAfter")).bytes);
          assert.equal(await page.frames()[1].textContent("button"), "Scaled");
          await page.evaluate(() => scrollBy(0, 3));
          assert((await state()).stale);
          await clear();
          const png = await side.pixels("png");
          assert.equal(png.readUInt32BE(16), width);
          assert.equal(png.readUInt32BE(20), 720);
          png.fill(0);
          cases++;
        }
    assert.equal(cases, 16);
    assert(maxError <= 2);
    console.log(
      headed ? "headed" : "headless",
      "Chromium nested frame matrix",
      cases,
      "max CSS px",
      maxError,
    );
    assert.equal(seen.size, 8);
    console.log("annotation contracts passed", seen.size, "operations");
  } finally {
    await side.closePage();
  }
};
