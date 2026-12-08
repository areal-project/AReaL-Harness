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
    sidecar.returnControlToAgent();
    rejected(await execute(preempted), "plan_not_found");
    rejected(await execute(delayed), "control_epoch_stale");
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
    const generation = sidecar.snapshot().identity.pageGeneration;
    accepted(await execute(prepare({ kind: "click", x: 10, y: 150 })));
    await wait(() => sidecar.snapshot().identity.pageGeneration > generation);
    rejected(await execute(stale), "page_generation_stale");
    rejected(sidecar.prepareAction(readAction("#count")), "grant_revoked");
    assert.equal(sidecar.grantDocument("doc"), true);
    assert.equal(await text("#count"), "B:0");
    console.log(
      "PASS 3 navigation: real link A -> B advanced pageGeneration, page_generation_stale, DOM B:0",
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

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
