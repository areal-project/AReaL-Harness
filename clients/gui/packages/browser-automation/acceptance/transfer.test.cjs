const assert = require("node:assert/strict");
const { mkdtemp, writeFile, stat, readFile, readdir, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { randomUUID } = require("node:crypto");
const { chromium } = require("playwright-core");
const { Pages } = require("../dist/modeBPages.cjs");
const { NetworkPolicy } = require("../dist/modeBPolicy.cjs");
const { transfer, downloadStatus, frameAllowed } = require("../dist/features/transfer.cjs");

async function fixture(run, headed = false) {
  const root = await mkdtemp(join(tmpdir(), "transfer-"));
  const browser = await chromium.launch({
    ...(headed ? { downloadsPath: root } : {}),
    headless: !headed,
    channel: "chromium",
    chromiumSandbox: true,
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  });
  let redirect = false,
    requests = 0;
  const server = createServer((req, res) => {
    if (req.url === "/attachment") {
      res.setHeader("Content-Disposition", "attachment");
      return res.end("fixture");
    }
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/frame") {
      requests++;
      if (redirect) res.writeHead(302, { Location: "/unauthorized" });
    }
    res.end("Hello");
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    const context = await browser.newContext({ serviceWorkers: "block" });
    const network = new NetworkPolicy(async () => [1]);
    await network.install(context);
    const pages = new Pages(context, network);
    const pageId = randomUUID();
    const tab = await pages.add(pageId, { width: 640, height: 480, scale: 1 });
    const { page } = tab.side;
    const url = origin + "/";
    await page.goto(url);
    await tab.side.userTakeover();
    const target = { projectId: "project", threadId: "thread", serviceGeneration: "service" };
    const fence = {
      page: { pageId, target, providerGeneration: randomUUID(), sessionId: randomUUID() },
      pageGeneration: 1,
      documentGeneration: tab.generation,
      controlEpoch: 1,
    };
    const listeners = new Set();
    const hooks = {
      state: () => ({ selected: true, visible: true, focused: true }),
      onInvalidate(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    if (headed) {
      await page.bringToFront();
      const { transferState } = require("../dist/modeBTransferState.cjs");
      Object.assign(
        hooks,
        await transferState(tab.side, () => tab.side.snapshot().owner === "human"),
      );
    }
    const ctx = {
      side: { headed },
      method: "browser.transfer.command",
      pages,
      pageId,
      network,
      window: tab.side.input,
      grants: new Map(),
      transferHooks: hooks,
    };
    async function call(op, fields = {}, reject = false) {
      const result = await transfer.handle({ ...ctx, params: { fence, op, ...fields } });
      assert.equal(result.rejected, reject ? true : undefined, op);
      assert.equal(result.confirmed, true);
      return result;
    }
    await run({
      ctx,
      call,
      page,
      fence,
      tab,
      hooks,
      root,
      url,
      origin,
      blur() {
        for (const fn of listeners) fn();
      },
      redirect() {
        redirect = true;
      },
      requests: () => requests,
    });
  } finally {
    server.closeAllConnections();
    server.close();
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}
async function downloads({ ctx, call, page, fence, tab, hooks, root, url, blur }) {
  const allow = async () => (await call("allowNextDownload", { url })).intentId;
  const consume = (intentId, reject = false) => call("fileHandoff", { intentId }, reject);
  const denied = () => call("allowNextDownload", { url }, true);
  await call("allowNextDownload", { url: url + "other" }, true);
  const state = hooks.state;
  for (const key of ["visible", "selected", "focused"]) {
    hooks.state = () => ({ ...state(), [key]: false });
    await denied();
  }
  hooks.state = state;
  tab.loading = true;
  await denied();
  tab.loading = false;
  const first = await allow();
  await denied();
  await call("cancelFileHandoff", { intentId: randomUUID() }, true);
  const other = await ctx.pages.add(randomUUID(), tab.viewport);
  await other.side.userTakeover();
  const otherId = [...ctx.pages.tabs.keys()][1];
  const bad = await transfer.handle({
    ...ctx,
    pageId: otherId,
    window: other.side.input,
    params: {
      op: "cancelFileHandoff",
      intentId: first,
      fence: {
        ...fence,
        page: { ...fence.page, pageId: otherId },
        documentGeneration: other.generation,
      },
    },
  });
  assert.equal(bad.rejected, true);
  await call("cancelFileHandoff", { intentId: first });
  await consume(first, true);
  const lost = await allow();
  blur();
  await consume(lost, true);
  let cancelled = 0,
    dialogs = 0;
  const path = join(root, "result");
  let source;
  hooks.source = () => ({
    ...source,
    cancel: async () => {
      cancelled++;
    },
  });
  const dialog = async () => {
    dialogs++;
    return path;
  };
  source = { length: 1, chunks: [Buffer.of(1)] };
  await consume(await allow(), true);
  hooks.choosePath = dialog;
  const max = 64 * 1024 * 1024;
  source.length = max + 1;
  await consume(await allow(), true);
  assert.equal(dialogs, 0);
  assert.equal(cancelled, 2);
  hooks.choosePath = async () => undefined;
  source.length = 1;
  await consume(await allow());
  assert.equal(await downloadStatus(page).done, "cancelled");
  assert.deepEqual(await readdir(root), []);
  hooks.choosePath = dialog;
  const block = Buffer.alloc(1024 * 1024, 7);
  async function* chunks() {
    for (let i = 0; i < 64; i++) yield block;
  }
  source = { length: max, chunks: chunks() };
  const id = await allow();
  await consume(id);
  const full = downloadStatus(page);
  await consume(id, true);
  await denied();
  assert.equal(await full.done, "completed");
  assert.equal((await stat(path)).size, max);
  const bytes = await readFile(path);
  for (let i = 0; i < 64; i++)
    assert.ok(bytes.subarray(i * block.length, (i + 1) * block.length).equals(block));
  assert.deepEqual(await readdir(root), ["result"]);
  await rm(path);
  source = {
    async *chunks() {
      yield* chunks();
      yield Buffer.of(1);
      assert.fail("read past limit");
    },
  };
  source.chunks = source.chunks();
  await consume(await allow());
  assert.equal(await downloadStatus(page).done, "UNKNOWN");
  assert.deepEqual(await readdir(root), []);
  source = {
    navigationWithoutCommit: true,
    async *chunks() {
      yield Buffer.of(2);
    },
  };
  source.chunks = source.chunks();
  const original = await allow();
  fence.documentGeneration = ++tab.generation;
  await consume(original);
  assert.equal(await downloadStatus(page).done, "completed");
  assert.deepEqual(await readFile(path), Buffer.of(2));
  await rm(path);
  for (const key of ["documentGeneration", "pageGeneration", "controlEpoch"]) {
    const grant = await allow();
    if (key === "documentGeneration") {
      tab.generation += 2;
      fence.documentGeneration += 2;
    } else fence[key]++;
    await consume(grant, true);
  }
  const swapped = await allow();
  fence.page.target.threadId = "changed";
  await consume(swapped, true);
  fence.page.target.threadId = "thread";
  const unproved = await allow();
  source.navigationWithoutCommit = false;
  fence.documentGeneration = ++tab.generation;
  await consume(unproved, true);
  const sameUrl = await allow();
  await page.reload();
  fence.documentGeneration = tab.generation;
  await consume(sameUrl, true);
  const timers = new Map();
  const native = setTimeout;
  global.setTimeout = (fn, ms, ...args) => {
    const handle = native(fn, ms, ...args);
    if ([30000, 120000].includes(ms)) timers.set(ms, fn);
    return handle;
  };
  try {
    const expired = await allow();
    timers.get(30000)();
    await consume(expired, true);
    for (const reason of ["cancel", "blur", "timeout", "navigation", "close"]) {
      const delayed = Promise.withResolvers(),
        started = Promise.withResolvers();
      source = {
        chunks: (async function* () {
          yield Buffer.of(5);
          started.resolve();
          await delayed.promise;
          yield Buffer.of(6);
        })(),
      };
      const { downloadId } = await consume(await allow());
      const active = downloadStatus(page);
      await started.promise;
      await call("cancelDownload", { downloadId: randomUUID() }, true);
      if (reason === "cancel") await call("cancelDownload", { downloadId });
      if (reason === "blur") blur();
      if (reason === "timeout") timers.get(120000)();
      if (reason === "navigation") {
        await page.reload();
        fence.documentGeneration = tab.generation;
      }
      if (reason === "close") await page.close();
      const outcome = reason === "cancel" ? "cancelled" : "UNKNOWN";
      assert.equal(await active.done, outcome);
      delayed.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(await active.done, outcome);
      assert.deepEqual(await readdir(root), []);
    }
  } finally {
    global.setTimeout = native;
  }
}
async function documents({ call, hooks, page, root, fence }) {
  const path = join(root, "report.html");
  await writeFile(
    path,
    `<script src="app.js"></script><iframe src="child.html"></iframe><script>window.inline=new Function("return 42")()</script>`,
  );
  await writeFile(join(root, "app.js"), "window.loaded=true");
  const documentRef = randomUUID();
  hooks.resolveDocument = (id) =>
    id === documentRef
      ? { path, workspacePath: root, ...fence.page.target, valid: () => true }
      : undefined;
  const scope = "workspaceDirectory";
  await call("openDocument", { documentRef: "file:///private", scope }, true);
  await call("openDocument", { documentRef, scope });
  assert.equal(await page.evaluate(() => window.inline), 42);
  assert.equal(await page.evaluate(() => window.loaded), true);
  assert.equal(
    await page.evaluate(async () =>
      fetch("https://example.org").then(
        () => true,
        () => false,
      ),
    ),
    false,
  );
  assert.equal(new URL(page.url()).hostname.endsWith(".invalid"), true);
  const resource = new URL("app.js", page.url()).href;
  const other = await page.context().newPage();
  await assert.rejects(other.goto(resource, { timeout: 3000 }));
  await page.close();
  await assert.rejects(other.goto(resource, { timeout: 3000 }));
}
async function frames({ call, hooks, page, origin, requests, redirect }) {
  const other = origin.replace("127.0.0.1", "localhost");
  await page.setContent(
    '<iframe src="' + other + '/frame"></iframe><iframe src="' + other + '/frame"></iframe>',
  );
  const [, frame, sibling] = page.frames();
  const frameId = randomUUID();
  let revision = 3;
  page.on("framenavigated", (changed) => {
    if (changed === frame) revision++;
  });
  hooks.frames = () => [{ frameId, frame, revision }];
  const p = { frameId, origin: other, revision: 3 };
  await call("authorizeFrameOrigin", { ...p, origin }, true);
  await call("authorizeFrameOrigin", { ...p, revision: 2 }, true);
  await call("authorizeFrameOrigin", p);
  assert(frameAllowed(frame));
  assert(!frameAllowed(sibling));
  const before = requests();
  await call("reloadFrameOrigin", p);
  assert.equal(requests(), before + 1);
  assert.equal(revision, 4);
  assert(frameAllowed(frame));
  await call("reloadFrameOrigin", { ...p, origin }, true);
  await call("revokeFrameOrigin", { ...p, revision: 2 }, true);
  await call("revokeFrameOrigin", p);
  assert(!frameAllowed(frame));
  assert(frame.isDetached());
  assert(!page.isClosed());
  await assert.rejects(frame.evaluate(() => document.title));
  await assert.rejects(frame.goto(other + "/frame"));
  assert.equal(requests(), before + 1);
  assert(!sibling.isDetached());
  await call("reloadFrameOrigin", p, true);
  hooks.frames = () => [{ frameId, frame: sibling, revision: 4 }];
  const next = { ...p, revision: 4 };
  await call("authorizeFrameOrigin", next);
  redirect();
  await call("reloadFrameOrigin", next, true);
  assert(!frameAllowed(sibling));
  assert.equal(requests(), before + 2);
}
module.exports = async () => {
  assert(transfer.enabled);
  await nativeAdapter();
  await fixture(downloads);
  await fixture(frames);
  await fixture(documents);
  console.log("transfer contracts passed");
};
module.exports.documents = () => fixture(documents);
module.exports.frames = () => fixture(frames);

module.exports.headed = async () =>
  fixture(async ({ call, page, hooks, url, root }) => {
    const wait = async (condition) => {
      const end = Date.now() + 4000;
      while (!condition()) {
        assert(Date.now() < end, "foreground focus did not settle");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    const allow = async () => (await call("allowNextDownload", { url })).intentId;
    await wait(() => hooks.state().focused);
    const intentId = await allow();
    const tab = await page.context().newPage();
    await tab.bringToFront();
    await wait(() => !hooks.state().focused);
    await call("allowNextDownload", { url }, true);
    await page.bringToFront();
    await wait(() => hooks.state().focused);
    await call("fileHandoff", { intentId }, true);
    await tab.close();
    const next = await allow();
    const emitted = page.waitForEvent("download");
    // 无用户激活的站点下载不得弹窗或落盘。
    await page.goto(url + "attachment").catch(() => {});
    await emitted;
    const active = downloadStatus(page);
    assert(active);
    assert.equal(await active.done, "UNKNOWN");
    await call("fileHandoff", { intentId: next }, true);
    assert.deepEqual(await readdir(root), []);

    console.log("headed transfer: real focus, tab loss, untrusted download refused");
  }, true);
// 与浏览器相同的隔离世界函数，替换的仅是系统选取器和受测试目录约束的文件句柄。
async function nativeAdapter() {
  const { nativeSave } = require("../dist/features/nativeSave.cjs");
  const { runInNewContext } = require("node:vm");
  const { open, rename } = require("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "picker-"));
  try {
    const output = join(root, "selected");
    const temp = join(root, "uncommitted");
    const block = Buffer.alloc(1024 * 1024, 23);
    for (const mode of ["cancel", "unavailable", "focus", "switch", "oversize", "save"]) {
      let selected = 0,
        deleted = 0,
        cancelled = 0,
        focused = true,
        handler;
      const controller = new AbortController();
      const picker = async (...args) => {
        selected++;
        assert.deepEqual(args, []);
        if (mode === "cancel") throw new DOMException("cancel", "AbortError");
        return {
          async createWritable() {
            const file = await open(temp, "wx", 0o600);
            return {
              async write(data) {
                await file.writeFile(data);
              },
              async abort() {
                await file.close();
                await rm(temp);
              },
              async close() {
                await file.close();
                await rename(temp, output);
              },
            };
          },
        };
      };
      const input = {
        async send(method, p) {
          if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
          if (method === "Page.createIsolatedWorld") {
            assert.equal(p.frameId, "main");
            return { executionContextId: 41 };
          }
          if (method === "Runtime.evaluate") {
            assert.equal(p.contextId, 41);
            assert(!p.userGesture);
            handler = await runInNewContext(p.expression, {
              window: { showSaveFilePicker: mode === "unavailable" ? undefined : picker },
              DOMException,
              document: { hidden: false, hasFocus: () => focused },
              isSecureContext: true,
              navigator: { userActivation: { isActive: true } },
              atob,
              Uint8Array,
            });
            return {
              result: handler ? { objectId: "writer", type: "function" } : { subtype: "null" },
            };
          }
          assert.equal(p.objectId, "writer");
          if (method === "Runtime.releaseObject") {
            handler = undefined;
            return;
          }
          assert.equal(method, "Runtime.callFunctionOn");
          await handler(...p.arguments.map((a) => a.value));
          return {};
        },
      };
      const download = {
        async cancel() {
          cancelled++;
        },
        async delete() {
          deleted++;
        },
        async failure() {
          return null;
        },
        async *createReadStream() {
          for (let i = 0; i < 64; i++) {
            yield block;
            if (mode === "focus") focused = false;
            if (mode === "switch") controller.abort();
          }
          if (mode === "oversize") yield Buffer.of(1);
        },
      };
      const save = nativeSave(input, download, controller.signal, () => {
        if (!focused || controller.signal.aborted) throw Error("FORBIDDEN");
      });
      if (mode === "save") {
        assert.equal(await save, "completed");
        const data = await readFile(output);
        assert.equal(data.length, 64 * block.length);
        for (let i = 0; i < 64; i++)
          assert(data.subarray(i * block.length, (i + 1) * block.length).equals(block));
        assert.equal(cancelled, 0);
        await rm(output);
      } else {
        if (mode === "cancel") assert.equal(await save, "cancelled");
        else await assert.rejects(save, mode === "oversize" ? /LIMIT_EXCEEDED/ : /FORBIDDEN/);
        assert(cancelled > 0);
      }
      assert.equal(deleted, 1);
      assert.equal(selected, mode === "unavailable" ? 0 : 1);
      assert.deepEqual(await readdir(root), []);
    }
    console.log(
      "nativeSave adapter: cancel, unavailable, focus, tab switch, 64 MiB + 1, exact 64 MiB, zero residue",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
