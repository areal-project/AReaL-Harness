"use strict";
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { ModeBSidecar } = require("../dist/index.cjs");
const { BrowserTools } = require("../dist/modeBTools.cjs");
const { Pages } = require("../dist/modeBPages.cjs");
const { NetworkPolicy } = require("../dist/modeBPolicy.cjs");

async function withPage(run) {
  const executablePath =
    process.platform === "linux" && require("node:fs").existsSync("/usr/bin/google-chrome")
      ? "/usr/bin/google-chrome"
      : undefined;
  const side = await ModeBSidecar.launch({ headless: true, executablePath });
  const pageId = randomUUID(),
    page = side.page;
  const pages = new Pages(page.context(), new NetworkPolicy(async () => [1]));
  const tab = { side, generation: 1, loading: false };
  pages.tabs.set(pageId, tab);
  const tools = new BrowserTools(side);
  const fence = {
    page: { pageId, target: { threadId: randomUUID() } },
    pageGeneration: 1,
    documentGeneration: 1,
    controlEpoch: 1,
  };
  const navigate = async (url) => {
    await pages.command(pageId, { op: "navigate", url });
    fence.documentGeneration++;
  };
  async function execute(operation, params = {}) {
    const args = { operation, parameters: { pageId, ...params } };
    const invoke = (method, approval) =>
      tools.dispatch(
        method,
        { arguments: args, browserApproval: approval },
        { ...fence },
        () => side.snapshot().owner === "agent",
        navigate,
      );
    const plan = await invoke("areal/browser/prepare");
    assert(plan.fingerprint);
    const result = await invoke("item/tool/call", { plan });
    assert.equal(result.success, true, result.contentItems?.[0]?.text);
    return JSON.parse(result.contentItems[0].text);
  }
  try {
    await pages.resize(tab, { width: 640, height: 480, scale: 1 });
    return await run({ page, side, pages, pageId, execute, tab });
  } finally {
    await side.closePage();
  }
}

const inline = () =>
  withPage(async ({ page, execute, side }) => {
    let html;
    await page.route("https://inline.example/**", (route) =>
      route.fulfill({ contentType: "text/html", body: html }),
    );
    for (const kind of ["block", "wrapped", "first-covered", "all-covered"]) {
      const wrapped = kind !== "block";
      html = `<!doctype html><style>
      body { font: 16px monospace; line-height: 20px; }
      #container { width: 200px; }
      #target { ${wrapped ? "" : "display: block; width: 120px; height: 30px;"} }
      </style><div id="container">${wrapped ? "prefix-prefix-" : ""}<a id="target" href="#details">Alpha beta</a></div>
      <script>window.clicks=0;document.querySelector('#target').onclick=event=>{event.preventDefault();window.clicks++};</script>`;
      await page.goto("https://inline.example/" + kind);
      const geometry = await page.evaluate(`(() => {
      const element = document.querySelector('#target');
      const box = element.getBoundingClientRect();
      const fragments = Array.from(element.getClientRects(), rect => ({
        left: rect.left, top: rect.top, width: rect.width, height: rect.height
      }));
      return { fragments, centerHitsTarget:
        document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === element };
    })()`);
      assert.equal(geometry.fragments.length, wrapped ? 2 : 1);
      assert.equal(geometry.centerHitsTarget, !wrapped);
      if (kind.endsWith("covered"))
        await page.evaluate(`(() => {
        const fragments = document.querySelector('#target').getClientRects();
        for (const rect of Array.from(fragments).slice(0, ${kind === "first-covered" ? 1 : 2})) {
          const cover = document.createElement('div');
          Object.assign(cover.style, { position: 'fixed', left: rect.left+'px', top: rect.top+'px',
            width: rect.width+'px', height: rect.height+'px', zIndex: '1000', background: 'gray' });
          document.body.append(cover);
        }
      })()`);

      const observed = await execute("observe");
      const ref = observed.nodes.find((n) => n.role === "link").ref;
      let inputs = 0;
      const mouse = page.mouse,
        click = mouse.click.bind(mouse);
      mouse.click = (...args) => {
        inputs++;
        return click(...args);
      };
      const act = () =>
        execute("act", { snapshotId: observed.observationId, action: { kind: "click", ref } });
      if (kind === "all-covered") await assert.rejects(act, /target_unavailable/);
      else assert.equal((await act()).dispatch, "confirmed");
      const expected = Number(kind !== "all-covered");
      assert.equal(inputs, expected);
      assert.equal(await page.evaluate(() => window.clicks), expected);
      mouse.click = click;
      assert.equal(side.snapshot().owner, "agent");
      console.log("PASS", kind, expected);
    }
  });
