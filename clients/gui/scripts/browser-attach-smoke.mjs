import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  closeSmokeApplication,
  readFixtureHost,
  settleFixtureHostAfterQuit,
} from "./application-cleanup.mjs";
import { captureSmokeFailure } from "./smoke-navigation.mjs";
import { createScene, coreBin, gui, sendReady } from "./support/journey-fixture.mjs";
import { readCoreThread } from "./support/core-observation.mjs";
import { makeTempDir } from "./support/temp.mjs";

async function readSettledThread(core, count) {
  const deadline = performance.now() + 20000;
  do {
    const thread = await readCoreThread(core);
    assert(thread.turns.length <= count, "Unexpected extra turn");
    const turn = thread.turns[count - 1];
    if (turn?.status === "completed") return thread;
    if (turn) assert.equal(turn.status, "inProgress");
    await delay(100);
  } while (performance.now() < deadline);
  assert.fail(`Core did not complete turn ${count}`);
}

const ready = "NATIVE_BROWSER_INITIAL_REPLY";
const completed = "NATIVE_BROWSER_TOOL_REPLY";
const describeId = "native-browser-describe";
const observeId = "native-browser-observe";
const sentinel = "NATIVE_BROWSER_OBSERVATION_SENTINEL";
const querySecret = "SYNTHETIC_BROWSER_QUERY_SECRET";
const evidence = await makeTempDir("areal-browser-attach-");
let requests = 0;
let pageId;
const site = createServer((_request, response) => {
  requests++;
  response.setHeader("Content-Type", "text/html");
  response.end(`<!doctype html><title>Browser fixture</title>
    <h1 style="position:fixed;top:0;left:0">${sentinel}</h1>
    <input aria-label="Unsaved draft" id="draft" style="position:fixed;top:90px;left:0">
    <div style="height:1800px"></div>
    <script>globalThis.fixturePageMarker=crypto.randomUUID()</script>`);
});
const model = createServer(async (request, response) => {
  let raw = "";
  for await (const chunk of request) raw += chunk;
  const { messages = [], tools = [] } = JSON.parse(raw);
  const user = messages.findLastIndex(({ role }) => role === "user");
  const inspect = JSON.stringify(messages[user]?.content).includes("Inspect the current page");
  const toolResults = messages.slice(user + 1).filter(({ role }) => role === "tool");
  const sse = (delta, finish = null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  response.setHeader("Content-Type", "text/event-stream");
  if (
    inspect &&
    toolResults.length < 2 &&
    tools.some((tool) => tool.function?.name === "browser_v1")
  ) {
    const describing = toolResults.length === 0;
    response.write(
      sse({
        tool_calls: [
          {
            index: 0,
            id: describing ? describeId : observeId,
            type: "function",
            function: {
              name: "browser_v1",
              arguments: JSON.stringify(
                describing
                  ? { operation: "describe", parameters: {} }
                  : { operation: "observe", parameters: { pageId } },
              ),
            },
          },
        ],
      }) + sse({}, "tool_calls"),
    );
  } else {
    response.write(sse({ content: toolResults.length ? completed : ready }) + sse({}, "stop"));
  }
  response.end("data: [DONE]\n\n");
});
await Promise.all(
  [site, model].map((server) => new Promise((done) => server.listen(0, "127.0.0.1", done))),
);
const url = `http://127.0.0.1:${site.address().port}/?token=${querySecret}`;
const scene = await createScene("areal-native-browser-");
const result = {
  coreSha256: createHash("sha256")
    .update(await readFile(coreBin))
    .digest("hex"),
  scratch: scene.scratch,
};
let desktop, failure;
try {
  desktop = await scene.launchDesktop("web", model.address().port);
  const { app, page, env } = desktop;
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    const original = dialog.showMessageBox;
    dialog.showMessageBox = async (...args) =>
      args.at(-1)?.title === "允许本地开发站点" ? { response: 1 } : original(...args);
  }, scene.project);
  const categories = page.getByRole("button", { name: "项目分类" });
  if ((await categories.getAttribute("aria-expanded")) === "false") await categories.click();
  await page.getByRole("button", { name: "打开项目", exact: true }).click();
  const open = page.getByRole("menuitem").first();
  if (await open.isVisible()) await open.click();
  await page.getByRole("button", { name: "在项目 demo 中新建对话" }).click({ force: true });
  await page.getByRole("button", { name: /^选择模型/ }).click();
  await page.getByRole("radio", { name: "fixture", exact: true }).click();
  const input = page.getByTestId("chat-input").first();
  const send = async (text) => {
    await input.fill(text);
    await sendReady(page);
    await input.press("Enter");
  };
  await send("Create a conversation before opening the browser");
  await page.getByText(ready, { exact: false }).first().waitFor({ timeout: 60000 });
  const workbench = page.getByTestId("areal-workbench");
  const projectId = await workbench.getAttribute("data-project-id");
  const threadId = await workbench.getAttribute("data-thread-id");
  assert(projectId && threadId);
  const nativeState = await page.evaluate(() => window.arealDesktop.nativeState());
  assert.equal(nativeState.connection?.state, "ready");
  assert.deepEqual(nativeState.projects, [], "Native state carries no project summaries or turns");
  assert.equal(nativeState.library?.threads, undefined);
  const core = { binary: coreBin, env, gui, threadId, workspace: scene.project };
  const before = await readSettledThread(core, 1);

  await page.keyboard.press(process.platform === "darwin" ? "Meta+t" : "Control+t");
  await page.locator(".preview-panel").waitFor();
  await app.evaluate(({ app, BrowserWindow }) => {
    app.focus({ steal: true });
    BrowserWindow.getAllWindows()[0].focus();
  });
  const navigate = await page.evaluate(
    (target) => window.arealDesktop.preview({ operation: "navigate", ...target }),
    { projectId, threadId, url },
  );
  pageId = navigate?.browser?.pageId;
  assert(pageId, "Preview returns a browser page identity");
  const nativePageId = () =>
    app.evaluate(
      ({ webContents }, target) =>
        webContents.getAllWebContents().find((contents) => contents.getURL() === target)?.id,
      url,
    );
  const deadline = performance.now() + 20000;
  let webContentsId;
  do {
    webContentsId = await nativePageId();
    if (webContentsId && requests > 0) break;
    await delay(100);
  } while (performance.now() < deadline);
  assert(webContentsId, "Preview loads in an Electron WebContents");
  const originalRequests = requests;
  assert(originalRequests > 0);
  const pageState = (prepare = false) =>
    app.evaluate(
      async ({ webContents }, { id, prepare }) => {
        const contents = webContents.fromId(id);
        if (!contents) return null;
        if (prepare)
          await contents.executeJavaScript(
            "document.querySelector('#draft').value='UNSAVED_BROWSER_DRAFT';window.scrollTo(0,660)",
          );
        return contents.executeJavaScript(
          "({marker:globalThis.fixturePageMarker,draft:document.querySelector('#draft').value,scrollY})",
        );
      },
      { id: webContentsId, prepare },
    );
  const originalPage = await pageState(true);
  assert.ok(originalPage?.marker && originalPage.scrollY > 0);
  assert.equal(originalPage.draft, "UNSAVED_BROWSER_DRAFT");

  await send("Inspect the current page");
  const allow = page.getByRole("button", { name: "允许一次", exact: true });
  await allow.waitFor({ timeout: 60000 });
  await page.screenshot({ path: join(evidence, "approval.png") });
  await allow.click();
  await page.getByText(completed, { exact: false }).first().waitFor({ timeout: 60000 });
  const after = await readSettledThread(core, 2);
  assert.deepEqual(after.turns[0], before.turns[0]);
  const calls = after.turns[1].items.filter(
    (entry) => entry.type === "dynamicToolCall" && entry.tool === "browser_v1",
  );
  assert.deepEqual(
    calls.map(({ callId }) => callId),
    [describeId, observeId],
  );
  for (const call of calls) {
    assert.equal(call.status, "completed");
    assert.equal(call.execution?.outcome, "succeeded");
  }
  const description = JSON.parse(
    calls[0].contentItems.find(({ type }) => type === "inputText").text,
  );
  assert.equal(description.threadId, threadId);
  assert.equal(description.pageId, pageId);
  assert.ok(JSON.stringify(calls[1].contentItems).includes(sentinel));
  assert.ok(!JSON.stringify(after.turns[1]).includes(querySecret));
  assert.equal(await nativePageId(), webContentsId);
  assert.deepEqual(await pageState(), originalPage);
  assert.equal(requests, originalRequests, "Browser tool execution leaves the loaded page intact");
  result.threadId = threadId;
  result.pageId = pageId;
  result.webContentsId = webContentsId;
  result.toolCallIds = calls.map(({ callId }) => callId);
  result.pageState = originalPage;
  result.siteRequests = { before: originalRequests, after: requests };
  await page.screenshot({ path: join(evidence, "finished.png") });
} catch (error) {
  failure = error;
  if (desktop?.page) await captureSmokeFailure(desktop.page, evidence, error).catch(() => {});
} finally {
  if (desktop) {
    const pid = desktop.app.process().pid;
    const host = await readFixtureHost(desktop.env).catch((error) => {
      failure ??= error;
      return null;
    });
    try {
      await closeSmokeApplication(desktop.app);
      result.electronExit = { pid, code: desktop.app.process().exitCode };
    } catch (error) {
      result.electronCleanupError = error.message;
      failure ??= error;
    }
    try {
      assert(host, "fixture Host identity before quit");
      const receipt = await settleFixtureHostAfterQuit(coreBin, desktop.env, evidence, {
        pid,
        host,
      });
      assert.equal(receipt?.state, "completed", "original fixture Host stop is confirmed");
    } catch (error) {
      result.hostCleanupError = error.message;
      failure ??= error;
    }
  }
  await Promise.all(
    [site, model].map((server) => {
      server.closeAllConnections();
      return new Promise((done) => server.close(done));
    }),
  );
  result.failure = failure?.message ?? null;
  await writeFile(join(evidence, "result.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify({ evidence, passed: !failure }));
}
if (failure) throw failure;
