import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { hostEnvironment } from "@areal/client/node";
import { readFixtureHost } from "./application-cleanup.mjs";
import { respondToPromptPrediction, respondToSessionName } from "./model-fixture.mjs";
import { callHost } from "./support/host-command-test-helper.mts";
import { withCore } from "./support/core-observation.mjs";
import { until } from "./support/desktop-fixture.mjs";
import { readHostSnapshot } from "./support/host-observation.mts";
import { installHostTransportBarrier } from "./support/host-transport-barrier.mjs";
import {
  approveWebWorkbench,
  coreBin,
  gui,
  sendReady,
  startWebWorkbenchHost,
  submitProjectPath,
} from "./support/journey-fixture.mjs";
import { elapsed, observePageErrors, runProbe, services } from "./support/real-host-probe.mjs";
import { launchTestChromium } from "./support/test-browser-launch.mjs";

const scenarios = [
  ...Array(4).fill("stream"),
  ...Array(4).fill("escape"),
  ...Array(4).fill("immediate"),
  "approval",
  "approval",
  "question",
  "question",
  "disconnect",
  "disconnect",
  "final",
  "final",
];
function chunk(delta, finish_reason = null) {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
}

async function startModel() {
  const calls = [];
  const errors = [];
  let expected = null;
  const server = createServer(async (request, response) => {
    try {
      let raw = "";
      for await (const data of request) raw += data;
      const body = JSON.parse(raw);
      if (respondToSessionName(body, response) || respondToPromptPrediction(body, response)) return;
      const step = expected;
      expected = null;
      assert.ok(step, "unexpected model dispatch");
      const { phase, kind, a, b, explicit, index } = step;
      const context = JSON.stringify(body.messages);
      assert.ok(
        context.includes(phase === "B" && explicit ? b : a),
        "model received original prompt",
      );
      calls.push(phase);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (phase === "B") {
        response.end(chunk({ content: `done-${index}` }) + chunk({}, "stop") + "data: [DONE]\n\n");
      } else if (kind === "approval" || kind === "question") {
        const [name, args] =
          kind === "approval"
            ? [
                "run_command",
                {
                  argv: [
                    "node",
                    "-e",
                    `require("node:fs").writeFileSync("unauthorized-${index}", "ran")`,
                  ],
                  permissionRequest: { network: true, justification: "验证审批中断" },
                },
              ]
            : [
                "ask_user_question",
                {
                  questions: [
                    {
                      id: "choice",
                      title: `选择方案 ${index}`,
                      options: ["甲", "乙"],
                      allowFreeText: false,
                    },
                  ],
                },
              ];
        assert.ok(body.tools.some((t) => t.function.name === name));
        response.end(
          chunk({
            tool_calls: [
              {
                index: 0,
                id: `tool-${index}`,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          }) +
            chunk({}, "tool_calls") +
            "data: [DONE]\n\n",
        );
      } else {
        step.stream = response;
        response.once("close", () => {
          step.closed = true;
        });
        response.write(chunk({ content: `running-${index}` }));
      }
    } catch (error) {
      errors.push(error);
      response.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port,
    calls,
    arm(step) {
      assert.equal(expected, null);
      expected = step;
    },
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
      if (errors.length) throw new AggregateError(errors, "model fixture");
    },
  };
}

// 仅保留请求身份和准入结果。门闩在原连接收到对应请求的回包 后才允许断开。
function observeCommands() {
  const trace = (globalThis.trace = []);
  const start = (event) => {
    if (
      globalThis.feedback &&
      !globalThis.feedback.start &&
      (event.key === "Escape" || event.target.closest?.('button[aria-label="暂停执行"]'))
    ) {
      globalThis.feedback.start = performance.now();
      const observer = new MutationObserver(() => {
        if (
          document.querySelector(
            'button[aria-busy="true"][aria-label^="已请求暂停"],section[data-turn-status="interrupted"][data-latest-turn="true"]',
          )
        ) {
          globalThis.feedback.ms = Math.round(performance.now() - globalThis.feedback.start);
          observer.disconnect();
        }
      });
      observer.observe(document.body, { attributes: true, subtree: true, childList: true });
    }
  };
  window.addEventListener("click", start, true);
  window.addEventListener("keydown", start, true);
  globalThis.barrier = globalThis.createHostTransportBarrier((frame) => {
    const method = frame.method === "desktop.command" ? frame.params.command : frame.method;
    if (
      ![
        "hello",
        "shell.subscribe",
        "session.send",
        "turn.stop",
        "continue",
        "interaction.respond",
        "command.read",
      ].includes(method)
    )
      return;
    const params = frame.params?.request ?? frame.params ?? {};
    const record = {
      method,
      commandId: frame.commandId ?? params.requestId ?? params.commandId,
      threadId: params.threadId,
      expectedTurnId: params.expectedTurnId,
      generation: frame.context?.serviceGeneration,
      projectId: frame.context?.projectId,
      rpc: frame.id,
      connectionId: globalThis.connectionId,
    };
    trace.push(record);
    const entry = {
      onResponse(reply) {
        const result = reply.result;
        record.admission = result?.admissionState;
        record.returnedId = result?.commandId;
        record.turnId = result?.turnId ?? result?.turn?.id;
        record.error = reply.error?.code;
        if (method === "hello") globalThis.connectionId = result?.connectionId;
        if (method === "shell.subscribe") record.subscribed = result?.connectionId;
      },
    };
    if (method === "turn.stop" && params.expectedTurnId === globalThis.holdTurn) {
      entry.response = "hold";
      globalThis.held = entry;
      globalThis.holdTurn = null;
    }
    return entry;
  });
}

function timings(rows, key) {
  const values = rows.map((row) => row[key]).sort((a, b) => a - b);
  return { p50: values[9], p95: values[18], max: values[19] };
}

// CLI 自动拉起 Host 时会过滤 AREAL_WEB_UI_ROOT。指定产物时先启动同一隔离目录的 Host，
// 再让网页工作台附着，并核对实际服务的代际和首页，避免误测默认 debug 产物。
async function startConfiguredHost(env) {
  const root = await realpath(env.AREAL_WEB_UI_ROOT);
  const index = await readFile(join(root, "index.html"));
  const child = spawn(coreBin, ["host", "run"], {
    env: {
      ...hostEnvironment(env.AREAL_HARNESS_SERVICE_HOME, env),
      AREAL_WEB_UI_ROOT: root,
      AREAL_TEST_HOST_KEYCHAIN: env.AREAL_TEST_HOST_KEYCHAIN,
    },
    stdio: "ignore",
  });
  await once(child, "spawn");
  try {
    const identity = await until(async () => {
      assert.equal(
        child.exitCode ?? child.signalCode,
        null,
        "configured Host exited during startup",
      );
      return readFixtureHost(env);
    }, "configured Host identity");
    assert.equal(identity.pid, child.pid);
    child.unref();
    return { generation: identity.generation, index };
  } catch (error) {
    // 身份发布前无法按代际停机，只回收本次启动且仍在运行的子进程。
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    throw error;
  }
}

await runProbe("m4", startModel, async ({ env, scene, generation, report, model }) => {
  const errors = [];
  await generation(async ({ ready, onClose }) => {
    const configured = env.AREAL_WEB_UI_ROOT && (await startConfiguredHost(env));
    const host = await startWebWorkbenchHost({ env });
    onClose(host.close);
    if (configured) {
      assert.equal(host.generation, configured.generation);
      const response = await fetch(host.origin);
      assert.equal(response.status, 200);
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(configured.index), "wrong Web UI");
    }
    const browser = await launchTestChromium({ env });
    onClose(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: "zh-CN" });
    observePageErrors(page, errors);
    page.setDefaultTimeout(15000);
    await page.addInitScript({
      content: `(${installHostTransportBarrier})();(${observeCommands})();`,
    });
    await approveWebWorkbench(page, host, "chat-input", 30000);
    onClose(() => page.evaluate(() => globalThis.barrier.restore()));
    const categories = page.getByRole("button", { name: "项目分类", exact: true });
    if ((await categories.getAttribute("aria-expanded")) === "false") await categories.click();
    await page.getByRole("button", { name: "打开项目", exact: true }).click();
    await submitProjectPath(page, scene.project);
    const create = page.getByRole("button", { name: "在项目 demo 中新建对话" });
    await create.hover();
    await create.click();
    const input = page.getByTestId("chat-input");
    const workbench = page.getByTestId("areal-workbench");
    const live = page.locator('section[data-turn-status="inProgress"][data-latest-turn="true"]');
    const send = async (text) => {
      await input.fill(text);
      await sendReady(page);
      await input.press("Enter");
    };
    await page.getByRole("button", { name: /^更改权限/ }).click();
    await page.getByRole("menuitemradio", { name: /^请求审批/ }).click();
    await ready();
    const first = { index: 1, kind: scenarios[0], a: "253/1/A", phase: "A" };
    model.arm(first);
    await send(first.a);
    await live.filter({ hasText: "running-1" }).waitFor();
    const threadId = await workbench.getAttribute("data-thread-id");
    assert.ok(threadId);
    const inventory = await services(env);
    const service = inventory.find(
      (item) => item.workspace === scene.project && item.state === "ready",
    );
    assert.ok(service?.generation);
    report.threadId = threadId;
    const traces = () => page.evaluate(() => globalThis.trace);
    const project = async () =>
      (await readHostSnapshot(page)).projects.find((p) => p.root === scene.project);
    const owner = await project();
    assert.equal(owner.core.serviceGeneration, service.generation);
    const inputs = (turn) =>
      turn.items
        .filter((item) => item.type === "userMessage")
        .flatMap((item) => item.content.map((part) => part.text));
    const interactions = async () =>
      (await project()).state.interactions[threadId]?.data.filter((i) => i.status === "pending") ??
      [];
    const editor = async () => (await input.innerText()).trim();
    await withCore(
      { binary: coreBin, gui, env, workspace: scene.project, threadId, inventory },
      async (client) => {
        const turns = async () => {
          const { thread } = await client.request("thread/read", { threadId, includeTurns: true });
          assert.equal(thread.id, threadId);
          return thread.turns;
        };
        const decisions = async () =>
          (await client.request("areal/interaction/list", { threadId })).data;
        for (const [offset, kind] of scenarios.entries()) {
          const index = offset + 1;
          const explicit = index % 2 === 1;
          const a = `253/${index}/A`;
          const b = `253/${index}/B`;
          const step = offset ? { index, kind, a, phase: "A" } : first;
          console.error("M4", index, kind, explicit ? "send" : "continue");
          if (offset) {
            model.arm(step);
            await send(a);
          }
          if (["approval", "question"].includes(kind)) {
            await page.locator(`.decision-card[data-interaction="${kind}"]`).waitFor();
          } else {
            await live.filter({ hasText: `running-${index}` }).waitFor();
            if (kind === "final") {
              step.stream.write(chunk({ content: " final payload" }));
              await live.filter({ hasText: "final payload" }).waitFor();
            }
          }
          const id = await live.getAttribute("data-turn-id");
          assert.ok(id);
          let interactionId;
          const before = await turns();
          assert.equal(before.length, offset * 2 + 1);
          assert.equal(before.at(-1).id, id);
          assert.equal(before.at(-1).status, "inProgress");
          assert.deepEqual(inputs(before.at(-1)), [a]);
          if (["approval", "question"].includes(kind)) {
            const pending = await interactions();
            assert.equal(pending.length, 1);
            assert.equal(pending[0].turnId, id);
            assert.equal(pending[0].kind, kind);
            interactionId = pending[0].requestId;
            assert.ok(interactionId);
            const original = (await decisions()).find((d) => d.requestId === interactionId);
            assert.equal(original.status, "pending");
            assert.equal(original.turnId, id);
            assert.equal(original.kind, kind);
          }
          const stop = page.getByRole("button", { name: "暂停执行", exact: true });
          await stop.waitFor();
          const prefill =
            (explicit || kind === "disconnect") && kind !== "immediate" && kind !== "question";
          if (prefill) await input.fill(b);
          if (kind === "disconnect")
            await page.evaluate((id) => {
              globalThis.holdTurn = id;
            }, id);
          await page.evaluate(() => {
            globalThis.feedback = {};
          });
          const started = performance.now();
          if (kind === "escape") {
            await input.focus();
            for (let i = 0; i < 4; i++) await page.keyboard.press("Escape");
          } else await stop.click();
          const terminal = async () => {
            await until(
              async () => (await turns()).find((t) => t.id === id)?.status === "interrupted",
              "Core interrupted",
              { interval: 15, timeout: 15000 },
            );
            return elapsed(started);
          };
          const [stopCoreMs] = await Promise.all([
            terminal(),
            (async () => {
              if (kind === "immediate") await input.fill(b);
              if (kind === "disconnect") {
                await page.waitForFunction(() => !!globalThis.held?.responseHit);
                const rpc = await page.evaluate(() => {
                  const entry = globalThis.held;
                  if (
                    entry.requestId !== entry.responseHit ||
                    globalThis.trace.findLast((t) => t.method === "turn.stop").admission !==
                      "accepted"
                  )
                    throw Error("unconfirmed held stop");
                  entry.disconnect();
                  return entry.responseHit;
                });
                await page.waitForFunction((rpc) => {
                  const trace = globalThis.trace;
                  const held = trace.findLast((t) => t.method === "turn.stop");
                  return (
                    held.rpc === rpc &&
                    held.connectionId &&
                    trace
                      .slice(trace.indexOf(held) + 1)
                      .some(
                        (t) =>
                          t.method === "shell.subscribe" &&
                          t.subscribed &&
                          t.subscribed !== held.connectionId,
                      )
                  );
                }, rpc);
                await page.evaluate(() => {
                  globalThis.held.releaseResponse();
                  globalThis.held = null;
                });
              }
              await page
                .locator(`section[data-turn-id="${id}"][data-turn-status="interrupted"]`)
                .waitFor();
            })(),
          ]);
          if (interactionId) {
            const settled = (await decisions()).find((d) => d.requestId === interactionId);
            assert.equal(settled.status, "cancelled");
            assert.equal(settled.turnId, id);
          }
          if (step.stream) {
            await until(() => step.closed, "cancelled model stream", { interval: 20 });
            assert.equal(step.stream.writableEnded, false);
          }
          if (prefill || kind === "immediate") {
            assert.equal(await editor(), b, "draft retained across stop");
            if (!explicit) await input.fill("");
          } else if (explicit) await input.fill(b);
          if (explicit) await sendReady(page);
          else await page.locator('[data-testid="chat-continue-button"]:enabled').waitFor();
          const stopReadyMs = elapsed(started);
          const feedbackMs = await page.evaluate(() => globalThis.feedback.ms);
          assert.ok(Number.isFinite(feedbackMs), "pause feedback must be visible");
          assert.equal(await editor(), explicit ? b : "");
          const stops = (await traces()).filter((entry) => entry.method === "turn.stop");
          assert.equal(stops.length, index);
          const receipt = stops.at(-1);
          assert.equal(receipt.expectedTurnId, id);
          assert.equal(receipt.threadId, threadId);
          assert.equal(receipt.generation, service.generation);
          assert.equal(receipt.admission, "accepted");
          assert.ok(receipt.commandId && receipt.projectId);
          assert.equal(receipt.projectId, owner.hostProjectId);
          assert.equal(receipt.returnedId, receipt.commandId);
          assert.equal(receipt.turnId, id);
          let recovery;
          if (kind === "disconnect") {
            const current = await project();
            const original = current.state.threads[threadId];
            assert.ok(
              current.state.connected && !original.staleHistory && !original.persistedHistory,
            );
            assert.equal(original.turns.find((t) => t.id === id)?.status, "interrupted");
            const requestId = receipt.commandId;
            const { outcomes } = await callHost(page, "reconcile", {
              projectId: current.id,
              requestId,
            });
            const outcome = outcomes[requestId];
            assert.equal(outcome.accepted, true);
            assert.equal(outcome.threadId, threadId);
            assert.equal(outcome.turnId, id);
            assert.equal(outcome.operation.method, "turn/interrupt");
            const read = (await traces()).findLast(
              (t) => t.method === "command.read" && t.returnedId === requestId,
            );
            assert.equal(read.admission, "accepted");
            assert.ok(read.connectionId && read.connectionId !== receipt.connectionId);
            recovery = {
              before: receipt.connectionId,
              after: read.connectionId,
              admission: read.admission,
            };
          }
          model.arm({ index, a, b, explicit, phase: "B" });
          const sent = performance.now();
          if (explicit) await input.press("Enter");
          else await page.getByTestId("chat-continue-button").click();
          const done = page
            .locator('section[data-latest-turn="true"]')
            .filter({ hasText: `done-${index}` });
          await done.waitFor();
          const resumeVisibleMs = elapsed(sent);
          const next = await done.getAttribute("data-turn-id");
          await page
            .locator(`section[data-turn-id="${next}"][data-turn-status="completed"]`)
            .waitFor();
          const after = await turns();
          const resumeCoreMs = elapsed(sent);
          assert.equal(after.length, index * 2);
          assert.equal(after.at(-2).id, id);
          assert.equal(after.at(-2).status, "interrupted");
          assert.equal(after.at(-1).id, next);
          assert.equal(after.at(-1).status, "completed");
          if (explicit) {
            assert.deepEqual(inputs(after.at(-1)), [b]);
            assert.ok(!after.at(-1).continuedFromTurnId);
          } else assert.equal(after.at(-1).continuedFromTurnId, id);
          assert.equal(await editor(), "");
          assert.deepEqual(await interactions(), []);
          assert.equal(await page.locator(".decision-card,.composer-queue").count(), 0);
          assert.equal(await workbench.getAttribute("data-thread-id"), threadId);
          assert.equal(existsSync(join(scene.project, `unauthorized-${index}`)), false);
          assert.equal(model.calls.length, index * 2);
          const submissions = (await traces()).filter((t) =>
            ["continue", "session.send"].includes(t.method),
          );
          assert.equal(submissions.length, index * 2);
          assert.equal(submissions.at(-2).turnId, id);
          assert.equal(submissions.at(-1).threadId, threadId);
          assert.equal(submissions.at(-1).method, explicit ? "session.send" : "continue");
          assert.equal(submissions.at(-1).turnId, next);
          if (!explicit) assert.equal(submissions.at(-1).expectedTurnId, id);
          assert.deepEqual(errors, []);
          report.results.push({
            index,
            kind,
            explicit,
            id,
            next,
            stopId: receipt.commandId,
            recovery,
            interactionId,
            feedbackMs,
            stopCoreMs,
            stopReadyMs,
            resumeVisibleMs,
            resumeCoreMs,
          });
        }
        const resolved = await decisions();
        assert.equal(resolved.filter((d) => d.status === "pending").length, 0);
        assert.equal(resolved.filter((d) => d.status === "cancelled").length, 4);
      },
    );
    assert.equal(report.results.length, 20);
    assert.equal(new Set(report.results.flatMap((row) => [row.id, row.next])).size, 40);
    const trace = await traces();
    const stops = trace.filter((entry) => entry.method === "turn.stop");
    assert.equal(new Set(stops.map((s) => s.commandId)).size, 20);
    assert.equal(stops.length, 20);
    assert.equal(trace.filter((t) => t.method === "interaction.respond").length, 0);
    assert.equal(trace.filter((t) => t.method === "session.send").length, 30);
    assert.equal(trace.filter((t) => t.method === "continue").length, 10);
    report.counts = {
      interrupted: stops.length,
      completed: report.results.length,
      modelCalls: model.calls.length,
      recoveries: report.results.filter((row) => row.recovery).length,
      cancelledInteractions: report.results.filter((row) => row.interactionId).length,
      newMessages: report.results.filter((row) => row.explicit).length,
      continuations: report.results.filter((row) => !row.explicit).length,
      consoleAndPageErrors: errors.length,
    };
    report.metrics = Object.fromEntries(
      ["feedbackMs", "stopCoreMs", "stopReadyMs", "resumeVisibleMs", "resumeCoreMs"].map((key) => [
        key,
        timings(report.results, key),
      ]),
    );
  });
  assert.deepEqual(errors, []);
});
