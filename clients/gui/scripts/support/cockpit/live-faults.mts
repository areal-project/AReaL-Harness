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
import { answer, firstDelta, retryScript } from "./provider.mts";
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
  switch (name) {
    case "error-propagation":
      return historyFailure(live, mutate);
    case "empty-stream-retry":
      return emptyRetry(live, mutate);
    case "loopback-dead-page":
      return deadPage(live, mutate);
    case "host-restart-retirement":
      return restart(live, mutate);
  }
}

async function historyFailure(
  { page, wire, target, wait, record, result }: Prepared,
  mutate: boolean,
) {
  const item = page
    .locator("[data-history-item-id]")
    .filter({ has: page.getByRole("button", { name: "加载完整内容" }) })
    .first();
  result.stage = "deferred-item";
  await item.waitFor();
  const alert = item.getByRole("alert");
  assert.equal(await alert.count(), 0);
  wire.armHistory(target, mutate);
  await item.getByRole("button", { name: "加载完整内容" }).click();
  await wait("history-reply", () => wire.stats.hits);
  const error = wire.historyError;
  const native = error?.coreError;
  oracle(
    native?.code === -32012 &&
      native.data?.reason === "HISTORY_CURSOR_STALE" &&
      native.data.threadId === target.threadId &&
      native.data.retryable === false,
    "nativeRead",
  );
  record("HISTORY_CURSOR_STALE", "core");
  oracle(error?.code === "HISTORY_CURSOR_STALE" && error.retryable === false, "typedRead");
  record("HISTORY_CURSOR_STALE", "wire");
  result.stage = "read-alert";
  await alert.filter({ hasText: "历史内容加载失败，请重试。" }).waitFor();
  record("visibleReadFailure", "renderer");
}

async function emptyRetry(
  { page, provider, wire, send, stream, previous, read, wait, record, result }: Prepared,
  mutate: boolean,
) {
  await send(stream);
  const failed = await wait("retry-terminal", async () => {
    const { turns } = await read();
    wire.stats.hits = provider.records.filter(
      (request) => request.action === "empty" && request.finished,
    ).length;
    oracle(provider.records.length <= 4, "retryCeiling");
    assert(turns[0].id === previous && turns.length <= 2);
    if (turns[1] && turns[1].status !== "inProgress") return turns[1];
  });
  const actions = () => provider.records.map((r) => r.action);
  assert.deepEqual(actions(), retryScript.slice(0, 4));
  assert(provider.records.every((r) => r.closed && r.finished));
  record("threeEmptyResponses", "provider");
  oracle(
    failed.status === "failed" &&
      (failed.error?.outcome?.code ?? failed.error?.code) === "LLM_RESPONSE_FAILED",
    "failedTurn",
  );
  record("failedTurn", "core");
  result.stage = "visible-failure";
  const notice = page.locator(
    '[data-turn-id="' + failed.id + '"][data-turn-status="failed"] .turn-failure-message',
  );
  await notice.first().waitFor();
  oracle((await notice.first().innerText()).trim().length > 0, "visibleFailure");
  record("visibleFailure", "renderer");
  if (mutate) {
    // 在单独的根内模拟多余的第四次请求，计数来自提供方实际收到的 HTTP 请求。
    const response = await fetch("http://127.0.0.1:" + provider.port + "/v1/chat/completions", {
      method: "POST",
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });
    await response.text();
    assert(response.ok && provider.records.length === 5);
    record("extraRequest", "provider");
  }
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
    require("../../../packages/browser-automation/dist/modeBPolicy.cjs") as typeof import("../../../packages/browser-automation/src/modeBPolicy.js");
  // 两个包锁定的 Playwright 小版本不同。ModeBSidecar.tab 仅依赖共享上下文的这三个接口。
  type TabContext = Pick<ReturnType<typeof page.context>, "newPage" | "newCDPSession" | "browser">;
  const { Pages } = require("../../../packages/browser-automation/dist/modeBPages.cjs") as {
    Pages: new (
      context: TabContext,
      policy: InstanceType<typeof NetworkPolicy>,
    ) => import("../../../packages/browser-automation/src/modeBPages.js").Pages;
  };
  let broken = 0,
    healthy = 0;
  let pending: import("node:http").ServerResponse | undefined;
  const server = createServer((req, res) => {
    if (req.url === "/broken") {
      broken++;
      res.writeHead(200, {
        "Content-Type": "text/html",
        "Content-Length": 4096,
        Connection: "close",
      });
      res.write("<!doctype html><h1>Incomplete</h1>");
      pending = res;
    } else if (req.url === "/start")
      res.writeHead(200, { "Content-Type": "text/html" }).end("<h1>Start</h1>");
    else if (req.url === "/healthy") {
      healthy++;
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
    const pages = new Pages(page.context(), policy);
    const id = randomUUID();
    const tab = await pages.add(id, { width: 800, height: 600, scale: 1 });
    const target = tab.side.page;
    try {
      result.stage = "start-page";
      await pages.command(id, { op: "navigate", url: origin + "/start" });
      await target.getByRole("heading", { name: "Start" }).waitFor();
      await target.waitForLoadState("load");
      result.stage = "dead-page";
      // 等到浏览器已提交文档再截断正文，排除连接失败时 Chromium 的自动重试。
      const [request, committed] = await Promise.all([
        target.waitForEvent(
          "requestfailed",
          (request) =>
            request.isNavigationRequest() &&
            request.frame() === target.mainFrame() &&
            request.url() === origin + "/broken",
        ),
        pages.command(id, { op: "navigate", url: origin + "/broken" }).then((selected) => {
          assert(pending && selected === id);
          pending.end();
          return selected;
        }),
      ]);
      assert(broken === 1 && pages.tabs.get(id) === tab);
      wire.stats.hits++;
      record("brokenDocument", "driver");
      const network = request.failure()?.errorText;
      oracle(network === "net::ERR_CONTENT_LENGTH_MISMATCH", "deadPage");
      record(network, "renderer");
      const failed = { pageId: mutate ? randomUUID() : committed, request };
      if (mutate) record("wrongPage", "driver");
      oracle(
        pages.tabs.get(failed.pageId)?.side.page === failed.request.frame().page() &&
          failed.request.failure()?.errorText === "net::ERR_CONTENT_LENGTH_MISMATCH",
        "deadPage",
      );
      await pages.command(id, { op: "stop" });
      assert(!tab.loading);
      record("deadPage", "renderer");
      result.stage = "healthy-page";
      const generation = tab.generation;
      const selected = await pages.command(id, { op: "navigate", url: origin + "/healthy" });
      await target.getByRole("heading", { name: "Recovered page" }).waitFor();
      await target.waitForLoadState("load");
      oracle(
        selected === id &&
          pages.tabs.get(id) === tab &&
          tab.generation > generation &&
          !tab.loading &&
          target.url() === origin + "/healthy" &&
          healthy === 1,
        "healthyPage",
      );
      record("healthyPage", "renderer");
    } finally {
      await tab.side.closePage();
      assert(target.isClosed());
      record("tabClosed", "driver");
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
      process.kill(old.pid, "SIGKILL");
      await wait("crash-exit", () => !alive(old.pid));
      const receipt = await readFile(stop, "utf8")
        .then(JSON.parse)
        .catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      oracle(
        receipt?.generation !== old.generation && releasedLocks(env, true) === 1,
        "retirement",
      );
      record("crashExitNoReceiptLockReleased", "driver");
      await host.close();
    } else {
      await host.close();
      const evidence = { ...result.cleanup };
      await settle(env, evidence, old);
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
    wire.release();
    record("retiredReplyDiscarded", "wire");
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
