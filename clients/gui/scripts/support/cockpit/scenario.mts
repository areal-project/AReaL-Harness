import { randomUUID } from "node:crypto";
import { connectProject } from "../../../../../scripts/core-ws-client.mjs";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import {
  gui,
  coreBin,
  sendReady,
  submitProjectPath,
  startWebWorkbenchHost,
} from "../journey-fixture.mjs";
import { readHostSnapshot, readProjectService } from "../host-observation.mts";
import { readCoreThread } from "../core-observation.mjs";
import { setupAnswer, answer, firstDelta, script, type startProvider } from "./provider.mts";
import type { router } from "./router.mts";
import { isFault, oracle, type Plan, type Observation } from "./plan.mts";
import type { Result } from "./live.mts";
import type { Page } from "../../../app/node_modules/playwright-core/index.js";

export type Live = {
  page: Page;
  host: Awaited<ReturnType<typeof startWebWorkbenchHost>>;
  crash: (pid: number) => void;
  relaunch: () => ReturnType<typeof startWebWorkbenchHost>;
  workspace: string;
  wire: ReturnType<typeof router>;
  provider: Awaited<ReturnType<typeof startProvider>>;
  result: Result;
  record: (event: string, source: Observation["source"]) => void;
  signal: AbortSignal;
};

// 仅在变异页中安装，复用真实客户端连接。路由只能在浏览器发送后观测到副本。
export function resendOnRecovery(
  threadId: string,
  prototype: Pick<WebSocket, "send"> = WebSocket.prototype,
) {
  const send = prototype.send;
  let pending: { socket: WebSocket; data: string; commandId: string } | undefined;
  prototype.send = function (this: WebSocket, data) {
    send.call(this, data);
    if (typeof data !== "string" || new URL(this.url).pathname !== "/host/socket") return;
    let frame;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if (!pending && frame?.method === "session.send" && frame.params?.threadId === threadId) {
      pending = { socket: this, data, commandId: frame.commandId };
    } else if (
      pending &&
      pending.socket !== this &&
      frame?.method === "command.read" &&
      frame.params?.commandId === pending.commandId
    ) {
      prototype.send = send;
      const original = JSON.parse(pending.data);
      send.call(this, JSON.stringify({ ...original, id: crypto.randomUUID() }));
      pending = undefined;
    }
  };
}

export function originalReceipt(receipt: NonNullable<Live["wire"]["receipt"]>, turnId: string) {
  oracle(receipt.accepted && receipt.turnId === turnId, "originalReceipt");
}

export function timedOut(name: string, withhold: boolean): never {
  if (name === "command-read" && withhold) throw Error("missing-withheld-read");
  if (name === "command-read" || name === "projection-accepted") oracle(false, "originalReceipt");
  if (name === "projection-unknown" || name === "withheld-recheck") oracle(false, "unknown");
  if (name === "retry-terminal") oracle(false, "failedTurn");
  if (name === "healthy-turn") oracle(false, "healthyTurn");
  if (name === "fresh-receipt") oracle(false, "originalReceipt");
  if (["crash-exit", "fresh-hello", "reopen-project", "retire-send", "stream-close"].includes(name))
    oracle(false, "retirement");
  if (name === "terminal") oracle(false, "terminalAnswer");
  throw Error(name);
}

