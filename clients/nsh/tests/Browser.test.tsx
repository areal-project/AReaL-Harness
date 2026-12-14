import { test, expect } from "nsh/test";
import { Viewport, point, type Request } from "../features/browser/viewport";
const target = { projectId: "project", threadId: "thread", serviceGeneration: "service" };
const page = { target, sessionId: "session", providerGeneration: "provider", pageId: "page" };
const fence = { page, pageGeneration: 1, documentGeneration: 1, controlEpoch: 1 };
const state = {
  fence,
  revision: 1,
  owner: "agent",
  phase: "ready",
  cleanupConfirmed: false,
} as const;
function fixture() {
  const calls: string[] = [];
  let id = 0;
  const rpc: Request = async <T,>(
    method: string,
    params: Record<string, unknown>,
    commandId?: string,
  ) => {
    calls.push(method);
    if (method === "browser.session.subscribe")
      return {
        subscriptionId: String(++id),
        sequence: 0,
        state,
        stream: {
          streamId: "stream",
          codec: "jpeg",
          maxBytes: 524288,
          maxFps: params.maxFps,
        },
      } as T;
    return { commandId, state, submissionUnknown: false, admissionState: "accepted" } as T;
  };
  const pending: ((s: string | null) => void)[] = [],
    seen: number[] = [];
  const client = new Viewport(target, rpc, async (bytes) => {
    seen.push(bytes[0]);
    return new Promise((resolve) => pending.push(resolve));
  });
  return { client, pending, seen, calls };
}
async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}
test("Browser coalesces slow frames and revocation fences late decode", async () => {
  const { client, pending, seen } = fixture();
  await client.open("");
  for (let i = 1; i < 50; i++) client.frame(new Uint8Array([i]));
  expect(seen.length).toBe(1);
  pending.shift()!(null);
  await flush();
  expect(seen.join(",")).toBe("1,49");
  client.disconnect();
  pending.shift()!(
    JSON.stringify({
      streamId: "stream",
      subscriptionId: "1",
      seq: 49,
      width: 1,
      height: 1,
      payloadBytes: 1,
      fence,
    }),
  );
  await flush();
  expect(client.view.picture === undefined).toBe(true);
  expect(client.view.state === undefined).toBe(true);
});
test("Browser restarts on gap, ignores old events and hides without closing page", async () => {
  const { client, calls } = fixture();
  await client.open("");
  client.event({
    event: "browser.updated",
    state,
    sequence: 2,
    subscriptionId: "1",
    cause: "control",
  });
  await flush();
  expect(calls.join(",")).toBe(
    "browser.session.open,browser.session.subscribe,subscription.close,browser.session.subscribe",
  );
  client.event({
    event: "browser.updated",
    state,
    sequence: 3,
    subscriptionId: "1",
    cause: "control",
  });
  await client.hide();
  expect(calls.length).toBe(5);
  expect(calls[4]).toBe("subscription.close");
  expect(client.view.state?.fence.page.pageId).toBe("page");
});
test("Browser frozen projection excludes letterbox and preserves CSS coordinates", () => {
  const box = { width: 320, height: 400 },
    image = { width: 1600, height: 1200 };
  expect(point(box, image, 50, 20) === undefined).toBe(true);
  expect(point(box, image, 160, 200)?.x).toBe(400);
  expect(point(box, image, 160, 200)?.y).toBe(300);
});

test("Browser runtime status is passive and actions bind the Host operation", async () => {
  const calls: string[] = [];
  const rpc: Request = async <T,>(
    method: string,
    params: Record<string, unknown>,
    id?: string,
  ) => {
    calls.push(method);
    expect(!!id).toBe(method !== "browser.runtime.status");
    expect(!!params.userIntent).toBe(!!id);
    if (method === "browser.runtime.cancel") expect(params.operationId).toBe("active");
    return {
      phase: id ? "installing" : "missing",
      canManage: true,
      digest: "pinned",
      installedVersions: [],
      operationId: "active",
    } as T;
  };
  const client = new Viewport(target, rpc, undefined, undefined, true);
  expect((await client.runtime("status")).digest).toBe("pinned");
  expect(calls.length).toBe(1);
  const progress = await client.runtime("import", { archive: "/media", descriptor: "/signed" });
  await client.runtime("cancel", { operationId: progress.operationId });
  expect(calls.join(",")).toBe(
    "browser.runtime.status,browser.runtime.import,browser.runtime.cancel",
  );
});
