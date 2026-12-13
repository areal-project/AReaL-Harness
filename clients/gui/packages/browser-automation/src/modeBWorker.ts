import { connect } from "node:net";
import { createInterface } from "node:readline";
import { randomUUID, createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import type { Browser } from "playwright-core";
import { ModeBSidecar } from "./modeBSidecar.js";

// 固定 Playwright 的进程内管道接口。这里不建立 TCP 监听，也不向上游转发调试消息。
async function attach(policy: NetworkPolicy) {
  const { chromium } = require(process.argv[2]) as {
    chromium: { _connectOverCDPTransport(transport: unknown): Promise<Browser> };
  };
  const pipe = connect("pipe");
  let rest = "";
  const transport = {
    onmessage: undefined as undefined | ((value: unknown) => void),
    onclose: undefined as undefined | (() => void),
    send(value: unknown) {
      void policy
        .send(value as Parameters<NetworkPolicy["send"]>[0])
        .then((v) => pipe.write(JSON.stringify(v) + "\0"))
        .catch(() => pipe.destroy());
    },
    close() {
      pipe.destroy();
    },
  };
  pipe
    .setEncoding("utf8")
    .on("data", (chunk) => {
      rest += chunk;
      if (rest.length > 16777216) return pipe.destroy();
      const messages = rest.split("\0");
      rest = messages.pop()!;
      for (const message of messages) {
        const data = JSON.parse(message);
        policy.observe(data);
        transport.onmessage?.(data);
      }
    })
    .on("close", () => transport.onclose?.());
  return chromium._connectOverCDPTransport(transport);
}

type Point = { x: number; y: number };
type Input = {
  id: string;
  method: string;

  fence: {
    page: { pageId: string };
    pageGeneration: number;
    documentGeneration: number;
    controlEpoch: number;
  };
  params: PageInput & {
    initialUrl?: string;
    viewport: { width: number; height: number; scale: number };
    mode?: string;
    op?: string;
    rect?: Point & { width: number; height: number };
    point: Point;
    selectionId?: string;
    captureId?: string;
    arguments: { operation: string; parameters: Point & { action: string; pageId: string } };
    browserApproval: { plan: { preparedActionId: string } };
  };
};
import { Pages, type PageInput } from "./modeBPages.js";
import { NetworkPolicy } from "./modeBPolicy.js";
import { annotation } from "./features/annotation.js";
import { transfer } from "./features/transfer.js";
import { profile } from "./features/profile.js";
async function run() {
  const pending = new Map<string, (ports: number[]) => void>();
  const network = new NetworkPolicy(
    () =>
      new Promise((resolve) => {
        const policy = randomUUID();
        const timer = setTimeout(() => process.exit(1), 3000);
        pending.set(policy, (ports) => {
          clearTimeout(timer);
          resolve(ports);
        });
        console.log(JSON.stringify({ policy }));
      }),
  );
  const browser = await attach(network);
  const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block" });
  await network.install(context);
  const pages = new Pages(context, network);
  const grants = new Map<string, unknown>();
  browser.once("disconnected", () => process.exit(1));
  let side: ModeBSidecar | undefined,
    current: Input["fence"] | undefined,
    epoch = 0;
  let capture: string | undefined,
    origin = "";
  let approvedHit: Awaited<ReturnType<ModeBSidecar["buttonAt"]>> | undefined;
  let selection:
    | { id: string; point: Point; hit: Awaited<ReturnType<ModeBSidecar["hit"]>> }
    | undefined;
  async function dispatch({ method, params: p, fence }: Input) {
    const id = fence.page.pageId;
    if (method === "browser.session.open" && !current) {
      const tab = await pages.add(id, p.viewport);
      side = tab.side;
      if (p.initialUrl && p.initialUrl !== "about:blank")
        await pages.command(id, { op: "navigate", url: p.initialUrl });
      await side.input.send("Page.resetNavigationHistory");
      tab.generation = 1;
      epoch = side.snapshot().identity.controlEpoch;
      current = fence;
      return { confirmed: true };
    }
    if (!side || !current) throw Error();
    const page = side;
    if (method === "browser.page.command" && same(current, fence)) {
      let next: string | undefined;
      try {
        next = await pages.command(id, p);
      } catch (e) {
        return {
          rejected: true,
          reason:
            (e as Error).message.match(
              /^(net::ERR_[A-Z_]+|NAVIGATION_FAILED|FORBIDDEN|INVALID_PARAMS|LIMIT_EXCEEDED|STALE_GENERATION)$/,
            )?.[0] ?? "PROVIDER_LOST",
        };
      }
      capture = selection = approvedHit = undefined;
      grants.clear();
      const ids = [...pages.tabs.keys()];
      if (!next) return { confirmed: true, closed: true, ids };
      const tab = pages.tabs.get(next)!;
      if (id !== next) await page.returnControlToAgent().catch(() => {});
      side = tab.side;
      await side.userTakeover();
      epoch = side.snapshot().identity.controlEpoch;
      current = {
        ...fence,
        page: { ...fence.page, pageId: next },
        documentGeneration: tab.generation,
        pageGeneration: fence.pageGeneration + Number(next !== id),
        controlEpoch: fence.controlEpoch + 1,
      };
      return { confirmed: true, next: current, ids, viewport: tab.viewport };
    }
    if (
      method === "sync" &&
      same(
        {
          ...current,
          documentGeneration: pages.tabs.get(id)?.generation,
          controlEpoch: current.controlEpoch + 1,
        },
        fence,
      )
    ) {
      current = fence;
      epoch = page.snapshot().identity.controlEpoch;
      return { confirmed: true };
    }
    if (page.page.isClosed() || page.snapshot().owner === "closed") return { crashed: true };
    if (pages.tabs.get(id)?.generation !== current.documentGeneration) {
      if (method === "frame" && same(current, fence)) {
        capture = selection = approvedHit = undefined;
        grants.clear();
        return { changed: true, documentGeneration: pages.tabs.get(id)?.generation };
      }
      throw Error();
    }
    if (page.snapshot().identity.controlEpoch !== epoch) {
      epoch = page.snapshot().identity.controlEpoch;
      capture = selection = approvedHit = undefined;
    }
    origin = new URL(page.page.url()).origin;
    const feature = [annotation, transfer, profile].find((x) => method.startsWith(x.prefix));
    if (feature && same(current, fence))
      return feature.handle({
        method,
        params: p,
        pages,
        network,
        grants,
        window: page.input,
        pageId: id,
      });
    const valid = () => page.snapshot().identity.controlEpoch === epoch;
    if (method === "browser.control.take" || method === "browser.control.release") {
      if (!same({ ...current, controlEpoch: current.controlEpoch + 1 }, fence)) throw Error();
      const result = await (method === "browser.control.take"
        ? page.userTakeover()
        : page.returnControlToAgent());
      current = fence;
      epoch = result.controlEpoch;
      capture = selection = undefined;
      return { confirmed: true, drained: true };
    }
    if (!same(current, fence)) throw Error();
    if (method === "frame" || method === "browser.capture") {
      const frame = method === "frame";
      let clip = p.mode === "region" ? p.rect : undefined;
      if (p.mode === "element") {
        if (
          !selection ||
          selection.id !== p.selectionId ||
          !same(selection.hit, await page.hit(selection.point.x, selection.point.y))
        )
          throw Error();
        clip = selection.hit.rect;
      }
      const buffer = valid() && (await page.pixels(frame ? "jpeg" : "png", clip));
      if (!buffer) return { blocked: true };
      if (!valid() || buffer.length > (frame ? 524288 : 1400000)) {
        buffer.fill(0);
        return { blocked: true };
      }
      const bytes = buffer.toString("base64");
      buffer.fill(0);
      if (frame)
        return {
          bytes,
          width: pages.tabs.get(id)!.viewport.width,
          height: pages.tabs.get(id)!.viewport.height,
        };
      selection = undefined;
      capture = p.mode === "viewport" ? randomUUID() : undefined;
      return { confirmed: true, bytes, captureId: capture ?? randomUUID() };
    }
    if (method === "browser.select" && p.op === "cancel" && selection?.id === p.selectionId) {
      selection = undefined;
      return { confirmed: true };
    }
    if (method === "browser.select" && p.op === "pick" && capture && capture === p.captureId) {
      const hit = await page.hit(p.point.x, p.point.y);
      if (!valid()) throw Error();
      selection = { id: randomUUID(), hit, point: p.point };
      return { confirmed: true, selectionId: selection.id, rect: hit.rect };
    }
    if (method === "browser.check" && selection && selection.id === p.selectionId) {
      const hit = await page.hit(selection.point.x, selection.point.y);
      return valid() && same(hit, selection.hit) ? { rect: hit.rect } : {};
    }
    const { operation, parameters } = p.arguments;
    const { x, y, pageId, action } = parameters;
    if (
      operation !== "act" ||
      action !== "click" ||
      pageId !== fence.page.pageId ||
      !same(parameters, { x, y, pageId, action }) ||
      !Number.isSafeInteger(x) ||
      !Number.isSafeInteger(y)
    )
      throw Error();
    if (method === "areal/browser/prepare") {
      approvedHit = await page.buttonAt(x, y);
      if (!valid()) throw Error();
      const plan = page.prepareAction({ kind: "click", x, y });
      if (!plan.ok) throw Error();
      return {
        preparedActionId: plan.planId,
        pageId,
        operation,
        origin,
        parameters,
        fingerprint: createHash("sha256")
          .update(JSON.stringify([parameters, fence, approvedHit]))
          .digest("hex"),
      };
    }
    if (method === "item/tool/call") {
      const hit = approvedHit;
      approvedHit = undefined;
      if (!hit || !same(hit, await page.buttonAt(x, y)) || !valid()) throw Error();
      const result = await page.executePreparedAction(p.browserApproval.plan.preparedActionId);
      if (result.ok && valid())
        return { success: true, contentItems: [{ type: "inputText", text: "clicked" }] };
    }
    throw Error();
  }
  console.log("READY");
  let queue = Promise.resolve();
  for await (const line of createInterface({ input: process.stdin })) {
    const input: Input & { policy?: string; ports: number[] } = JSON.parse(line);
    if (input.policy) {
      pending.get(input.policy)?.(input.ports);
      pending.delete(input.policy);
      continue;
    }
    queue = queue.then(async () => {
      const result = await dispatch(input).catch(() => ({ error: "blocked" }));
      console.log(JSON.stringify({ id: input.id, result }));
    });
  }
  await browser.close();
}
void run().catch(() => process.exit(1));
