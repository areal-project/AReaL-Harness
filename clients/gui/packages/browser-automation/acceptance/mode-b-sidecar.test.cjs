const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { ModeBSidecar, waitForCondition } = require("../dist/index.cjs");

function fixture(page) {
  return `<!doctype html><meta charset=utf-8><title>Page ${page}</title><style>
    button, #drag, a { position:absolute; left:0; width:120px; height:45px }
    button { top:0 } #drag { top:60px; touch-action:none } a { top:140px }
    output { position:absolute; left:200px }
  </style><button id="target">Click</button><div id="drag">Drag</div><a href="/b">Next</a>
  <output id="count">${page}:0</output><output id="events"></output><output id="trusted"></output><script>
    let clicks = 0;
    target.onclick = e => { count.textContent = '${page}:' + ++clicks; trusted.textContent = String(e.isTrusted) };
    drag.onpointerdown = e => {
      drag.setPointerCapture(e.pointerId);
      events.textContent = 'down:' + e.buttons;
    };
    drag.onpointermove = e => {
      if (drag.hasPointerCapture(e.pointerId) && e.buttons === 1) {
        drag.style.left = (e.clientX - 10) + 'px';
        events.textContent += ',move:' + drag.offsetLeft;
      }
    };
    drag.onpointerup = e => { events.textContent += ',up:' + e.buttons };
    drag.onlostpointercapture = () => { events.textContent += ',released' };
  </script>`;
}

function ownedPids(root) {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,pgid="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const found = new Set([root]);
  for (let previous = 0; found.size !== previous;) {
    previous = found.size;
    for (const [pid, parent, group] of rows) {
      if (group === root || found.has(parent)) found.add(pid);
    }
  }
  return [...found];
}

function exited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return true;
  }
}

function accepted(receipt) {
  assert.equal(receipt.ok, true, receipt.reason);
  return receipt;
}

function rejected(receipt, code) {
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, code);
}

async function run() {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(fixture(req.url === "/b" ? "B" : "A"));
  });
  let sidecar;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    sidecar = await ModeBSidecar.launch({
      url: `http://127.0.0.1:${server.address().port}/a`,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
      headless: true,
    });
    const prepare = (action) => accepted(sidecar.prepareAction(action)).planId;
    const execute = (id) => sidecar.executePreparedAction(id);
    const readAction = (selector) => ({ kind: "readText", selector, grantId: "doc" });
    const text = async (selector) => accepted(await execute(prepare(readAction(selector)))).text;
    const click = { kind: "click", x: 20, y: 20 };
    const wait = async (predicate) =>
      assert.equal(
        await waitForCondition(predicate, 5000, new AbortController().signal),
        "matched",
      );

    const png = accepted(await sidecar.captureFrame("png")).buffer;
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1280, 720]);
    const jpeg = accepted(await sidecar.captureFrame()).buffer;
    assert.equal(jpeg.subarray(0, 2).toString("hex"), "ffd8");
    console.log("PASS preview: captured 1280x720 PNG viewport and JPEG frame");

    rejected(sidecar.prepareAction(readAction("#count")), "grant_revoked");
    rejected(sidecar.prepareAction({ ...readAction("#count"), grantId: "" }), "grant_revoked");
    assert.equal(sidecar.grantDocument("doc"), true);
    const preempted = prepare(click);
    const delayed = prepare(click);
    await sidecar.userTakeover();
    assert.equal(sidecar.snapshot().owner, "human");
    rejected(await execute(preempted), "user_preempted");
    await sidecar.returnControlToAgent();
    assert.equal(sidecar.grantDocument("doc"), true);
    rejected(await execute(preempted), "plan_not_found");
    rejected(await execute(delayed), "plan_not_found");
    assert.equal(await text("#count"), "A:0");
    accepted(await execute(prepare(click)));
    assert.equal(await text("#count"), "A:1");
    assert.equal(await text("#trusted"), "true");
    console.log(
      "PASS 1 preemption: user_preempted, old approvals rejected after return, DOM A:0; fresh trusted click A:1",
    );

    accepted(await sidecar.beginDrag("mouse", { x: 10, y: 70 }));
    accepted(await sidecar.moveDrag({ x: 60, y: 80 }));
    assert.equal(await text("#events"), "down:1,move:50");
    assert.equal(sidecar.snapshot().drag.active, true);
    assert.equal(await sidecar.onWindowFocusLost(), true);
    assert.equal(await sidecar.onWindowFocusLost(), false);
    assert.equal(sidecar.snapshot().drag.active, false);
    assert.equal(sidecar.snapshot().drag.lastReleaseReason, "focus_lost");
    assert.equal(await text("#events"), "down:1,move:50,up:0,released");
    console.log(
      "PASS 2 focus loss: dragged element 50px, DOM pointerup buttons=0, pointer capture released, drag lock cleared",
    );

    const stale = prepare(click);
    const generation = sidecar.snapshot().identity.documentGeneration;
    const navigation = await execute(prepare({ kind: "click", x: 10, y: 150 }));
    if (!navigation.ok) rejected(navigation, "page_generation_stale");
    await wait(() => sidecar.snapshot().identity.documentGeneration > generation);
    rejected(await execute(stale), "plan_not_found");
    rejected(sidecar.prepareAction(readAction("#count")), "grant_revoked");
    assert.equal(sidecar.grantDocument("doc"), true);
    assert.equal(await text("#count"), "B:0");
    console.log(
      "PASS 3 navigation: real link A -> B advanced documentGeneration, plan_not_found, DOM B:0",
    );

    const approvedRead = prepare(readAction("#count"));
    const pids = ownedPids(sidecar.browserPid);
    assert.ok(pids.length > 1 && pids.every((pid) => !exited(pid)));
    const closing = sidecar.closePage();
    assert.deepEqual(sidecar.snapshot().activeGrantIds, []);
    assert.equal(sidecar.grantDocument("later"), false);
    rejected(sidecar.prepareAction(readAction("#count")), "page_closed");
    rejected(await execute(approvedRead), "page_closed");
    assert.deepEqual((await closing).revokedGrants, ["doc"]);
    assert.equal(sidecar.isPageClosed(), true);
    await wait(() => pids.every(exited) && ownedPids(sidecar.browserPid).length === 1);
    console.log(
      `PASS 4 close: grants revoked immediately, page_closed, page closed, ${pids.length}/${pids.length} tracked Chromium PIDs exited`,
    );
  } finally {
    try {
      await sidecar?.closePage();
    } finally {
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }
}

