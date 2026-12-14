"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createRequire } = require("node:module");
const { resolve } = require("node:path");
const { buildSync } = createRequire(resolve(__dirname, "../packages/client/package.json"))(
  "esbuild",
);

const source = buildSync({
  entryPoints: [resolve(__dirname, "../renderer/src/host-browser/desktop.ts")],
  bundle: true,
  platform: "browser",
  format: "esm",
  write: false,
  jsx: "automatic",
  define: {
    "process.env.NODE_ENV": '"production"',
    "import.meta.env.DEV": "false",
    "import.meta.env.BASE_URL": "'/'",
  },
  loader: { ".png": "dataurl", ".svg": "dataurl", ".css": "empty", ".woff2": "empty" },
}).outputFiles[0].contents;
const desktop = import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));

async function fixture() {
  const { desktopBrowser } = await desktop;
  const owner = { projectId: "p", threadId: "t" };
  let serviceGeneration = "one";
  const provider = desktopBrowser((projectId, threadId) =>
    projectId === "p" ? { projectId, threadId, serviceGeneration } : undefined,
  );
  const writes = [];
  const transport = {
    async write(method, params, context, commandId) {
      writes.push(method);
      const { target } = params;
      assert.equal(method, "browser.session.open");
      assert.equal(target.serviceGeneration, context.serviceGeneration);
      const page = { target, pageId: "page", sessionId: "session" };
      return {
        admissionState: "accepted",
        commandId,
        state: {
          revision: 1,
          owner: "agent",
          phase: "ready",
          fence: { page, documentGeneration: 1 },
        },
      };
    },
  };
  provider.channel.connect(transport);
  const preview = (operation, params = {}) =>
    provider.services.preview({ ...owner, operation, ...params });
  return {
    provider,
    owner,
    preview,
    writes,
    replace() {
      serviceGeneration = "two";
    },
    reconnect() {
      provider.channel.connect(transport);
    },
  };
}

test("first open uses one Host command and waits for explicit takeover before mutation", async () => {
  const { preview, writes } = await fixture();
  const result = await preview("openLink", { url: "https://site.example/" });
  assert.equal(result.workspace.selectedPageId, "page");
  assert.equal(result.browser.control, "agent");
  assert.equal(result.browser.url, "https://site.example/");
  await assert.rejects(preview("newPage"), /takeover/);
  await assert.rejects(
    preview("navigate", { pageId: "page", url: "https://site.example/" }),
    /takeover/,
  );
  assert.deepEqual(writes, ["browser.session.open"]);
});

test("pages are isolated by project, thread, service generation and transport", async () => {
  const { preview, replace, reconnect } = await fixture();
  await preview("newPage");
  assert.equal((await preview("state", { projectId: "other" })).browser, null);
  assert.equal((await preview("state", { threadId: "other" })).browser, null);
  assert.equal((await preview("state")).browser.pageId, "page");
  replace();
  assert.equal((await preview("state")).browser, null);
  await preview("newPage");
  reconnect();
  assert.equal((await preview("state")).browser, null);
});

test("HTML registration rejects absolute paths, traversal and unsupported files before dispatch", async () => {
  const { provider, owner, writes } = await fixture();
  for (const path of [
    "/private/a.html",
    "../a.html",
    "file:///a.html",
    "a/../b.html",
    "document.txt",
  ])
    await assert.rejects(provider.openHtml(owner.projectId, owner.threadId, path), /FORBIDDEN/);
  assert.deepEqual(writes, []);
});
