import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { readFixtureHost } from "../../application-cleanup.mjs";
import { readHostSnapshot } from "../host-observation.mts";
import { releasedLocks, settle } from "./cleanup.mts";
import { alive } from "./live.mts";
import { type Fault, oracle } from "./plan.mts";
import { answer, firstDelta, retryScript, setupAnswer } from "./provider.mts";
import { resendOnRecovery, originalReceipt, type Live } from "./scenario.mts";

type Prepared = Live & {
  target: { projectId: string; alias: string; serviceGeneration: string; threadId: string };
  project: { core: { serviceGeneration: string } };
  previous: string;
  stream: string;
  read(): Promise<{
    turns: {
      id: string;
      status: string;
      error?: { code?: string; outcome?: { code?: string } };
      items: { type: string; text?: string }[];
    }[];
  }>;
  send(text: string): Promise<void>;
  wait<T>(name: string, read: () => T | Promise<T>): Promise<NonNullable<T>>;
};

export async function liveFault(name: Fault, mutate: boolean, live: Prepared) {
  try {
    switch (name) {
      case "error-propagation":
        return await historyFailure(live);
      case "empty-stream-retry":
        return await emptyRetry(live);
      case "loopback-dead-page":
        return await deadPage(live, mutate);
      case "host-restart-retirement":
        return await restart(live, mutate);
    }
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      const waits: Record<string, string> = {
        "read-alert": "visibleReadFailure",
        "visible-failure": "visibleFailure",
        "healthy-answer": "healthyTurn",
        "dead-page": "deadPage",
        "healthy-page": "healthyPage",
        "retire-send": "retirement",
      };
      const assertion = waits[live.result.stage];
      if (assertion) oracle(false, assertion);
    }
    throw error;
  }
}

async function historyFailure({ page, wire, target, wait, record, result }: Prepared) {
  await wait("history-reply", () => wire.stats.hits);
  const error = wire.historyError;
  const native = wire.nativeRead;
  oracle(
    native?.code === -32012 &&
      native.data?.reason === "HISTORY_CURSOR_STALE" &&
      native.data.threadId === target.threadId &&
      native.data.retryable === false,
    "nativeRead",
  );
  record("HISTORY_CURSOR_STALE", "core");
  const typed = error?.code === "HISTORY_CURSOR_STALE" && error.retryable === false;
  record(typed ? "HISTORY_CURSOR_STALE" : "wrongReadCode", "wire");
  result.stage = "read-alert";
  const stale = page.getByText("历史位置已变化，请刷新这段对话。草稿已保留。", { exact: true });
  const fallback = page
    .getByText(/暂时无法加载|加载对话需要处理/)
    .or(page.getByText(setupAnswer, { exact: true }));
  await stale.or(fallback).first().waitFor();
  const visible = await stale.first().isVisible();
  record(visible ? "visibleReadFailure" : "wrongReadPresentation", "renderer");
  oracle(typed, "typedRead");
  oracle(visible, "visibleReadFailure");
}

async function emptyRetry({
  page,
  provider,
  wire,
  send,
  stream,
  previous,
  read,
  wait,
  record,
  result,
}: Prepared) {
  await send(stream);
  let sawStop = false;
  const failed = await wait("retry-terminal", async () => {
    const { turns } = await read();
    wire.stats.hits = provider.records.filter(
      (request) =>
        (request.action === "empty" || request.action === "emptyStop") && request.finished,
    ).length;
    if (!sawStop && provider.records[2]?.action === "emptyStop" && provider.records[2].finished) {
      sawStop = true;
      record("emptyStop", "provider");
    }
    if (provider.records.length > 4) record("fourthAttempt", "provider");
    oracle(provider.records.length <= 4, "retryCeiling");
    assert(turns[0].id === previous && turns.length <= 2);
    if (turns[1] && turns[1].status !== "inProgress") return turns[1];
  });
  const actions = () => provider.records.map((r) => r.action);
  oracle(
    failed.status === "failed" &&
      (failed.error?.outcome?.code ?? failed.error?.code) === "LLM_RESPONSE_FAILED",
    "failedTurn",
  );
  oracle(provider.records.length === 4 && wire.stats.hits === 3, "retryCeiling");
  assert.deepEqual(actions(), retryScript.slice(0, 4));
  assert(provider.records.every((r) => r.closed && r.finished));
  record("threeEmptyResponses", "provider");
  record("failedTurn", "core");
  result.stage = "visible-failure";
  const notice = page.locator(
    '[data-turn-id="' + failed.id + '"][data-turn-status="failed"] .turn-failure-message',
  );
  await notice.first().waitFor();
  oracle((await notice.first().innerText()).trim().length > 0, "visibleFailure");
  record("visibleFailure", "renderer");
  oracle(provider.records.length === 4, "retryCeiling");
  await send("recover-" + stream);
  const healthy = await wait("healthy-turn", async () => {
    const { turns } = await read();
    oracle(
      turns.length <= 3 &&
        turns[0].id === previous &&
        turns[1].id === failed.id &&
        turns[1].status === "failed",
      "healthyTurn",
    );
    if (turns[2] && turns[2].status !== "inProgress") return turns[2];
  });
  oracle(
    healthy.status === "completed" &&
      healthy.items.some((i) => i.type === "agentMessage" && i.text === answer),
    "healthyTurn",
  );
  record("healthyTurn", "core");
  result.stage = "healthy-answer";
  await page
    .locator('[data-turn-id="' + healthy.id + '"][data-turn-status="completed"]')
    .getByText(answer, { exact: true })
    .first()
    .waitFor();
  record("healthyAnswer", "renderer");
  assert.deepEqual(actions(), retryScript);
  assert(provider.records.every((r) => r.closed && r.finished));
}

