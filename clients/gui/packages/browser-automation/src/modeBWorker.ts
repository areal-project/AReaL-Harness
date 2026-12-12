import { connect } from "node:net";
import { createInterface } from "node:readline";
import { randomUUID, createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import type { Browser } from "playwright-core";
import { ModeBSidecar } from "./modeBSidecar.js";

// 固定 Playwright 的进程内管道接口。这里不建立 TCP 监听，也不向上游转发调试消息。
async function attach() {
  const { chromium } = require(process.argv[2]) as {
    chromium: { _connectOverCDPTransport(transport: unknown): Promise<Browser> };
  };
  const pipe = connect("pipe");
  let rest = "";
  const transport = {
    onmessage: undefined as undefined | ((value: unknown) => void),
    onclose: undefined as undefined | (() => void),
    send(value: unknown) {
      pipe.write(JSON.stringify(value) + "\0");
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
      for (const message of messages) transport.onmessage?.(JSON.parse(message));
    })
    .on("close", () => transport.onclose?.());
  return chromium._connectOverCDPTransport(transport);
}

type Point = { x: number; y: number };
type Input = {
  id: string;
  method: string;
  origin: string;
  fence: { page: { pageId: string }; controlEpoch: number };
  params: {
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
async function run() {
  const browser = await attach();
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
  async function dispatch({ method, params: p, fence, origin: allowed }: Input) {
    if (method === "browser.session.open" && !side) {
      if (
        p.viewport.scale !== 1 ||
        (p.initialUrl && p.initialUrl !== "about:blank" && new URL(p.initialUrl).origin !== allowed)
      )
        throw Error();
      const { width, height } = p.viewport;
      origin = allowed;
      side = await ModeBSidecar.attach(browser, true, p.initialUrl, { width, height }, origin);
      epoch = side.snapshot().identity.controlEpoch;
      current = fence;
      return { confirmed: true };
    }
    if (!side || !current || side.snapshot().identity.controlEpoch !== epoch) throw Error();
    const page = side;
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
      if (frame) return { bytes };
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
  for await (const line of createInterface({ input: process.stdin })) {
    const input: Input = JSON.parse(line);
    const result = await dispatch(input).catch(() => ({ error: "blocked" }));
    console.log(JSON.stringify({ id: input.id, result }));
  }
  await browser.close();
}
void run().catch(() => process.exit(1));