const { test } = require("node:test");
test("real Chromium preview, preemption, drag, navigation and process exit", run);
function scenario(name, check, headless = true) {
  test(name, { timeout: 30000 }, async (t) => {
    const sidecar = await ModeBSidecar.launch({
      headless,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    t.after(() => sidecar.closePage());
    await sidecar.page.setContent(fixture("A"));
    await check(sidecar, sidecar.page);
  });
}
const button = { kind: "click", x: 20, y: 20 };
scenario("take waits for click and rejects its stale receipt", async (s, page) => {
  const clicked = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const click = page.mouse.click.bind(page.mouse);
  let dispatched = 0;
  page.mouse.click = async (...args) => {
    dispatched++;
    await click(...args);
    clicked.resolve();
    await resume.promise;
  };
  const pending = s.executePreparedAction(accepted(s.prepareAction(button)).planId);
  await clicked.promise;
  const take = s.userTakeover();
  const owner = s.snapshot().owner;
  rejected(s.prepareAction(button), "user_preempted");
  resume.resolve();
  const result = await pending;
  await take;
  assert.equal(result.ok, false);
  assert.equal(owner, "transferring");
  assert.equal(dispatched, 1);
  assert.equal(await page.textContent("#count"), "A:1");
});
scenario("transient secret emits zero bytes", async (s, page) => {
  const screenshot = page.screenshot.bind(page);
  page.screenshot = async (...args) => {
    await page.evaluate(() =>
      document.body.append(Object.assign(document.createElement("input"), { type: "password" })),
    );
    const bytes = await screenshot(...args);
    await page.evaluate(() => document.querySelector("input").remove());
    return bytes;
  };
  const result = await s.captureFrame();
  assert.equal(result.buffer?.length ?? 0, 0);
  rejected(result, "capture_blocked");
});
scenario("take waits for mouse up", async (s, page) => {
  accepted(await s.beginDrag("mouse", { x: 10, y: 70 }));
  const resume = Promise.withResolvers();
  const up = page.mouse.up.bind(page.mouse);
  page.mouse.up = async () => {
    await resume.promise;
    await up();
  };
  const take = s.userTakeover();
  const duplicate = s.userTakeover();
  const owner = s.snapshot().owner;
  resume.resolve();
  await Promise.all([take, duplicate]);
  assert.equal(owner, "transferring");
  assert.equal(take, duplicate);
  assert.equal(s.snapshot().owner, "human");
});
scenario("navigation invalidates both plan stores", async (s, page) => {
  accepted(s.prepareAction(button));
  await page.goto("about:blank#next");
  assert.deepEqual(s.snapshot().pendingPlanIds, []);
  assert.equal(s.actions.size, 0);
});
for (const failure of ["hang", "reject", "close"]) {
  scenario("mouse release fails closed: " + failure, async (s, page) => {
    accepted(await s.beginDrag("mouse", { x: 10, y: 70 }));
    const resume = Promise.withResolvers();
    const started = Promise.withResolvers();
    page.mouse.up = () => {
      started.resolve();
      return resume.promise;
    };
    const take = s.userTakeover();
    await started.promise;
    assert.equal(await s.onWindowFocusLost(), false);
    if (failure === "close") {
      await s.closePage();
      resume.resolve();
    } else if (failure === "reject") resume.reject(new Error("up failed"));
    await assert.rejects(take);
    resume.resolve();
    await s.closePage();
    assert.equal(s.snapshot().owner, failure === "close" ? "closed" : "transferring");
    assert.ok(page.isClosed());
  });
}
scenario("sensitive inputs, shadow DOM and unreadable frames deny capture", async (s, page) => {
  for (const html of [
    '<input autocomplete="one-time-code">',
    '<input autocomplete="cc-number">',
    '<input name="secret">',
    '<div id="host"></div><script>host.attachShadow({mode:"closed"}).innerHTML="<input type=password>"</script>',
    '<iframe src="data:text/html,private"></iframe>',
    '<div id="host"></div><script>host.attachShadow({mode:"open"}).innerHTML=\'<input type=password>\'</script>',
  ]) {
    await page.setContent(html);
    rejected(await s.captureFrame(), "capture_blocked");
  }
});
scenario("revocation fences late capture and transfer", async (s, page) => {
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  page.screenshot = async () => {
    started.resolve();
    await resume.promise;
    return Buffer.from("private");
  };
  const capture = s.captureFrame();
  await started.promise;
  const take = s.userTakeover();
  const closing = s.closePage("revoke");
  assert.equal(closing, s.closePage());
  resume.resolve();
  await assert.rejects(take);
  rejected(await capture, "page_closed");
  await closing;
});
if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
  test("headedUnavailable without display", async () => {
    await assert.rejects(ModeBSidecar.launch({ headless: false }), /headedUnavailable/);
  });
} else if (process.env.MODE_B_HEADED === "1") {
  scenario(
    "headed Chromium blocks human input before and after takeover",
    async (s, page) => {
      const state = async () =>
        (await s.input.send("Browser.getWindowForTarget")).bounds.windowState;
      assert.equal(await state(), "minimized");
      await page.mouse.click(20, 20);
      assert.equal(await page.textContent("#count"), "A:0");
      accepted(await s.executePreparedAction(accepted(s.prepareAction(button)).planId));
      await s.userTakeover();
      assert.equal(await state(), "normal");
      await page.mouse.click(20, 20);
      assert.equal(await page.textContent("#count"), "A:2");
      const release = s.returnControlToAgent();
      assert.equal(s.snapshot().owner, "transferring");
      await release;
      assert.equal(await state(), "minimized");
      await page.mouse.click(20, 20);
      assert.equal(await page.textContent("#count"), "A:2");
    },
    false,
  );
} else console.log("SKIP headed verification (set MODE_B_HEADED=1)");
for (const reason of ["crash", "disconnect", "host_change"]) {
  scenario(reason + " revokes plans without restoring agent control", async (s, page) => {
    s.grantDocument("doc");
    const plan = accepted(s.prepareAction(button));
    if (reason === "crash") {
      const crashed = once(page, "crash");
      void s.input.send("Page.crash").catch(() => {});
      await crashed;
    } else if (reason === "disconnect") await s.browser.close();
    else await s.closePage("host_change");
    assert.equal(s.snapshot().owner, "closed");
    assert.deepEqual(s.snapshot().activeGrantIds, []);
    assert.deepEqual(s.snapshot().pendingPlanIds, []);
    rejected(await s.executePreparedAction(plan.planId), "page_closed");
    await assert.rejects(s.returnControlToAgent());
  });
}
scenario("subframe navigation revokes document access", async (s, page) => {
  await page.setContent('<iframe srcdoc="one"></iframe>');
  s.grantDocument("doc");
  const fence = s.snapshot().identity;
  const moved = page.waitForEvent("framenavigated");
  await page.evaluate(() => {
    document.querySelector("iframe").srcdoc = "two";
  });
  await moved;
  assert.deepEqual(s.snapshot().activeGrantIds, []);
  assert.equal(s.snapshot().identity.documentGeneration, fence.documentGeneration);
  assert.ok(s.snapshot().identity.controlEpoch > fence.controlEpoch);
});

scenario(
  "candidate captures reject navigation after screenshot but before delivery",
  async (s, page) => {
    await s.userTakeover();
    const screenshot = page.screenshot.bind(page);
    page.screenshot = async (...args) => {
      const bytes = await screenshot(...args);
      await page.goto("about:blank#next");
      return bytes;
    };
    assert.equal(await s.pixels("png"), undefined);
  },
);
scenario(
  "candidate refuses private AX descendants, subframe buttons and unapproved GET echoes",
  async (s, page) => {
    await page.setContent(
      '<div role="textbox"><button>private</button></div><iframe srcdoc="<button>child</button>"></iframe><input type="search" name="q" value="private"><span>private</span>',
    );
    await assert.rejects(s.buttonAt(20, 15));
    assert.equal(await s.pixels("jpeg"), undefined);
    await s.userTakeover();
    assert.equal(await s.pixels("png"), undefined);
  },
);

for (const name of ["annotation", "transfer", "profile"]) {
  const verify = require("./" + name + ".test.cjs");
  test(name + " rejects disabled operations without side effects", async () => {
    await verify();
  });
}

test("control port rotation, aliases and protocol boundaries apply to redirected CDP requests", async () => {
  const { NetworkPolicy, permits } = require("../dist/modeBPolicy.cjs");
  for (const host of [
    "localhost",
    "127.0.0.1",
    "[::1]",
    "alias.invalid",
    "198.18.1.1",
    "10.0.0.2",
  ]) {
    assert(!permits("http://" + host + ":1234/", [1234]));
    assert(permits("http://" + host + ":1234/", [2345]));
  }
  assert(!permits("https://example.org/", [443]));
  assert(!permits("ws://example.org/", [80], true));
  assert(!permits("ws://example.org/", [443]));
  assert(permits("wss://example.org/", [80], true));
  assert(!permits("http://user:pass@example.org/", [443]));
  assert(!permits("file:///tmp/", [80]));
  assert(!permits("https://example.org/", []));
  let ports = [80];
  const policy = new NetworkPolicy(async () => ports);
  const requestId = "redirect";
  policy.observe({
    sessionId: "session",
    method: "Fetch.requestPaused",
    params: { requestId, request: { url: "https://example.org/" } },
  });
  ports = [443];
  assert.equal(
    (
      await policy.send({
        sessionId: "session",
        method: "Fetch.continueRequest",
        params: { requestId },
      })
    ).method,
    "Fetch.failRequest",
  );
});

test("real multi-page session stops in-flight resources without closing a tab", async (t) => {
  const { chromium } = require("playwright-core");
  const { Pages } = require("../dist/modeBPages.cjs");
  const { NetworkPolicy } = require("../dist/modeBPolicy.cjs");
  const browser = await chromium.launch({
    headless: true,
    channel: "chromium",
    chromiumSandbox: true,
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: "block" });
  const policy = new NetworkPolicy(async () => [443]);
  await policy.install(context);
  const pages = new Pages(context, policy);
  const start = Promise.withResolvers(),
    end = Promise.withResolvers();
  const server = createServer((req, res) => {
    if (req.url === "/slow") {
      start.resolve();
      res.once("close", () => end.resolve());
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end('<img src="/slow">');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const first = await pages.add("first", { width: 500, height: 400, scale: 1 });
  await pages.command("first", {
    op: "navigate",
    url: "http://127.0.0.1:" + server.address().port + "/",
  });
  await start.promise;
  assert(first.loading);
  await pages.command("first", { op: "stop" });
  await end.promise;
  assert(!first.loading && !first.side.page.isClosed());
  const second = await pages.command("first", { op: "createTab" });
  const third = await pages.command(second, { op: "createTab" });
  assert.equal(context.pages().length, 3);
  assert.equal(await pages.command(second, { op: "closeTab", pageId: second }), third);
  assert.equal(await pages.command(third, { op: "closeTab", pageId: third }), "first");
  await assert.rejects(pages.command("first", { op: "selectPage", pageId: third }));
  await assert.rejects(
    pages.command("first", { op: "setViewport", width: 0, height: 500, scale: 1 }),
  );
  assert.equal(await pages.command("first", { op: "closeTab", pageId: "first" }), undefined);
  assert.equal(context.pages().length, 0);
});