async function deadPage({ page, host, provider, record, wire, result }: Prepared, mutate: boolean) {
  const require = createRequire(import.meta.url);
  const { NetworkPolicy } =
    require("../../../../../packages/browser-automation/dist/modeBPolicy.cjs") as typeof import("../../../../../packages/browser-automation/src/modeBPolicy.js");
  const { Pages } =
    require("../../../../../packages/browser-automation/dist/modeBPages.cjs") as typeof import("../../../../../packages/browser-automation/src/modeBPages.js");
  let broken = 0,
    healthy = 0;

  const server = createServer((req, res) => {
    if (req.url === "/broken") {
      broken++;
      wire.stats.hits++;
      record("brokenDocument", "driver");
      // 主文档无内容时 Chromium 在提交前中止导航，原有页面应继续可用。
      res.writeHead(204).end();
    } else if (req.url === "/start")
      res.writeHead(200, { "Content-Type": "text/html" }).end("<h1>Start</h1>");
    else if (req.url === "/healthy") {
      healthy++;
      if (mutate) {
        record("staleRedirect", "driver");
        res.writeHead(302, { Location: "/start" }).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html" }).end("<h1>Recovered page</h1>");
    } else res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const endpoint = server.address();
    assert(endpoint && typeof endpoint !== "string");
    const origin = "http://127.0.0.1:" + endpoint.port;
    const policy = new NetworkPolicy(async () => [host.port, provider.port]);
    const context = await page.context().browser()!.newContext({ serviceWorkers: "block" });
    try {
      // 两个包锁定的 Playwright 小版本不同，生产适配器共用这个隔离上下文。
      const managed = context as unknown as ConstructorParameters<typeof Pages>[0];
      await policy.install(managed);
      const pages = new Pages(managed, policy);
      const id = randomUUID();
      const tab = await pages.add(id, { width: 800, height: 600, scale: 1 });
      const target = tab.side.page;
      try {
        result.stage = "start-page";
        await pages.command(id, { op: "navigate", url: origin + "/start" });
        await target.getByRole("heading", { name: "Start" }).waitFor();
        await target.waitForLoadState("load");
        result.stage = "dead-page";
        const [request, failure] = await Promise.all([
          target.waitForEvent(
            "requestfailed",
            (request) =>
              request.isNavigationRequest() &&
              request.frame() === target.mainFrame() &&
              request.url() === origin + "/broken",
          ),
          pages.command(id, { op: "navigate", url: origin + "/broken" }).then(
            () => undefined,
            (error: Error) => error.message,
          ),
        ]);
        assert(broken === 1 && pages.tabs.get(id) === tab);
        const network = request.failure()?.errorText;
        if (network === "net::ERR_ABORTED") record(network, "renderer");
        if (failure === "net::ERR_ABORTED") record("navigationAborted", "driver");
        oracle(
          failure === "net::ERR_ABORTED" &&
            network === failure &&
            !tab.loading &&
            request.frame().page() === target &&
            target.url() === origin + "/start",
          "deadPage",
        );
        record("deadPage", "renderer");
        result.stage = "healthy-page";
        const generation = tab.generation;
        const selected = await pages.command(id, { op: "navigate", url: origin + "/healthy" });
        await target.waitForLoadState("load");
        oracle(
          selected === id &&
            pages.tabs.get(id) === tab &&
            tab.generation > generation &&
            !tab.loading &&
            target.url() === origin + "/healthy" &&
            healthy === 1 &&
            (await target.getByRole("heading", { name: "Recovered page" }).isVisible()),
          "healthyPage",
        );
        record("healthyPage", "renderer");
      } finally {
        await tab.side.closePage();
        assert(target.isClosed());
        record("tabClosed", "driver");
      }
    } finally {
      await context.close();
    }
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    record("endpointClosed", "driver");
  }
}

async function restart(live: Prepared, mutate: boolean) {
  const { page, wire, record, target, project, provider, read, wait, send, stream, result } = live;
  let host = live.host;
  const env = host.env;
  const stop = join(env.AREAL_HARNESS_SERVICE_HOME!, "host/stop.json");
  for (const crash of [false, true]) {
    const old = await readFixtureHost(env);
    const identity = wire.current()?.identity;
    assert(
      old &&
        old.hostId === host.hostId &&
        old.generation === host.generation &&
        identity &&
        identity.generation === old.generation &&
        Number.isSafeInteger(old.pid) &&
        old.pid > 1,
    );
    if (crash && mutate) await page.evaluate(resendOnRecovery, target.threadId);
    wire.arm(target, "hold", crash, true);
    const count = crash ? 3 : 2;
    await send(stream + "-" + count);
    const turn = await wait("retire-send", async () => {
      const { turns } = await read();
      if (
        turns.length === count &&
        turns.at(-1)?.status === (crash ? "inProgress" : "completed") &&
        wire.stats.hits === count - 1 &&
        (!crash || provider.holding(count))
      )
        return turns.at(-1);
    });
    if (crash)
      await page
        .locator('[data-turn-id="' + turn.id + '"]')
        .filter({ hasText: firstDelta })
        .first()
        .waitFor();
    assert(wire.original);
    const command = wire.original;
    result.stage = crash ? "crash" : "graceful";
    const current = await readFixtureHost(env);
    assert(
      current?.pid === old.pid &&
        current.generation === old.generation &&
        current.hostId === old.hostId,
    );
    if (crash) {
      live.crash(old.pid);
      await wait("crash-exit", () => !alive(old.pid));
      const receipt = await readFile(stop, "utf8")
        .then(JSON.parse)
        .catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      oracle(receipt?.generation !== old.generation, "retirement");
      let released;
      try {
        released = releasedLocks(env, true);
      } catch {
        oracle(false, "retirement");
      }
      oracle(released === 1, "retirement");
      record("crashExitNoReceiptLockReleased", "driver");
      await host.close();
    } else {
      await host.close();
      const evidence = { ...result.cleanup };
      try {
        await settle(env, evidence, old);
      } catch {
        oracle(false, "retirement");
      }
      oracle(
        !alive(old.pid) && evidence.receipt === "completed" && evidence.locksReleased,
        "retirement",
      );
      record("gracefulReceiptExitLocksReleased", "driver");
    }
    result.stage = "relaunch";
    record("relaunch", "driver");
    const fresh = await live.relaunch();
    const next = await wait("fresh-hello", () => wire.current()?.identity);
    oracle(
      fresh.hostId === old.hostId &&
        fresh.generation !== old.generation &&
        next.hostId === fresh.hostId &&
        next.generation === fresh.generation &&
        next.connectionId !== identity.connectionId &&
        next.gatewayGeneration !== identity.gatewayGeneration,
      "retirement",
    );
    oracle(!wire.release(), "retirement");
    record("retiredSocketClosed", "wire");
    host = fresh;
    record("freshSourceAndConnection", "wire");
    result.stage = "activate";
    await fresh.session.client.ensureProject(randomUUID(), target.projectId, undefined);
    record("activate", "driver");
    const generation = await wait("reopen-project", async () => {
      const { projects } = await fresh.session.client.status();
      const found = projects.find(
        (p) =>
          p.registration.projectId === target.projectId &&
          p.registration.workspace === live.workspace &&
          p.registration.source.kind === "gui" &&
          p.registration.source.profile === env.AREAL_GUI_USER_DATA &&
          p.registration.source.legacyProjectId === target.alias,
      );
      if (found?.state === "ready") return found.service?.generation;
    });
    project.core.serviceGeneration = generation;
    target.serviceGeneration = generation;
    result.stage = "provider-release";
    if (crash && provider.holding(3)) provider.release(3, "finish");
    if (crash) {
      await wait("stream-close", () => provider.records[2].closed);
      record("streamClosed", "provider");
    }
    const receipt = await wait("fresh-receipt", () => wire.receipt);
    result.stage = "original-receipt";
    originalReceipt(receipt, turn.id);
    assert(receipt.connectionId === next.connectionId && receipt.serviceGeneration === generation);
    if (crash && mutate) {
      await wait("blind-resend", () => wire.stats.redispatches === 1);
    }
    oracle(wire.stats.dispatches === count - 1, "singleDispatch");
    const projected = async () => {
      const snapshot = await readHostSnapshot(page);
      const outcome = snapshot.projects.find((p) => p.id === target.alias)?.outcomes?.[command];
      return crash
        ? outcome?.admissionState === "unknown" && outcome.accepted === undefined && !outcome.status
        : outcome?.admissionState === "accepted" && outcome.accepted && outcome.turnId === turn.id;
    };
    await wait(crash ? "projection-unknown" : "projection-accepted", projected);
    record(crash ? "unknown" : "accepted", "renderer");
    if (crash) {
      await wait("withheld-recheck", () => wire.stats.withheld >= 2);
      originalReceipt(wire.receipt!, turn.id);
      oracle(await projected(), "unknown");
    }
    result.stage = "reopened-thread";
    const { turns } = await read();
    oracle(
      turns.length === count &&
        turns.at(-1)?.id === turn.id &&
        provider.records.length === count &&
        wire.stats.dispatches === count - 1,
      "singleDispatch",
    );
  }
}