export async function scenario(plan: Plan, live: Live) {
  const { page, host, workspace, wire, provider, result, record, signal } = live;
  const { env } = host;
  const board = page.getByTestId("areal-workbench");
  const input = page.getByTestId("chat-input").first();
  const withhold = plan.variant === "withheld";
  const stream = "stream-" + plan.seed;
  async function wait<T>(name: string, read: () => T | Promise<T>) {
    result.stage = name;
    const end = Date.now() + 20000;
    do {
      signal.throwIfAborted();
      assert(!wire.stats.invalid);
      const value = await read();
      if (value) return value;
      await pause(50, undefined, { signal });
    } while (Date.now() < end);
    return timedOut(name, withhold);
  }
  async function send(text: string) {
    await input.fill(text);
    await sendReady(page);
    await page.getByRole("button", { name: "发送", exact: true }).first().click();
  }
  await wait("draft", async () => {
    const id = await page.evaluate(() =>
      localStorage.getItem("areal-gui:draft:projectless:new:project"),
    );
    const { projects } = await host.session.client.status();
    return (
      id &&
      projects.some(
        (p) =>
          p.registration.source.kind === "gui" &&
          p.registration.source.legacyProjectId === id &&
          p.state === "ready",
      )
    );
  });
  result.stage = "project";
  const categories = page.locator('button[aria-label="项目分类"]');
  if ((await categories.getAttribute("aria-expanded")) === "false") await categories.click();
  await page.locator('button[aria-label="打开项目"]').click();
  const choice = page.getByRole("menuitem").first();
  if (await choice.isVisible()) await choice.click();
  await submitProjectPath(page, workspace);
  const target = await wait("registration", async () => {
    const alias = await board.getAttribute("data-project-id");
    const { projects } = await host.session.client.status();
    const project = projects.find(
      ({ registration }) =>
        registration.workspace === workspace &&
        registration.source.kind === "gui" &&
        registration.source.profile === env.AREAL_GUI_USER_DATA &&
        registration.source.legacyProjectId === alias,
    );
    const generation = project?.service?.generation;
    if (!alias || !generation || project?.state !== "ready") return;
    return { alias, projectId: project.registration.projectId, serviceGeneration: generation };
  });
  const project = { root: workspace, core: { serviceGeneration: target.serviceGeneration } };
  await wait("schedule", async () => {
    try {
      const value = await host.gatewayRead("manage.read", {
        operation: "taskScheduleContext",
        projectId: target.alias,
        timeZone: "UTC",
      });
      return Number.isFinite(value.coreNow);
    } catch (error) {
      if (!String(error).includes("scheduleHostUnavailable")) throw error;
      return false;
    }
  });
  await page.locator('[data-testid="areal-workbench"][data-startup-ready="true"]').waitFor();
  result.stage = "prepare-thread";
  // macOS 的外层网络隔离不允许二次 Seatbelt 预检。用普通 Core API 准备已有会话。
  const service = await readProjectService(coreBin, env, project);
  const client = await connectProject(env.AREAL_HARNESS_SERVICE_HOME, { service });
  let threadId: string;
  try {
    const { thread } = await client.call("areal/thread/start", {
      requestId: randomUUID(),
      cwd: workspace,
      options: { automaticSessionName: false },
    });
    threadId = thread.id;
    result.stage = "prepare-turn";
    await client.call("areal/turn/start", {
      requestId: randomUUID(),
      threadId,
      input: [
        {
          type: "text",
          text: "setup-" + plan.seed,
        },
      ],
    });
  } finally {
    client.socket.close();
  }
  type Turn = {
    id: string;
    status: string;
    error?: { code?: string; outcome?: { code?: string } };
    items: (
      | { type: "userMessage"; content: { text?: string }[] }
      | { type: "agentMessage"; text?: string }
    )[];
  };
  const read = (): Promise<{ turns: Turn[] }> =>
    readCoreThread({ binary: coreBin, env, gui, threadId, project, workspace });
  const previous = await wait("existing-thread", async () => {
    const { turns } = await read();
    if (turns.length === 1 && turns[0].status === "completed") return turns[0].id;
  });
  record("existingThread", "core");
  if (plan.case === "error-propagation") {
    result.step = plan.steps[1].ref;
    wire.armHistory({ ...target, threadId }, plan.variant === "mutation");
  }
  result.stage = "select-thread";
  await page.locator('.navigation-task-row[data-thread-id="' + threadId + '"]').click();
  if (plan.case !== "error-propagation") {
    await wait("selection", async () => (await board.getAttribute("data-thread-id")) === threadId);
    await page
      .locator('[data-turn-status="completed"]')
      .filter({ hasText: setupAnswer })
      .first()
      .waitFor();
  }
  await wait(
    "setup-requests",
    () => provider.records.length === 1 && provider.records.every((r) => r.finished),
  );
  const initial = wire.current()?.identity;
  assert(initial && initial.hostId === host.hostId && initial.generation === host.generation);
  if (isFault(plan.case)) {
    result.step = plan.steps[1].ref;
    result.stage = plan.case;
    const { liveFault } = await import("./live-faults.mts");
    return liveFault(plan.case, plan.variant === "mutation", {
      ...live,
      target: { ...target, threadId },
      previous,
      read,
      wait,
      send,
      stream,
      project,
    });
  }
  let turnId: string | undefined;
  for (const step of plan.steps.slice(1)) {
    result.step = step.ref;
    result.stage = step.op;
    switch (step.op) {
      case "edit":
        await input.fill("draft-" + plan.seed + "-" + step.ref);
        break;
      case "arm":
        if (step.edge === "sendReply") {
          if (plan.variant === "mutation") await page.evaluate(resendOnRecovery, threadId);
          wire.arm({ ...target, threadId }, "drop", withhold);
        } else assert(provider.records.length === 1);
        break;
      case "send":
        await send(stream);
        await wait("dispatch", () => wire.original);
        break;
      case "disconnect":
        wire.disconnect();
        break;
      case "release":
        provider.release(2, "finish");
        record("release", "provider");
        break;
      case "await":
        if (step.fact === "hitAndActive") {
          turnId = await wait("hit-and-active", async () => {
            const { turns } = await read();
            const active = turns.at(-1);

            if (!wire.stats.hits || !provider.holding(2) || active?.status !== "inProgress")
              return undefined;
            assert(
              active.id !== previous &&
                active.items.some(
                  (item) =>
                    item.type === "userMessage" &&
                    item.content.some((part) => part.text === stream),
                ),
            );
            return active.id;
          });
          record("active", "core");
          result.stage = "visible-delta";
          await page
            .locator('[data-turn-id="' + turnId + '"]')
            .filter({ hasText: firstDelta })
            .first()
            .waitFor();
          record("delta", "renderer");
        } else if (step.fact === "reconnected") {
          const next = await wait("reconnect", () => wire.current()?.identity);
          assert(
            next.connectionId !== initial.connectionId &&
              next.generation === initial.generation &&
              next.hostId === initial.hostId,
          );
          if (plan.variant === "mutation")
            await wait("redispatch", () => wire.stats.redispatches > 0);
        } else {
          assert(turnId && wire.stats.hits === 1);
          const receipt = await wait("command-read", () => wire.receipt);
          originalReceipt(receipt, turnId);
          assert(receipt.connectionId === wire.current()?.identity?.connectionId);
          const status = withhold ? "unknown" : "accepted";
          async function projected() {
            const snapshot = await readHostSnapshot(page);
            const owner = snapshot.projects.find((p) => p.id === target.alias);
            const outcome = owner?.outcomes?.[wire.original!];
            return (
              outcome?.admissionState === status &&
              (withhold
                ? outcome.accepted === undefined && !outcome.status
                : outcome.accepted === true && outcome.turnId === turnId)
            );
          }
          await wait("projection-" + status, projected);
          assert(!withhold || wire.stats.withheld > 0);
          record(status, "renderer");
          const thread = await wait("terminal", async () => {
            const value = await read();
            return value.turns.some((turn) => turn.id === turnId && turn.status !== "inProgress")
              ? value
              : undefined;
          });
          await readProjectService(coreBin, env, project);
          oracle(wire.stats.dispatches === 1, "singleDispatch");
          oracle(
            thread.turns.length === 2 &&
              thread.turns[0].id === previous &&
              thread.turns[1].id === turnId,
            "singleTurn",
          );
          const turn = thread.turns[1];
          oracle(
            turn.status === "completed" &&
              turn.items.filter((item) => item.type === "agentMessage" && item.text === answer)
                .length === 1,
            "terminalAnswer",
          );
          record("completed", "core");
          result.stage = "visible-answer";
          const visible = page
            .locator('[data-turn-id="' + turnId + '"][data-turn-status="completed"]')
            .getByText(answer, { exact: true });
          await visible
            .first()
            .waitFor()
            .catch((error) => {
              if (error.name === "TimeoutError") oracle(false, "visibleAnswer");
              throw error;
            });
          oracle(
            (await page.locator(".messages").getByText(answer, { exact: true }).count()) === 1,
            "visibleAnswer",
          );
          record("answer", "renderer");
          if (withhold) {
            const expectedTurn = turnId;
            await wait("withheld-recheck", () => {
              originalReceipt(wire.receipt!, expectedTurn);
              return wire.stats.withheld >= 2;
            });
            oracle(await projected(), "unknown");
            record("unknownRechecked", "renderer");
          }
          assert(wire.stats.hits === 1 && !wire.stats.invalid);
          oracle(wire.stats.dispatches === 1, "singleDispatch");

          oracle(
            provider.records.length === script.length &&
              provider.records.every((r) => r.closed && r.finished),
            "providerCount",
          );
          break;
        }
    }
  }
}
