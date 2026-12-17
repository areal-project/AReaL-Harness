import { launchTestChromium } from "./support/test-browser-launch.mjs";
import { testBrowserArgs } from "./support/test-browser-args.mts";
import { startReadingFrameProbe, checkPauseFrames } from "./support/reading-frame-probe.mjs";
import { createReadingFixture } from "./conversation-reading-fixture.mjs";
import { hostCommandResult } from "./support/host-command-test-helper.mts";
import { readHostSnapshot } from "./support/host-observation.mts";
import { makeTempDir } from "./support/temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applicationFixture } from "./application-fixture.mjs";
import {
  assertApplicationStopped,
  cleanupSyntheticHostKeychain,
  closeSmokeApplication,
} from "./application-cleanup.mjs";
import { respondToSessionName } from "./model-fixture.mjs";
import {
  captureSmokeFailure,
  createProjectConversation,
  openSideChat,
} from "./smoke-navigation.mjs";

const gui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(gui, "../..");
const require = createRequire(join(gui, "app/package.json"));
const { _electron: electron } = require("playwright-core");

// 固定流式正文，仅替换同一轮终态。真实点击和原请求回执由下方 Electron 旅程覆盖。
async function checkPauseLayouts() {
  const fixture = await createReadingFixture({ pageCount: 0 });
  let browser;
  try {
    browser = await launchTestChromium(
      process.env.AREAL_GUI_TEST_BROWSER
        ? { executablePath: process.env.AREAL_GUI_TEST_BROWSER }
        : { channel: "chrome" },
    );
    for (const shape of [
      "first",
      "empty",
      "text",
      "tools-text",
      "tools-text-closed",
      "long-text",
      "long-text-holding",
    ]) {
      const page = await browser.newPage({ viewport: { width: 900, height: 650 } });
      try {
        const paragraphs = Array.from({ length: 64 }, (_, i) => "Visible paragraph " + i).join(
          "\n\n",
        );
        const user = {
          id: "prompt",
          type: "userMessage",
          content: [{ type: "text", text: "Pause here" }],
        };
        const reply = {
          id: "partial",
          type: "agentMessage",
          phase: "commentary",
          text: shape.startsWith("long") ? paragraphs : "Partial answer",
        };
        const live = {
          id: "active",
          status: "inProgress",
          startedAt: Math.floor(Date.now() / 1000) - 2,
          items: [
            user,
            ...(shape.startsWith("tools-text")
              ? [
                  {
                    id: "read",
                    type: "dynamicToolCall",
                    tool: "fs_read",
                    status: "completed",
                    success: true,
                    arguments: { path: "example.txt" },
                    contentItems: [],
                  },
                ]
              : []),
            ...(shape.includes("text") ? [reply] : []),
          ],
        };
        const history = { snapshotId: "pause", complete: true, nextCursor: null };
        const previous = {
          id: "previous",
          status: "completed",
          items: [
            { ...user, id: "older" },
            { ...reply, id: "answer", text: paragraphs, phase: "final_answer" },
          ],
        };
        const show = (turn) =>
          fixture.replaceObservation({
            thread: {
              id: "reading-thread",
              status: "active",
              turns: shape === "first" ? [turn] : [previous, turn],
            },
            history,
          });
        show(live);
        await page.goto(fixture.url);
        const reader = page.locator(".messages");
        const section = reader.locator('section[data-turn-id="active"]');
        await section.getByTestId("turn-activity").waitFor();
        await page.evaluate(() => document.fonts.ready);
        await page.waitForFunction(() => {
          const el = document.querySelector(".messages");
          return (
            el &&
            !el.querySelector("[data-reading-pending]") &&
            el.scrollHeight - el.clientHeight - el.scrollTop <= 2
          );
        });
        const disclosure = section.locator(".turn-progress-heading button[aria-expanded]");
        if (shape.endsWith("closed")) {
          await disclosure.press("Enter");
          await section.locator(".turn-progress-heading button[aria-expanded=false]").waitFor();
          await section.evaluate(async (element) => {
            await Promise.all(
              element
                .getAnimations({ subtree: true })
                .filter((animation) => animation.effect?.getComputedTiming().iterations === 1)
                .map((animation) => animation.finished.catch(() => {})),
            );
          });
        }
        if (shape.endsWith("holding")) {
          await reader.hover();
          await page.mouse.wheel(0, -230);
          await page.waitForFunction(() => {
            const el = document.querySelector(".messages");
            return el.scrollHeight - el.clientHeight - el.scrollTop > 200;
          });
        }
        const anchor = await section.evaluate((el) => {
          const viewport = el.closest(".messages").getBoundingClientRect();
          const items = [...el.querySelectorAll("[data-side-item-id]")];
          for (const node of items) {
            const rect = node.getBoundingClientRect();
            if (rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
            const blocks = [...node.querySelectorAll(".conversation-markdown p")];
            const index = blocks.findIndex(
              (p) =>
                p.getBoundingClientRect().top >= viewport.top &&
                p.getBoundingClientRect().bottom < viewport.bottom,
            );
            return {
              turnId: el.dataset.turnId,
              itemId: node.dataset.sideItemId,
              blockIndex: index < 0 ? null : index,
            };
          }
          throw Error("No visible pause anchor");
        });
        await startReadingFrameProbe(page, { anchor });
        show({ ...live, status: "interrupted", durationMs: 2000, interruption: "userPause" });
        await reader
          .locator('section[data-turn-id="active"][data-turn-status="interrupted"]')
          .waitFor();
        await checkPauseFrames(page, shape);
        assert.equal(
          await section
            .locator(
              ".turn-stop-heading, .message-branch-meta, .turn-activity, [data-testid=turn-elapsed]",
            )
            .count(),
          0,
        );
        if (shape.startsWith("tools-text")) {
          assert.equal(
            await disclosure.getAttribute("aria-expanded"),
            String(!shape.endsWith("closed")),
          );
          assert.equal(await section.locator(".turn-elapsed").count(), 0);
          if (shape.endsWith("closed")) {
            await disclosure.press("Space");
            await section.locator(".turn-progress-heading button[aria-expanded=true]").waitFor();
          }
        }
        if (shape.includes("text"))
          await section.getByText(reply.text.split("\n")[0], { exact: true }).waitFor();
        if (shape === "empty")
          assert.equal(await section.locator(":scope > :not(.user-message)").count(), 0);
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser?.close();
    await fixture.close();
  }
}

await checkPauseLayouts();
if (process.argv.includes("--reading-only")) process.exit(0);
const binary = process.env.AREAL_CORE_BIN;
const snapshotCompletion = process.env.AREAL_STOP_SNAPSHOT_COMPLETION === "1";
assert.ok(binary && isAbsolute(binary), "Set AREAL_CORE_BIN to an absolute fixed Core binary");
const scratch = await makeTempDir("stop-turn-");
const rust = process.argv.includes("--rust");
if (snapshotCompletion) assert.ok(rust, "Snapshot completion requires --rust");
if (rust && process.platform === "darwin") assert.equal(process.env.AREAL_TEST_HOST_KEYCHAIN, "1");
const workspace = join(scratch, "workspace");
await mkdir(workspace);
execFileSync("git", ["init", "-b", "main"], { cwd: workspace, stdio: "ignore" });
const env = { ...process.env };
for (const key of Object.keys(env))
  if (/^(AREAL_|OPENAI_|ANTHROPIC_)/.test(key) || key === "ELECTRON_RUN_AS_NODE") delete env[key];
Object.assign(env, {
  AREAL_CORE_BIN: binary,
  AREAL_CORE_CONFIG: join(scratch, "config.toml"),
  AREAL_CORE_HOME: join(scratch, "core"),
  AREAL_CORE_USER_HOME: join(scratch, "user"),
  AREAL_HARNESS_HOME: join(scratch, "harness"),
  AREAL_HARNESS_SERVICE_HOME: join(scratch, "registry"),
  AREAL_GUI_USER_DATA: join(scratch, "electron"),
  NO_PROXY: [env.NO_PROXY, "127.0.0.1,localhost,::1"].filter(Boolean).join(","),
  no_proxy: [env.no_proxy, "127.0.0.1,localhost,::1"].filter(Boolean).join(","),
});
if (rust) env.AREAL_TEST_HOST_KEYCHAIN = "1";
const requests = [],
  held = new Set(),
  errors = [],
  checks = [];
const server = createServer(async (request, response) => {
  try {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    if (respondToSessionName(body, response)) return;
    requests.push(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "STOP_TURN_STREAMING" }, finish_reason: null }] })}\n\n`,
    );
    held.add(response);
    response.on("close", () => held.delete(response));
  } catch (error) {
    errors.push(error.stack);
    response.destroy();
  }
});
const commandLog = join(scratch, "commands.jsonl");
const receiptGate = join(scratch, "receipt.gate");
const omittedCompletionLog = join(scratch, "omitted-completions.jsonl");
const bootstrap = `
const { SharedCoreBackend } = require(${JSON.stringify(join(gui, "app/src/core/service-client.cjs"))});
const { appendFileSync, existsSync } = require('node:fs');
const command = SharedCoreBackend.prototype.command;
const accept = SharedCoreBackend.prototype.acceptLifecycleReceipt;
SharedCoreBackend.prototype.command = async function(name, request) {
  try {
    const value = await command.call(this, name, request);
    appendFileSync(${JSON.stringify(commandLog)}, JSON.stringify({ name, request, ok: true }) + '\\n');
    return value;
  } catch (error) {
    appendFileSync(${JSON.stringify(commandLog)}, JSON.stringify({ name, request, error: error.message }) + '\\n');
    throw error;
  }
};
SharedCoreBackend.prototype.acceptLifecycleReceipt = async function(reference, receipt) {
  if (reference.kind === 'interruptTurn' && receipt.phase === 'completed') {
    appendFileSync(${JSON.stringify(commandLog)}, JSON.stringify({ receiptHeld: reference.requestId }) + '\\n');
    const deadline = Date.now() + 45000;
    while (existsSync(${JSON.stringify(receiptGate)})) {
      if (Date.now() > deadline) throw new Error('Fixture receipt gate was not released');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  return accept.call(this, reference, receipt);
};
`;
const hash = async () =>
  createHash("sha256")
    .update(await readFile(binary))
    .digest("hex");
const coreHash = await hash();
const source = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const guiDiffHash = createHash("sha256")
  .update(execFileSync("git", ["diff", "HEAD", "--", "clients/gui"], { cwd: root }))
  .digest("hex");
let application,
  app,
  page,
  metadata,
  primaryThreadId,
  passed = false,
  failure,
  cleanup;
const snapshot = () => readHostSnapshot(page);
const nativeLifecycle = () =>
  page.evaluate(async () => (await window.arealDesktop.nativeState()).lifecycle);
async function acceptedCompletionReads(projectId, threadId, completionId) {
  const imports = join(env.AREAL_HARNESS_SERVICE_HOME, "host/imports");
  const migrations = await readdir(imports).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const sources = (
    await Promise.all(
      migrations.map(async (name) => {
        const record = await readFile(join(imports, name, "record.json"), "utf8")
          .then(JSON.parse)
          .catch((error) => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
        return record?.phase === "committed" && record.source?.profile === env.AREAL_GUI_USER_DATA
          ? record.sourceId
          : null;
      }),
    )
  ).filter(Boolean);
  assert.equal(new Set(sources).size, 1, "Fixture profile has one committed Host source");
  const params = {
    completionId,
    operation: "readThread",
    projectId,
    read: true,
    sourceId: sources[0],
    threadId,
  };
  const digest = createHash("sha256")
    .update(JSON.stringify(["library.command", params]))
    .digest("hex");
  const directory = join(env.AREAL_HARNESS_SERVICE_HOME, "host/journals/records");
  const records = await readdir(directory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const outcomes = await Promise.all(
    records.map(async (name) => {
      const record = JSON.parse(await readFile(join(directory, name), "utf8"));
      return Object.values(record.snapshot?.outcomes ?? {});
    }),
  );
  const key = `${projectId}:${threadId}`;
  return outcomes.flat().filter((outcome) => {
    const item = outcome.receipt?.threads?.[key];
    return (
      outcome.method === "library.command" &&
      outcome.admissionState === "accepted" &&
      outcome.submissionUnknown === false &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(outcome.commandId) &&
      outcome.semanticDigest === digest &&
      item?.completionId === completionId &&
      item.unread === false
    );
  });
}
const project = (value) => value.projects.find((item) => item.root === workspace);
const current = (value) => {
  return project(value)?.state?.threads[primaryThreadId];
};
const until = async (read, label) => {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw Error(`Timeout: ${label}`);
};
console.log("Stop turn evidence:", scratch);
try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeFile(
    env.AREAL_CORE_CONFIG,
    `schema_version=1\n[model]\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:${server.address().port}/v1/chat/completions"\n`,
  );
  await writeFile(receiptGate, "held");
  application = await applicationFixture(gui, join(scratch, "app"), bootstrap);
  app = await electron.launch({
    executablePath: require("electron"),
    args: testBrowserArgs([application.path]),
    env,
    timeout: 120000,
  });
  app.process().stderr.on("data", (chunk) => {
    void writeFile(join(scratch, "electron.log"), chunk, { flag: "a" });
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(20000);
  page.on("pageerror", (error) => errors.push(error.stack));
  await page.getByTestId("areal-workbench").waitFor({ timeout: 120000 });
  await until(async () => (await snapshot()).connection?.state === "ready", "Desktop ready");
  if (rust) {
    const stop = JSON.parse(
      execFileSync(binary, ["host", "stop", "--cancel", "--json"], {
        env: { ...env, AREAL_HARNESS_HOME: env.AREAL_HARNESS_SERVICE_HOME },
        encoding: "utf8",
      }),
    );
    await writeFile(join(scratch, "rust-bootstrap-stop.json"), JSON.stringify(stop, null, 2));
    assert.equal(stop.state, "completed");
    assert.ok(stop.projects.every((project) => project.receipt?.state === "completed"));
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 0 });
    });
    await closeSmokeApplication(app);
    await assertApplicationStopped(binary, env, null);
    app = await electron.launch({
      executablePath: require("electron"),
      args: testBrowserArgs([application.path]),
      env,
      timeout: 120000,
    });
    app.process().stderr.on("data", (chunk) => {
      void writeFile(join(scratch, "electron.log"), chunk, { flag: "a" });
    });
    page = await app.firstWindow();
    page.setDefaultTimeout(20000);
    page.on("pageerror", (error) => errors.push(error.stack));
    await page.getByTestId("areal-workbench").waitFor({ timeout: 120000 });
    await until(async () => (await snapshot()).connection?.state === "ready", "Rust desktop ready");
    await until(async () => {
      const record = await readFile(
        join(env.AREAL_HARNESS_SERVICE_HOME, "workbench/backend-launch.json"),
        "utf8",
      )
        .then(JSON.parse)
        .catch(() => null);
      return record !== null;
    }, "Host backend launch record");
  }
  if (snapshotCompletion) {
    await page.addInitScript(() => {
      const NativeWebSocket = window.WebSocket;
      const fixture = (window.__stopSnapshotFixture = {
        sessions: [],
        target: null,
        omitted: null,
        recovered: null,
        candidates: [],
      });
      window.WebSocket = class extends NativeWebSocket {
        constructor(...args) {
          super(...args);
          const pending = new Map();
          this.__stopPending = pending;
          this.addEventListener("close", () => {
            fixture.sessions = fixture.sessions.filter(
              (entry) => entry.socket !== this.__stopSocket,
            );
          });
          this.__stopSocket = crypto.randomUUID();
          this.addEventListener(
            "message",
            (event) => {
              if (typeof event.data !== "string") return;
              let message;
              try {
                message = JSON.parse(event.data);
              } catch {
                return;
              }
              if (pending.has(String(message.id))) {
                const request = pending.get(String(message.id));
                pending.delete(String(message.id));
                const result = message.result;
                if (result?.view !== "conversation" || result.threadId !== request.threadId) return;
                const identity = {
                  projectId: result.projectId,
                  serviceGeneration: result.serviceGeneration,
                  connectionId: result.connectionId,
                  subscriptionId: result.subscriptionId,
                  threadId: result.threadId,
                };
                fixture.sessions.push({ ...identity, socket: this.__stopSocket });
                const target = fixture.target;
                const turn = result.snapshot?.thread?.turns?.find(
                  (item) => item.id === target?.turnId,
                );
                if (
                  fixture.omitted &&
                  target &&
                  identity.projectId === target.projectId &&
                  identity.serviceGeneration === target.serviceGeneration &&
                  identity.threadId === target.threadId &&
                  identity.connectionId !== target.connectionId &&
                  turn?.status === "interrupted"
                ) {
                  fixture.recovered = { ...identity, turnId: turn.id, status: turn.status };
                }
                return;
              }
              const value = message.params;
              const target = fixture.target;
              if (
                target &&
                message.method === "session.updated" &&
                fixture.candidates.length < 64
              ) {
                fixture.candidates.push({
                  projectId: value?.projectId,
                  serviceGeneration: value?.serviceGeneration,
                  connectionId: value?.connectionId,
                  subscriptionId: value?.subscriptionId,
                  threadId: value?.threadId,
                  turns: value?.patch?.turns?.map((turn) => ({
                    id: turn.id,
                    status: turn.head?.status,
                  })),
                });
              }
              if (
                !target ||
                fixture.omitted ||
                message.method !== "session.updated" ||
                value?.projectId !== target.projectId ||
                value.serviceGeneration !== target.serviceGeneration ||
                value.connectionId !== target.connectionId ||
                value.subscriptionId !== target.subscriptionId ||
                value.threadId !== target.threadId
              )
                return;
              const turn = value.patch?.turns?.find(
                (item) => item.id === target.turnId && item.head?.status === "interrupted",
              );
              if (!turn) return;
              fixture.omitted = {
                ...target,
                turnId: turn.id,
                sequence: value.sequence,
                status: turn.head.status,
              };
              event.stopImmediatePropagation();
              this.close();
            },
            true,
          );
        }
        send(data) {
          if (typeof data === "string") {
            try {
              const request = JSON.parse(data);
              if (request.method === "session.open" && request.params?.view === "conversation")
                pendingFor(this).set(String(request.id), request.params);
            } catch {
              /* 非 Host 请求原样发送。 */
            }
          }
          return super.send(data);
        }
      };
      function pendingFor(socket) {
        return socket.__stopPending;
      }
    });
    await page.reload();
    await page.getByTestId("areal-workbench").waitFor({ timeout: 120000 });
    await until(
      async () => (await snapshot()).connection?.state === "ready",
      "Snapshot Renderer ready",
    );
  }
  // Rust Host 管理项目代际，旧桌面服务文件不是其身份。
  metadata = rust
    ? null
    : JSON.parse(await readFile(join(env.AREAL_CORE_HOME, "service.json"), "utf8"));
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, workspace);
  await page.getByRole("button", { name: "不在项目中工作", exact: true }).click();
  await page.getByRole("menuitem", { name: "新建项目", exact: true }).click();
  await until(async () => project(await snapshot())?.state?.connected, "Project ready");
  await createProjectConversation(page, "workspace");
  await until(async () => {
    const target = project(await snapshot());
    return (
      target &&
      (await page.getByTestId("areal-workbench").getAttribute("data-project-id")) === target.id
    );
  }, "selected workspace conversation");
  await page.getByTestId("chat-input").fill("Keep streaming until I pause.");
  await page.getByTestId("chat-send-button").click();
  primaryThreadId = await until(async () => {
    const id = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
    return id && project(await snapshot())?.state?.threads[id] ? id : null;
  }, "submitted workspace thread identity");
  await until(
    async () =>
      current(await snapshot())
        ?.turns.at(-1)
        ?.items.some(
          (item) => item.type === "agentMessage" && item.text?.includes("STOP_TURN_STREAMING"),
        ),
    "Streaming reply",
  );
  if (snapshotCompletion) {
    const streaming = await snapshot();
    const selected = project(streaming);
    assert.equal(
      current(streaming).turns.at(-1).status,
      "inProgress",
      "Original Turn is active before dropping its terminal update",
    );
    const { HostClient } = require("@areal/client/node");
    const host = new HostClient();
    let binding;
    try {
      await host.connect(env.AREAL_HARNESS_SERVICE_HOME);
      const source = await host.sourceState({
        profile: env.AREAL_GUI_USER_DATA,
        coreHome: env.AREAL_CORE_HOME,
        legacyServiceHome: env.AREAL_HARNESS_SERVICE_HOME,
      });
      const matches = source.bindings.filter(
        (entry) => entry.alias.legacyProjectId === selected.id && entry.workspace === workspace,
      );
      assert.equal(matches.length, 1, "Original workspace has one Host binding");
      [binding] = matches;
    } finally {
      host.close();
    }
    const target = {
      projectId: binding.projectId,
      serviceGeneration: selected.core.serviceGeneration,
      threadId: primaryThreadId,
      turnId: current(streaming).turns.at(-1).id,
    };
    assert.ok(Object.values(target).every((value) => typeof value === "string" && value.length));
    const armed = await until(
      () =>
        page.evaluate((identity) => {
          const fixture = window.__stopSnapshotFixture;
          const session = fixture?.sessions.findLast(
            (entry) =>
              entry.projectId === identity.projectId &&
              entry.serviceGeneration === identity.serviceGeneration &&
              entry.threadId === identity.threadId &&
              entry.connectionId &&
              entry.subscriptionId,
          );
          if (!session) return null;
          fixture.target = {
            ...identity,
            connectionId: session.connectionId,
            subscriptionId: session.subscriptionId,
          };
          return fixture.target;
        }, target),
      "Original Renderer session identity",
    );
    await writeFile(join(scratch, "snapshot-target.json"), JSON.stringify(armed, null, 2));
  }
  await page.bringToFront();
  const originalTurnId = current(await snapshot()).turns.at(-1).id;
  const originalSection = 'section[data-turn-id="' + originalTurnId + '"]';
  await page.locator(originalSection + " .user-message").waitFor();
  await startReadingFrameProbe(page, { anchor: { selector: originalSection + " .user-bubble" } });
  await page.getByRole("button", { name: "暂停执行", exact: true }).click();
  await until(
    async () => current(await snapshot())?.turns.at(-1)?.status === "interrupted",
    "Core interrupted",
  );
  await until(() => held.size === 0, "Provider stream closed");
  await until(
    async () => (await readFile(commandLog, "utf8")).includes("receiptHeld"),
    "Completed receipt held",
  );
  const stoppedSection = page.locator(originalSection + '[data-turn-status="interrupted"]');
  await stoppedSection.waitFor();
  await checkPauseFrames(page, "Electron first turn");
  assert.equal(
    await stoppedSection
      .locator(".turn-stop-heading, .message-branch-meta, [data-testid=timeline-continue-button]")
      .count(),
    0,
  );
  assert.equal(await stoppedSection.getByText(/本轮已停止|执行已暂停|工作了/).count(), 0);
  assert.equal(await page.locator(".turn-execution [role='status']").count(), 0);
  assert.equal(await page.getByText(/^命令资源/).count(), 0);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await until(async () => {
    const value = await snapshot();
    const stopped = current(value);
    return (
      stopped &&
      value.library.threads[`${project(value).id}:${stopped.id}`]?.completionId ===
        stopped.turns.at(-1)?.id
    );
  }, "Paused completion recorded");
  const pending = await snapshot();
  const stoppedThread = current(pending);
  const projectId = project(pending).id;
  const turnId = stoppedThread.turns.at(-1).id;
  if (snapshotCompletion) {
    const evidence = await until(async () => {
      const fixture = await page.evaluate(() => window.__stopSnapshotFixture);
      return fixture?.omitted && fixture.recovered ? fixture : null;
    }, "original terminal frame omitted and original session recovered");
    await writeFile(omittedCompletionLog, `${JSON.stringify(evidence, null, 2)}\n`);
    assert.equal(evidence.omitted.threadId, stoppedThread.id);
    assert.equal(evidence.omitted.turnId, turnId);
    assert.equal(evidence.recovered.threadId, stoppedThread.id);
    assert.equal(evidence.recovered.turnId, turnId);
    assert.equal(evidence.recovered.projectId, evidence.omitted.projectId);
    assert.equal(evidence.recovered.serviceGeneration, evidence.omitted.serviceGeneration);
    assert.notEqual(evidence.recovered.connectionId, evidence.omitted.connectionId);
    assert.notEqual(evidence.recovered.subscriptionId, evidence.omitted.subscriptionId);
  }

  assert.equal(pending.library.threads[`${projectId}:${stoppedThread.id}`].completionId, turnId);
  assert.equal(
    (await nativeLifecycle()).operations.some(
      (operation) =>
        operation.kind === "interruptTurn" &&
        operation.turnId === turnId &&
        operation.phase === "admissionUnconfirmed",
    ),
    true,
    "Original stop receipt remains unconfirmed at the render barrier",
  );
  await page.screenshot({ path: join(scratch, "after-stop.png") });
  await writeFile(join(scratch, "after-stop.json"), JSON.stringify(await snapshot(), null, 2));
  const stoppedBody = await page.locator("body").innerText();
  console.log(
    /此任务的原后台操作尚未结算/.test(stoppedBody)
      ? "FAIL: pause shows 此任务的原后台操作尚未结算，请检查原请求"
      : "PASS: pause shows no lifecycle error",
  );
  assert.doesNotMatch(
    stoppedBody,
    /此任务的原后台操作尚未结算/,
    "Stopping a turn must not show a stale lifecycle error",
  );
  const viewId = "pause-history-view";
  const generation = stoppedThread.displayHistory?.viewGeneration;
  assert.ok(generation, "The interrupted thread has an observed history window");
  await page.evaluate(
    async ({ viewId, generation }) => {
      const { reads } = globalThis[Symbol.for("areal.host.read")];
      await reads.acquire(viewId, generation);
      try {
        await reads.loadOlder(undefined, generation);
      } finally {
        await reads.release(viewId, generation);
      }
    },
    { viewId, generation },
  );
  await assert.rejects(
    page.evaluate(
      ({ projectId, threadId }) =>
        globalThis[Symbol.for("areal.host.read")].reads.loadItem("absent-item", {
          projectId,
          threadId,
        }),
      { projectId, threadId: stoppedThread.id },
    ),
    /History item unavailable/,
    "The history reader handles the missing item during interruption settlement",
  );
  const unconfirmedSend = await hostCommandResult(page, "send", {
    projectId,
    threadId: stoppedThread.id,
    text: "Must remain blocked until original receipt arrives.",
  });
  assert.equal(unconfirmedSend.ok, false, "Unconfirmed interruption still guards new execution");
  assert.equal(unconfirmedSend.error.code, "LIFECYCLE_INCOMPLETE");
  assert.equal(requests.length, 1, "Blocked send never reaches the model");
  const followup = "Continue with a new message after pause.";
  const draftKey = `areal-gui:draft:${projectId}:${stoppedThread.id}`;
  const continueDisabled = await page.getByTestId("chat-continue-button").isDisabled();
  await page.getByTestId("chat-input").fill(followup);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  const beforeFollowup = await snapshot();
  const sendDisabled = await page.getByTestId("chat-send-button").isDisabled();
  await writeFile(
    join(scratch, "before-followup.json"),
    JSON.stringify(
      { snapshot: beforeFollowup, sendDisabled, providerRequests: requests.length },
      null,
      2,
    ),
  );
  await page.screenshot({ path: join(scratch, "before-followup.png") });
  assert.equal(
    (await nativeLifecycle()).operations.some(
      (operation) =>
        operation.kind === "interruptTurn" &&
        operation.turnId === turnId &&
        operation.phase === "admissionUnconfirmed",
    ),
    true,
    "Terminal Core turn still awaits its original interruption receipt",
  );
  assert.equal(
    sendDisabled,
    true,
    "Follow-up submission waits for the original interruption receipt after the turn becomes terminal",
  );
  assert.equal(
    continueDisabled,
    true,
    "Empty-draft continuation waits for the same original interruption receipt",
  );
  await page.getByTestId("chat-input").press("Enter");
  await page
    .getByTestId("chat-input")
    .press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  assert.equal(
    (await page.getByTestId("chat-input").textContent()).trim(),
    followup,
    "Enter preserves the visible follow-up draft while interruption settlement is pending",
  );
  await openSideChat(page);
  const preservedDraft = await page.evaluate((key) => localStorage.getItem(key), draftKey);
  assert.equal(
    preservedDraft?.trim(),
    followup,
    "Enter preserves the follow-up draft while interruption settlement is pending",
  );
  const sideDraft = page.getByTestId("side-chat-input");
  await sideDraft.fill("Side draft while the original project pause is pending.");
  assert.equal(
    await page.getByTestId("side-chat-send").isDisabled(),
    true,
    "The same project interruption also blocks Side submission",
  );
  await sideDraft.press("Enter");
  await page.screenshot({ path: join(scratch, "pending-side-draft.png") });
  const childId = await page
    .getByTestId("side-chat-pane")
    .filter({ visible: true })
    .getAttribute("data-thread-id");
  assert.equal(
    project(await snapshot()).state.threads[childId].turns.length,
    0,
    "Pending interruption keeps the eager child empty",
  );
  await page.getByRole("button", { name: "关闭面板", exact: true }).click();
  assert.equal(
    (await page.getByTestId("chat-input").innerText()).trim(),
    followup,
    "Returning from Side preserves the pending main draft",
  );
  const beforeRelease = (await readFile(commandLog, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse);
  assert.equal(
    beforeRelease.filter((item) => item.name === "send").length,
    2,
    "Enter submits no command while the original interruption receipt is pending",
  );
  const childCreates = beforeRelease.filter(
    (item) => item.name === "side" && item.request.operation === "create",
  );
  assert.equal(childCreates.length, 1, "Opening Side admits one distinct empty child");
  assert.equal(
    childCreates[0].request.firstInput,
    undefined,
    "Pending project interruption admits no child first input",
  );
  assert.equal(
    beforeRelease.filter((item) => item.name === "side" && item.request.operation === "send")
      .length,
    0,
    "Pending project interruption does not submit a Side turn",
  );
  assert.equal(requests.length, 1, "Pending interruption admits no follow-up model request");
  assert.doesNotMatch(
    await page.locator("body").innerText(),
    /此任务的原后台操作尚未结算/,
    "Waiting to send must not surface a lifecycle rejection",
  );
  if (rust)
    assert.equal(
      (await acceptedCompletionReads(projectId, stoppedThread.id, turnId)).length,
      0,
      "No completion read is accepted before the original stop settles",
    );
  await rm(receiptGate);
  await until(
    async () =>
      rust
        ? (await acceptedCompletionReads(projectId, stoppedThread.id, turnId)).length > 0 &&
          (await snapshot()).library.threads[`${projectId}:${stoppedThread.id}`]?.unread === false
        : (await readFile(commandLog, "utf8"))
            .split("\n")
            .filter(Boolean)
            .map(JSON.parse)
            .some(
              (item) =>
                item.name === "library" &&
                item.request.operation === "readThread" &&
                item.request.completionId &&
                item.ok,
            ),
    "Automatic read after settlement",
  );
  assert.equal(
    (await snapshot()).library.threads[`${projectId}:${stoppedThread.id}`].unread,
    false,
    "Settled completion becomes read",
  );
  assert.ok(
    (await nativeLifecycle()).operations.some(
      (operation) =>
        operation.kind === "interruptTurn" &&
        operation.turnId === turnId &&
        operation.phase === "completed",
    ),
    "Original interruption has settled before the completion read",
  );
  const commands = (await readFile(commandLog, "utf8")).split("\n").filter(Boolean).map(JSON.parse);
  const stopCommands = commands.filter((item) => item.name === "stop");
  assert.equal(stopCommands.length, 1, "Original stop is never replayed");
  assert.equal(
    stopCommands[0].request.turnId,
    turnId,
    "Original stop keeps its exact turn identity",
  );
  assert.equal(
    commands.filter(
      (item) => item.name === "library" && item.request.completionId === turnId && item.error,
    ).length,
    0,
    "Automatic completion read is deferred until settlement",
  );
  const historyCommands = commands.filter((item) => item.name === "history");
  assert.equal(
    historyCommands.some((item) => item.error),
    false,
    "History view lifecycle never becomes a rejected execution command",
  );
  const markUnread = await hostCommandResult(page, "library", {
    operation: "readThread",
    projectId,
    threadId: stoppedThread.id,
    read: false,
  });
  assert.equal(markUnread.ok, true, "Explicit unread change is accepted after settlement");
  for (let attempt = 0; attempt < 2; attempt++) {
    const observed = await hostCommandResult(page, "open", {
      projectId,
      threadId: stoppedThread.id,
    });
    assert.equal(observed.ok, true, "The same terminal history can be observed again");
  }
  const repeated = (await snapshot()).library.threads[`${projectId}:${stoppedThread.id}`];
  assert.equal(
    repeated.completionId,
    turnId,
    "Re-observing terminal history keeps the exact completion",
  );
  assert.equal(repeated.unread, true, "Re-observing the same completion preserves explicit unread");
  await until(
    async () => !(await page.getByTestId("chat-send-button").isDisabled()),
    "Follow-up submission enabled after original receipt settlement",
  );
  assert.equal(
    await page.evaluate((key) => localStorage.getItem(key), draftKey),
    preservedDraft,
    "Settling the interruption preserves the draft without automatically submitting it",
  );
  assert.equal(requests.length, 1, "Receipt settlement does not replay the follow-up");
  await page.getByTestId("chat-send-button").click();
  await until(
    async () =>
      requests.length === 2 ||
      (await page.locator("body").innerText()).includes("此任务的原后台操作尚未结算"),
    "Next send or lifecycle error",
  );
  assert.doesNotMatch(
    await page.locator("body").innerText(),
    /此任务的原后台操作尚未结算/,
    "Stopping a turn must not show a stale lifecycle error",
  );
  assert.equal(requests.length, 2, "A settled pause permits the next user message");
  await until(
    async () =>
      (await readFile(commandLog, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse)
        .some((item) => item.name === "send" && item.request.text === preservedDraft && item.ok),
    "Preserved follow-up accepted after settlement",
  );
  const settledCommands = (await readFile(commandLog, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse);
  assert.equal(
    settledCommands.filter(
      (item) => item.name === "send" && item.request.text === preservedDraft && item.ok,
    ).length,
    1,
    "The preserved follow-up is accepted exactly once",
  );
  assert.equal(
    settledCommands.filter((item) => item.name === "stop").length,
    1,
    "Follow-up admission does not resubmit the original interruption",
  );
  checks.push(
    "UI pause interrupts Core, closes the model stream, and permits the next message without a lifecycle error",
  );
  console.log("PASS: pause permits the next message without a lifecycle error");
  assert.deepEqual(errors, [], "No renderer or model fixture errors");
  passed = true;
} catch (error) {
  failure = error.stack;
  console.error(error.message);
  if (page) {
    if (snapshotCompletion) {
      const fixture = await page.evaluate(() => window.__stopSnapshotFixture).catch(() => null);
      await writeFile(omittedCompletionLog, `${JSON.stringify(fixture, null, 2)}\n`).catch(
        () => {},
      );
    }
    await writeFile(
      join(scratch, "failure-snapshot.json"),
      JSON.stringify(await snapshot(), null, 2),
    ).catch(() => {});
    await captureSmokeFailure(page, scratch, error);
  }
} finally {
  await rm(receiptGate, { force: true });
  if (app) {
    await app
      .evaluate(({ dialog }) => {
        dialog.showMessageBox = async (...args) => ({
          response: ["确认取消后台任务？", "退出 AReaL Harness？"].includes(args.at(-1).message)
            ? 1
            : (args.at(-1).cancelId ?? 0),
        });
      })
      .catch(() => {});
    await app.evaluate(({ app }) => app.quit()).catch(() => {});
  }
  await application?.close();
  try {
    if (!rust) await assertApplicationStopped(binary, env, metadata);
    cleanup = "passed";
  } catch (error) {
    cleanup = error.stack;
    passed = false;
  }
  if (rust) {
    try {
      const stop = JSON.parse(
        execFileSync(binary, ["host", "stop", "--cancel", "--json"], {
          env: { ...env, AREAL_HARNESS_HOME: env.AREAL_HARNESS_SERVICE_HOME },
          encoding: "utf8",
        }),
      );
      await writeFile(join(scratch, "rust-final-stop.json"), JSON.stringify(stop, null, 2));
      assert.equal(stop.state, "completed");
      assert.ok(stop.projects.every((project) => project.receipt?.state === "completed"));
      await assertApplicationStopped(binary, env, null);
      const entries = await cleanupSyntheticHostKeychain(env.AREAL_HARNESS_SERVICE_HOME, scratch);
      await writeFile(
        join(scratch, "synthetic-keychain-cleanup.json"),
        JSON.stringify(entries, null, 2),
      );
    } catch (error) {
      errors.push(`Rust cleanup: ${error.message}`);
      passed = false;
    }
  }
  for (const response of held) response.destroy();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  assert.equal(await hash(), coreHash, "Core binary stays unchanged");
  await writeFile(
    join(scratch, "manifest.json"),
    JSON.stringify(
      {
        passed,
        source,
        guiDiffHash,
        binary,
        coreHash,
        snapshotCompletion,
        checks,
        failure,
        cleanup,
        errors,
        boundaries:
          "Source Electron and real Core. Deterministic loopback model. A file barrier holds the completed stop receipt through the paused UI render, then explicitly releases it. Optional fixture drops the original terminal session update on the Renderer Host WebSocket, then verifies the same thread and turn in a reconnected authoritative snapshot. History handler and unread checks also use the public bridge. Native folder picker stubbed. No packaged app or physical input.",
      },
      null,
      2,
    ),
  );
  console.log("Stop turn result:", passed ? "PASS" : "FAIL");
  if (!passed) process.exitCode = 1;
}
