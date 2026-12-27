import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);

const {
  NetworkPolicy,
  permits,
} = require("../../../packages/browser-automation/dist/modeBPolicy.cjs");
for (const host of ["127.0.0.1", "[::1]", "localhost", "alias.example", "198.18.0.1"]) {
  test("control ports remain private on " + host, () => {
    for (const protocol of ["http", "https", "ws", "wss"]) {
      const socket = protocol.startsWith("ws");
      const url = protocol + "://" + host + ":3100/resource";
      assert.equal(permits(url, [3100], socket), false);
      assert.equal(permits(url, [3120], socket), true);
      assert.equal(permits(url, [3120], !socket), false);
      assert.equal(permits(url, [], socket), false);
    }
  });
}
test("interception checks the current ports on each redirect and isolates CDP sessions", async () => {
  let port = 5000;
  const policy = new NetworkPolicy(async () => [port]);
  function pause(sessionId, url) {
    policy.observe({
      method: "Fetch.requestPaused",
      sessionId,
      params: { requestId: "q", request: { url } },
    });
  }
  const resume = async (sessionId) =>
    (await policy.send({ method: "Fetch.continueRequest", sessionId, params: { requestId: "q" } }))
      .method;
  pause("a", "http://site.example");
  pause("b", "http://remote.example:5001");
  assert.equal(await resume("a"), "Fetch.continueRequest");
  port = 5001;
  pause("a", "file:///tmp/private");
  assert.equal(await resume("b"), "Fetch.failRequest");
  assert.equal(await resume("a"), "Fetch.failRequest");
  assert.equal(await resume("a"), "Fetch.failRequest");
  for (const url of [
    "http://a:b@site.example",
    "https://site.example",
    "http://site.example",
    "javascript:alert()",
    "data:,hello",
  ])
    assert.equal(permits(url, [443, 80]), false);
});
test("Host frame grants cannot cross parent, origin, revision or page ownership", async () => {
  const worker = createRequire(
    require.resolve("../../../packages/browser-automation/package.json"),
  );
  const { outputFiles } = worker("esbuild").buildSync({
    entryPoints: [worker.resolve("./src/features/transfer.ts")],
    bundle: true,
    platform: "node",
    write: false,
    format: "cjs",
  });
  const candidate = { exports: {} };
  new Function("module", "exports", "require", outputFiles[0].text)(
    candidate,
    candidate.exports,
    worker,
  );
  const { transfer, frameAllowed } = candidate.exports;
  const main = {};
  const frame = {
    parentFrame: () => main,
    isDetached: () => false,
    url: () => "https://frame.example/a",
  };
  const sibling = { ...frame };
  const page = {
    mainFrame: () => main,
    url: () => "https://parent.example",
    isClosed: () => false,
    route: async () => {},
    on() {},
  };
  const input = {};
  const side = { input, page, snapshot: () => ({ owner: "human", identity: { controlEpoch: 1 } }) };
  const tab = { side, generation: 1 };
  const frameId = crypto.randomUUID();
  const params = {
    op: "authorizeFrameOrigin",
    frameId,
    revision: 1,
    origin: "https://frame.example",
    fence: { page: { pageId: "page" }, documentGeneration: 1 },
  };
  const ctx = {
    params,
    pageId: "page",
    method: "browser.transfer.command",
    window: input,
    pages: { tabs: new Map([["page", tab]]) },
    grants: new Map(),
    transferHooks: { frames: () => [{ frameId, frame, revision: 1 }] },
  };
  assert.equal((await transfer.handle(ctx)).rejected, undefined);
  assert(frameAllowed(frame));
  assert(!frameAllowed(sibling));
  tab.generation++;
  assert(!frameAllowed(frame));
});