const recovery = async () => {
  const requests = [];
  const server = createServer((req, res) => {
    const url = req.url;
    if (url === "/favicon.ico") {
      res.writeHead(204).end();
      return;
    }
    requests.push(url);
    assert.equal(req.method, "GET");
    server.emit("fact", url);
    if (url.startsWith("/never") || url.startsWith("/image")) return;
    if (url === "/redirect") return res.writeHead(302, { location: "/document/redirect" }).end();
    const id = url.split("/").pop();
    res.setHeader("content-type", "text/html");
    res.end(
      `<title>${id}</title><style>body{background:rgb(30,180,80)}</style><label>Draft<input id="draft"></label><button onclick="this.textContent='Clicks '+(++window.clicks)">Run action</button><img src="/image/${id}"><script>window.clicks=0</script>`,
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  try {
    for (const id of ["committed", "redirect", "uncommitted-takeover", "uncommitted-timeout"]) {
      requests.length = 0;
      await withPage(async ({ page, execute, pages, pageId, side, tab }) => {
        const pending = id.startsWith("uncommitted");
        const route = pending
          ? "/never/" + id
          : id === "redirect"
            ? "/redirect"
            : "/document/" + id;
        const fact = once(server, "fact", { signal: AbortSignal.timeout(10000) });
        const start = performance.now();
        const navigation = execute("navigate", { url: origin + route });
        assert.equal((await fact)[0], route);
        if (pending) {
          const rejected = assert.rejects(navigation, /NAVIGATION_FAILED|ERR_ABORTED/);
          if (id.endsWith("takeover")) {
            await side.userTakeover();
            await pages.command(pageId, { op: "stop" });
          }
          await rejected;
          if (id.endsWith("timeout")) {
            assert(performance.now() - start >= 5800);
            await side.userTakeover();
          }
          assert.equal(tab.loading, false);
          assert.equal(page.url(), "about:blank");
          assert.equal(side.snapshot().owner, "human");
          await assert.rejects(execute("observe"), /plan_stale/);
          assert.deepEqual(requests, [route]);
        } else {
          await navigation;
          await page.waitForLoadState("domcontentloaded");
          assert.equal(page.url(), origin + "/document/" + id);
          assert.equal(await page.title(), id);
          assert.equal(await page.evaluate(() => document.readyState), "interactive");
          const initial = await execute("observe");
          const target = initial.nodes.find((n) => n.role === "button");
          assert(target?.ref);
          await page.locator("#draft").fill("Recovery truth");
          assert.equal((await side.captureFrame("png")).code, "capture_blocked");
          await execute("act", {
            snapshotId: initial.observationId,
            action: { kind: "click", ref: target.ref },
          });
          assert.deepEqual(await page.evaluate(() => [draft.value, window.clicks]), [
            "Recovery truth",
            1,
          ]);
          await page.locator("#draft").evaluate((e) => e.remove());
          const image = await side.captureFrame("png");
          assert(image.ok);
          const bytes = image.buffer;
          assert.equal(bytes.readUInt32BE(16), 640);
          assert.equal(bytes.readUInt32BE(20), 480);
          const color = await page.evaluate(async (b) => {
            const image = new Image();
            image.src = "data:image/png;base64," + b;
            await image.decode();
            const ctx = document.createElement("canvas").getContext("2d");
            ctx.drawImage(image, -500, -400);
            return [...ctx.getImageData(0, 0, 1, 1).data];
          }, bytes.toString("base64"));
          bytes.fill(0);
          assert.deepEqual(color, [30, 180, 80, 255]);
          assert.equal(await page.evaluate(() => document.images[0].complete), false);
          assert.deepEqual(requests, [
            ...(id === "redirect" ? ["/redirect"] : []),
            "/document/" + id,
            "/image/" + id,
          ]);
        }
        console.log("PASS", id, requests);
      });
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
};

const { test } = require("node:test");
test("inline", inline);
test("recovery", recovery);
