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
scenario("a stalled frame times out and erases its late pixels", async (s, page) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const shot = page.screenshot.bind(page);
  const late = Buffer.from([1, 2, 3]);
  page.screenshot = async () => {
    started.resolve();
    await release.promise;
    return late;
  };
  try {
    const result = s.pixels("jpeg");
    await started.promise;
    assert.equal(await result, undefined);
  } finally {
    release.resolve();
    page.screenshot = shot;
  }
  assert.equal(
    await waitForCondition(
      () => late.every((byte) => byte === 0),
      5000,
      new AbortController().signal,
    ),
    "matched",
  );
  assert.ok((await s.pixels("jpeg"))?.length);
});
scenario("sensitive inputs, shadow DOM and unreadable frames deny capture", async (s, page) => {
  for (const html of [
    "<textarea></textarea>",
    "<input>",
    "<input type=hidden>",
    "<select></select>",
    "<div contenteditable></div>",
    "<div role=textbox></div>",
    "<div role=searchbox></div>",
    "<p>token</p>",
    "<p>password</p>",
    '<input autocomplete="one-time-code">',
    '<input autocomplete="cc-number">',
    '<input name="secret">',
    '<div id="host"></div><script>host.attachShadow({mode:"closed"}).innerHTML="<input type=password>"</script>',
    '<iframe src="data:text/html,private"></iframe>',
    '<div id="host"></div><script>host.attachShadow({mode:"open"}).innerHTML=\'<input type=password>\'</script>',
  ]) {
    await page.setContent(html);
    rejected(await s.captureFrame(), "capture_blocked");
    const result = await s.captureFrame("png");
    rejected(result, "capture_blocked");
    assert.equal(result.buffer, undefined);
    assert.equal(await s.pixels("jpeg"), undefined);
  }
});
scenario(
  "only explicit human PNG picks allow search pages, never passwords or opaque roots",
  async (s, page) => {
    const search =
      "<button>Search</button><textarea></textarea><input type=search><input type=hidden><select></select><div contenteditable></div><div role=textbox></div><div role=searchbox></div><p>password token</p>";
    await page.setContent(search);
    const pick = () => s.pixels("png", undefined, "localPick");
    assert.equal(await pick(), undefined);
    await s.userTakeover();
    assert.equal(await s.pixels("png"), undefined);
    assert.equal(await s.pixels("jpeg", undefined, "localPick"), undefined);
    assert.ok((await pick())?.length);
    await page.setContent(
      search +
        '<input type="password" autocomplete="section-login current-password" value="fixture">',
    );
    await page.locator('input[type="password"]').evaluate((input) => {
      input.type = "text";
    });
    assert.equal(await pick(), undefined, "revealed password");
    for (const field of [
      '<input autocomplete="section-login CURRENT-password">',
      '<textarea autocomplete="new-password"></textarea>',
      '<div contenteditable autocomplete="one-time-code"></div>',
      '<div role="textbox" autocomplete="billing cc-number"></div>',
      '<input autocomplete="cc-csc">',
      "<style>input { -webkit-text-security: disc }</style><input>",
    ]) {
      for (const html of [
        field,
        `<div id="host"></div><script>host.attachShadow({mode:"open"}).innerHTML=${JSON.stringify(field)}</script>`,
        `<iframe srcdoc='${field}'></iframe>`,
      ]) {
        await page.setContent(html);
        assert.equal(await pick(), undefined, html);
      }
    }
    await page.setContent(search + '<input autocomplete="section-current-password username">');
    assert.ok((await pick())?.length);
    for (const unsafe of [
      "<input type=PassWord>",
      '<iframe srcdoc="<input type=password>"></iframe>',
      '<div id="host"></div><script>host.attachShadow({mode:"open"}).innerHTML="<input type=password>"</script>',
      '<div id="host"></div><script>host.attachShadow({mode:"closed"})</script>',
      '<iframe src="data:text/html,private"></iframe>',
    ]) {
      await page.setContent(search + unsafe);
      assert.equal(await pick(), undefined);
    }
    await page.setContent(search);
    const screenshot = page.screenshot.bind(page);
    page.screenshot = async (options) => {
      await page.evaluate(() =>
        document.body.appendChild(document.createElement("input")).remove(),
      );
      return screenshot(options);
    };
    assert.equal(await pick(), undefined);
  },
);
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
  test(name + " contracts", async () => {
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
  await first.side.page.setContent(
    "<style>html{scrollbar-gutter:stable}body{height:1000px}</style>",
  );
  await pages.resize(first, { width: 500, height: 400, scale: 2 });
  assert.deepEqual(first.viewport, { width: 500, height: 400, scale: 2 });
  await first.side.userTakeover();
  assert.equal(await first.side.page.evaluate(() => devicePixelRatio), 2);
  assert.equal((await first.side.pixels("png")).readUInt32BE(16), first.viewport.width);
  assert.equal(await first.side.page.evaluate(() => devicePixelRatio), 2);
  await first.side.returnControlToAgent();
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

if (process.env.MODE_B_HEADED === "1") {
  scenario(
    "headed same-target form continuity and bundled inspector exclusion",
    async (s, page) => {
      const target = async () => (await s.input.send("Target.getTargetInfo")).targetInfo.targetId;
      const original = await target();
      await page.setContent('<input id="name" value="draft">');
      await s.userTakeover();
      await page.locator("#name").focus();
      await page.locator("#name").evaluate((field) => {
        field.setSelectionRange(field.value.length, field.value.length);
        if (document.activeElement !== field || field.selectionStart !== field.value.length)
          throw Error("Form focus unavailable");
      });
      if (process.platform === "darwin") {
        const front = execFileSync(
          "/usr/bin/osascript",
          [
            "-l",
            "JavaScript",
            "-e",
            'ObjC.import("AppKit");$.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier',
          ],
          { encoding: "utf8" },
        );
        assert.equal(Number(front), s.browserPid);
        // 只向本测试创建的 Chromium PID 发送真实系统键盘事件，目标变化不回退到全局键盘。
        execFileSync("/usr/bin/python3", [
          "-c",
          `import ctypes as c,sys
cg=c.CDLL('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
assert cg.CGPreflightPostEventAccess()
cg.CGEventCreateKeyboardEvent.restype=c.c_void_p
for down in [True,False]:
    event=cg.CGEventCreateKeyboardEvent(None,7,down)
    cg.CGEventSetFlags(c.c_void_p(event),c.c_uint64(0))
    cg.CGEventKeyboardSetUnicodeString(c.c_void_p(event),1,c.byref(c.c_uint16(ord("x"))))
    cg.CGEventPostToPid(int(sys.argv[1]),c.c_void_p(event))
`,
          String(s.browserPid),
        ]);
        await page.waitForFunction(
          () => document.querySelector("#name").value === "draftx",
          undefined,
          { timeout: 3000 },
        );
        await page.keyboard.press("Backspace");
      }
      await page.keyboard.type("-human");
      assert.equal(await page.inputValue("#name"), "draft-human");
      await s.openDevTools();
      assert.equal(await s.devtoolsActive(), true);
      assert.equal(await s.pixels("jpeg"), undefined);
      assert.equal(await s.pixels("png"), undefined);
      rejected(s.prepareAction(button), "user_preempted");
      const browserSession = await page.context().browser().newBrowserCDPSession();
      const { targetInfos } = await browserSession.send("Target.getTargets", { filter: [{}] });
      const inspector = targetInfos.find(
        (t) => t.type === "other" && t.url.startsWith("devtools://devtools/bundled/"),
      );
      assert.ok(inspector);
      await browserSession.send("Target.closeTarget", { targetId: inspector.targetId });
      await browserSession.detach();
      const deadline = Date.now() + 3000;
      while (await s.devtoolsActive()) {
        assert.ok(Date.now() < deadline, "DevTools still attached");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(await target(), original);
      assert.equal(s.snapshot().owner, "human");
      await s.openDevTools();
      await s.returnControlToAgent();
      assert.equal(await s.devtoolsActive(), false);
      assert.equal(await target(), original);
      assert.equal(await page.inputValue("#name"), "draft-human");
      assert.equal(s.snapshot().owner, "agent");
      await page.locator("#name").evaluate((node) => node.remove());
      assert.ok(await s.pixels("jpeg"));
    },
    false,
  );
}

if (process.env.MODE_B_RUNTIME) {
  test(
    "private-pipe persistent workspaces preserve cookies and storage across exact generation clears",
    { timeout: 180000 },
    async (t) => {
      const fs = require("node:fs/promises");
      const { join } = require("node:path");
      const { connect } = require("node:net");
      const { createHash, randomUUID } = require("node:crypto");
      const { serveModeB } = require("../dist/modeBBroker.cjs");
      const { chromium } = require("playwright-core");
      const root = await fs.realpath(await fs.mkdtemp("/tmp/b4-"));
      const scratch = join(root, "scratch"),
        socket = join(root, "provider.sock");
      const workspaces = new Map([
        ["one", join(root, "one")],
        ["two", join(root, "two")],
      ]);
      for (const path of [scratch, ...workspaces.values()]) await fs.mkdir(path, { mode: 0o700 });
      const generation = randomUUID();
      const pin = async (path) => ({
        path: await fs.realpath(path),
        sha256: createHash("sha256")
          .update(await fs.readFile(path))
          .digest("hex"),
      });
      const worker = await pin(join(__dirname, "../dist/modeBWorker.cjs"));
      await fs.chmod(worker.path, 0o700);
      const reports = new Map();
      const site = createServer((req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/seen") {
          reports.set(url.searchParams.get("id"), [
            req.headers.cookie ?? "",
            url.searchParams.get("value"),
          ]);
          return res.end();
        }
        res.setHeader("Content-Type", "text/html");
        res.end(`<script>
      const {searchParams}=new URL(location.href);
      const set=searchParams.get("set");
      if(set){localStorage.keyValue=set;document.cookie="workspace="+set+"; Max-Age=3600; Path=/";}
      fetch("/seen?id="+searchParams.get("id")+"&value="+(localStorage.keyValue??""));
      </script><button>fixture</button>`);
      });
      site.listen(0, "127.0.0.1");
      await once(site, "listening");
      const origin = "http://127.0.0.1:" + site.address().port;
      const stop = await serveModeB(socket, {
        runtime: process.env.MODE_B_RUNTIME,
        displaySession: Object.fromEntries(
          ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XAUTHORITY"]
            .filter((k) => process.env[k])
            .map((k) => [k, process.env[k]]),
        ),
        headed: true,
        worker,
        chromium: await pin(chromium.executablePath()),
        node: await pin(process.execPath),
        library: await fs.realpath(join(__dirname, "../node_modules/playwright-core")),
        scratch,
        projectId: "one",
        workspace: workspaces.get("one"),
        workspaces,
        hostGeneration: () => generation,
        generation,
        principal: "fixture",
        controlPorts: () => [1],
      });
      t.after(async () => {
        site.close();
        assert.equal(await stop(), true);
        await fs.rm(root, { recursive: true });
      });
      async function call(method, fence, params = {}) {
        const stream = connect(socket);
        const id = randomUUID();
        stream.setTimeout(30000, () => stream.destroy(Error("timeout: " + method)));
        stream.write(JSON.stringify({ generation, id, method, params, fence }) + "\n");
        let data = "";
        for await (const chunk of stream) data += chunk;
        assert.ok(data, method);
        const response = JSON.parse(data);
        assert.equal(response.id, id);
        return response.result;
      }
      const manage = (op, expectedProfileGeneration) =>
        call(
          op === "status" ? "browser.profile.query" : "browser.profile.command",
          { workspaceId: "one", providerGeneration: generation },
          { op, expectedProfileGeneration },
        );
      async function visit(projectId, value, set = "", take = false) {
        const id = randomUUID();
        const fence = {
          page: {
            sessionId: id,
            pageId: randomUUID(),
            providerGeneration: generation,
            target: { projectId },
          },
          controlEpoch: 1,
          documentGeneration: 1,
          pageGeneration: 1,
        };
        const initialUrl = origin + "/?id=" + id + "&set=" + set;
        const result = await call("browser.session.open", fence, {
          initialUrl,
          viewport: { width: 800, height: 600, scale: 1 },
        });
        assert.equal(result.confirmed, true, JSON.stringify(result));
        assert.equal(
          await waitForCondition(() => reports.has(id), 5000, new AbortController().signal),
          "matched",
        );
        assert.deepEqual(reports.get(id), [value ? "workspace=" + value : "", value]);
        if (take) {
          assert.equal((await manage("status")).busy, true);
          const preview = async () => {
            const frame = await call("frame", fence);
            assert.equal(frame.width, 800, JSON.stringify(Object.keys(frame)));
            assert.equal(frame.height, 600);
            assert.ok(frame.bytes.length > 0);
          };
          await preview();
          fence.controlEpoch++;
          assert.equal((await call("browser.control.take", fence)).drained, true);
          assert.equal(
            (await call("browser.profile.command", fence, { op: "external" })).webUrl,
            initialUrl,
          );
          assert.equal(
            (await call("browser.profile.command", fence, { op: "devtools" })).devtools,
            true,
          );
          assert.equal((await call("frame", fence)).blocked, true);
          assert.equal((await call("browser.capture", fence)).blocked, true);
          fence.controlEpoch++;
          assert.equal((await call("browser.control.release", fence)).confirmed, true);
          await preview();
        }
        const processes = ownedPids(process.pid).filter(
          (pid) => pid !== process.pid && !exited(pid),
        );
        assert.ok(processes.length >= 3, "missing worker or Chromium process tree");
        assert.equal((await call("browser.close", fence)).cleanupConfirmed, true);
        assert.equal(
          await waitForCondition(() => processes.every(exited), 5000, new AbortController().signal),
          "matched",
        );
        console.log("PASS private pipe:", processes.length, "owned processes exited");
      }
      assert.equal((await manage("status")).profileGeneration, 1);
      await visit("one", "a", "a", true);
      await visit("two", "", "");
      await visit("two", "b", "b");
      assert.equal((await manage("clearCache", 1)).profileGeneration, 2);
      await visit("one", "a");
      assert.equal((await manage("clearAll", 2)).profileGeneration, 3);
      await visit("one", "");
      await visit("two", "b");
    },
  );
}

const { classifyTypeOutcome, PageCommands } = require("../dist/modeBCommands.cjs");
const { NetworkPolicy, TargetOwnershipGraph } = require("../dist/modeBPolicy.cjs");
test("type evidence distinguishes matches, no-ops, filters and masked length changes", () => {
  const classify = (patch) => classifyTypeOutcome({ before: 2, after: 5, expected: 5, ...patch });
  assert.equal(classify({ matches: true }), "matched");
  assert.equal(classify({ unchanged: true, after: 2 }), "unchanged");
  assert.equal(classify({ after: 4 }), "partial");
  assert.equal(classify({ matches: false }), "mismatch");
  assert.equal(classify({ masked: true }), "length_verified");
  assert.equal(classify({ masked: true, before: 5 }), "unchanged");
  assert.equal(classifyTypeOutcome(undefined), "unavailable");
});

test("popup ownership drains only descendants, once, even on cycles", () => {
  const graph = new TargetOwnershipGraph();
  graph.own("a", "b");
  graph.own("b", "c");
  graph.own("c", "a");
  graph.own("x", "y");
  assert.deepEqual(graph.take("a"), ["c", "b"]);
  assert.deepEqual(graph.take("a"), []);
  assert.deepEqual(graph.take("x"), ["y"]);
  graph.own("main", "popup");
  graph.own("popup", "nested");
  assert.deepEqual(graph.take("popup"), ["nested"]);
  assert.deepEqual(graph.take("main"), ["nested"]);
});

test("popup cleanup retries failed closes, tolerates closed children and isolates sessions", async () => {
  const { EventEmitter } = require("node:events");
  const policy = new NetworkPolicy(async () => [443]);
  const closed = [];
  const page = (name) =>
    Object.assign(new EventEmitter(), {
      isClosed: () => name === "gone",
      close: async () => {
        closed.push(name);
        throw Error("failed");
      },
    });
  const [a, b, c, x] = ["a", "b", "c", "x"].map(page);
  policy.manage(a);
  policy.manage(a);
  assert.equal(a.listenerCount("popup"), 1);
  assert.equal(a.listenerCount("close"), 1);
  policy.manage(x);
  a.emit("popup", b);
  b.emit("popup", c);
  a.emit("popup", page("gone"));
  x.emit("popup", page("y"));
  closed.length = 0;
  await policy.closePopups(a);
  assert.deepEqual(closed, ["c", "b"]);
  closed.length = 0;
  a.emit("close");
  assert.deepEqual(closed, ["c", "b"]);
});

scenario("type and fill verify the bound editable after page handlers", async (side, page) => {
  const commands = new PageCommands(side);
  const run = async (html, method = "type", text = "abc") => {
    await page.setContent(html);
    const box = await page.locator("#t").boundingBox();
    const { backendNodeId } = await side.input.send("DOM.getNodeForLocation", {
      x: Math.floor(box.x + box.width / 2),
      y: Math.floor(box.y + box.height / 2),
    });
    const action = await commands.bind(
      { method, ref: "t", ...(method === "type" ? { text } : { value: text }) },
      { side, check() {}, resolve: () => backendNodeId, pageId: "p" },
    );
    return action.execute();
  };
  assert.equal((await run("<input id=t value=x>")).success, true);
  assert.equal(await page.locator("#t").inputValue(), "xabc");
  for (const [html, reason] of [
    ["<input id=t maxlength=2>", "partial"],
    ["<input id=t oninput=\"this.value=''\">", "unchanged"],
    ["<textarea id=t oninput=\"this.value='xyz'\"></textarea>", "mismatch"],
    ["<input id=t readonly>", "unavailable"],
    ["<input id=t disabled>", "unavailable"],
    ['<input id=t onfocus="this.blur()">', "unavailable"],
  ]) {
    const receipt = await run(html);
    assert.equal(receipt.success, false);
    assert.equal(receipt.structuredContent.reason, "type_" + reason);
    assert.notEqual(receipt.structuredContent.dispatch, "not_sent");
  }
  assert.equal((await run("<textarea id=t>x</textarea>", "fill")).success, true);
  assert.equal(await page.locator("#t").inputValue(), "abc");
  assert.equal((await run("<div contenteditable id=t>x</div>")).success, true);
  assert.equal(await page.locator("#t").innerText(), "xabc");
  for (const html of [
    "<input id=t value=x>",
    "<textarea id=t>x</textarea>",
    "<div id=t contenteditable>x</div>",
  ]) {
    const target = html.replace("id=t", 'id=t oninput="this.dataset.edit=event.inputType"');
    assert.equal((await run(target, "fill", "")).success, true);
    assert.equal(await page.locator("#t").evaluate((e) => e.value ?? e.textContent), "");
    assert.match(await page.locator("#t").getAttribute("data-edit"), /^delete/);
  }
  const email = '<input id=t type=email placeholder="Verification email" value=a>';
  for (const method of ["type", "fill"]) {
    const receipt = await run(email, method, "b@c.de");
    assert.match(receipt.contentItems[0].text, /length_verified/);
    assert.equal(
      await page.locator("#t").evaluate((e) => e.value.length),
      method === "type" ? 7 : 6,
    );
  }
  const otp = "<input id=t autocomplete=one-time-code value=111111 required pattern=222222>";
  const replaced = await run(otp, "fill", "222222");
  assert.match(replaced.contentItems[0].text, /length_verified/);
  assert.equal(await page.locator("#t").evaluate((e) => e.selectionEnd), 6);
  assert.equal(await page.locator("#t").evaluate((e) => e.validity.valid), true);
  const blocked = await run(
    otp.replace("id=t", 'id=t oninput="this.value=this.defaultValue"'),
    "fill",
    "222222",
  );
  assert.equal(blocked.structuredContent.reason, "type_unchanged");
  assert.equal((await run("<input id=t type=password>", "fill", "")).success, true);
  assert.equal((await run('<input id=t type=password oninput="this.blur()">')).success, true);
  assert.equal((await run("<div id=t contenteditable></div>", "fill", " a  b ")).success, true);
});

scenario(
  "focused password and OTP never expose plaintext to plans, evidence or receipts",
  async (side, page) => {
    const { BrowserTools } = require("../dist/modeBTools.cjs");
    const tools = new BrowserTools(side);
    const fence = { page: { pageId: "p", target: { threadId: "t" } } };
    const original = side.input.send.bind(side.input);
    const observed = [];
    side.input.send = async (...args) => {
      const result = await original(...args);
      if (args[0] === "Page.createIsolatedWorld") {
        const probe = await original("Runtime.evaluate", {
          contextId: result.executionContextId,
          expression: `Object.defineProperty(HTMLInputElement.prototype, "value", {
            configurable: true, get() { throw Error("sensitive read"); }
          }); void 0`,
        });
        assert(!probe.exceptionDetails);
      }
      if (args[0] === "Runtime.callFunctionOn") {
        assert.equal(args[1].silent, true);
        observed.push(result);
      }
      return result;
    };
    for (const attrs of ["type=password", "autocomplete=one-time-code"]) {
      await page.setContent("<input " + attrs + ">");
      await page.locator("input").fill("prior-fixture");
      const call = {
        arguments: {
          operation: "command",
          parameters: {
            pageId: "p",
            command: { method: "type", text: "added-fixture" },
          },
        },
      };
      const dispatch = (method) => tools.dispatch(method, call, fence, () => true);
      const plan = await dispatch("areal/browser/prepare");
      assert(!JSON.stringify(plan).includes("added-fixture"));
      call.browserApproval = { plan };
      const receipt = await dispatch("item/tool/call");
      assert.equal(receipt.success, true);
      assert.match(receipt.contentItems[0].text, /length_verified/);
      assert(!JSON.stringify([observed, receipt]).includes("fixture"));
      assert.equal(await page.locator("input").evaluate((e) => e.selectionEnd), 26);
      delete call.browserApproval;
      call.arguments.parameters.command = {
        method: "playwright",
        action: {
          name: "locator",
          selector: "input",
          operation: "fill",
          value: "fixture".padEnd(26, "x"),
        },
      };
      call.browserApproval = { plan: await dispatch("areal/browser/prepare") };
      const filled = await dispatch("item/tool/call");
      assert.match(filled.contentItems[0].text, /length_verified/);
      assert(!JSON.stringify([call.browserApproval, observed, filled]).includes("fixture"));
    }
  },
);

scenario(
  "managed popups close without affecting unrelated openers in the same context",
  async (_, page) => {
    const context = page.context();
    const policy = new NetworkPolicy(async () => [443]);
    await policy.install(context);
    policy.manage(page);
    const other = await context.newPage();
    const open = async (opener) => {
      const popup = opener.waitForEvent("popup");
      await opener.evaluate(() => {
        window.open("about:blank");
      });
      return popup;
    };
    const unrelated = await open(other);
    const owned = await open(page);
    if (!owned.isClosed()) await owned.waitForEvent("close");
    await policy.closePopups();
    assert(!unrelated.isClosed());
  },
);
