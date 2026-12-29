import { describe, expect, test } from "vite-plus/test";
import { HostBrowser, decodeBrowserFrame, viewportPoint, type ReadTransport } from "@areal/client";
import type { BrowserSessionSubscribeResult } from "@areal/client/protocol";
import { profile } from "./host-browser/profile.js";
import { candidatePreview } from "./host-browser-preview.js";
import { buttonOrder } from "../../../../packages/browser-automation/src/modeBAx.ts";

const target = { projectId: "project", threadId: "thread", serviceGeneration: "core" };
const page = { target, pageId: "page", sessionId: "session", providerGeneration: "provider" };
const fence = { page, controlEpoch: 1, documentGeneration: 1, pageGeneration: 1 };
const sub: BrowserSessionSubscribeResult = {
  state: { fence, owner: "agent", phase: "ready", revision: 1, cleanupConfirmed: false },
  sequence: 0,
  subscriptionId: "sub",
  stream: { streamId: "stream", maxFps: 5, maxBytes: 524288, codec: "jpeg" },
};
const jpeg = new Uint8Array([255, 216, 255, 192, 0, 7, 8, 4, 56, 7, 128, 255, 217]);
function packet(fields: Record<string, unknown> = {}, data = jpeg) {
  const header = new TextEncoder().encode(
    JSON.stringify({
      v: 1,
      subscriptionId: "sub",
      streamId: "stream",
      fence,
      seq: 2,
      ptsMs: 1,
      width: 1920,
      height: 1080,
      codec: "jpeg",
      payloadBytes: data.length,
      ...fields,
    }),
  );
  const bytes = new Uint8Array(4 + header.length + data.length);
  new DataView(bytes.buffer).setUint32(0, header.length);
  bytes.set(header, 4);
  bytes.set(data, 4 + header.length);
  return bytes.buffer;
}
test("lossless desktop frames require a matching hybrid subscription, dimensions and fence", () => {
  const hybrid = structuredClone(sub);
  hybrid.stream = { ...sub.stream!, codec: "hybrid", maxBytes: 8388608, maxFps: 60 };
  const data = new Uint8Array(36);
  const view = new DataView(data.buffer);
  [0x89504e47, 0x0d0a1a0a, 13, 0x49484452, 3840, 2160, 0, 0x49454e44, 0xae426082].forEach((v, i) =>
    view.setUint32(i * 4, v),
  );
  const header = {
    codec: "png",
    width: 3840,
    height: 2160,
    viewport: { width: 1920, height: 1080, scale: 2 },
  };
  const frame = packet(header, data);
  expect(decodeBrowserFrame(frame, hybrid, 0)?.image.type).toBe("image/png");
  expect(decodeBrowserFrame(frame, sub, 0)).toBeUndefined();
  for (const change of [
    { viewport: undefined },
    { width: 3839 },
    { fence: { ...fence, controlEpoch: 2 } },
  ])
    expect(decodeBrowserFrame(packet({ ...header, ...change }, data), hybrid, 0)).toBeUndefined();
  data[35] = 0;
  expect(decodeBrowserFrame(packet(header, data), hybrid, 0)).toBeUndefined();
});

describe("browser JPEG", () => {
  test("accepts exact limits and frame gaps", () => {
    expect(decodeBrowserFrame(packet(), sub, 0)?.jpeg.size).toBe(jpeg.length);
    const bytes = new Uint8Array(524288);
    bytes.set(jpeg);
    bytes.set([255, 217], bytes.length - 2);
    expect(decodeBrowserFrame(packet({}, bytes), sub, 1)?.jpeg.size).toBe(524288);
    expect(decodeBrowserFrame(packet({}, new Uint8Array(524289)), sub, 1)).toBeUndefined();
  });
  for (const fields of [
    { seq: 1 },
    { seq: 0 },
    { seq: 2.5 },
    { width: 1921 },
    { height: 1081 },
    { height: 20 },
    { payloadBytes: 3 },
    { v: 2 },
    { codec: "png" },
    { streamId: "other" },
    { subscriptionId: "other" },
    { fence: { ...fence, controlEpoch: 2 } },
    { fence: { ...fence, page: { ...page, providerGeneration: "rotated" } } },
    { extra: "x".repeat(2048) },
  ]) {
    test("rejects " + Object.keys(fields)[0] + " " + JSON.stringify(fields).slice(0, 24), () =>
      expect(decodeBrowserFrame(packet(fields), sub, 1)).toBeUndefined(),
    );
  }
  test("rejects truncation, invalid UTF-8, length and endianness", () => {
    const bytes = packet();
    for (const n of [0, 3, 4, 6, bytes.byteLength - 1])
      expect(decodeBrowserFrame(bytes.slice(0, n), sub, 0)).toBeUndefined();
    new Uint8Array(bytes)[4] = 255;
    expect(decodeBrowserFrame(bytes, sub, 0)).toBeUndefined();
    const view = new DataView(bytes);
    view.setUint32(0, view.getUint32(0), true);
    expect(decodeBrowserFrame(bytes, sub, 0)).toBeUndefined();
  });
});
for (const [dpr, zoom, w, h] of [
  [1, 1, 800, 600],
  [2, 1, 800, 600],
  [2, 1.25, 420, 860],
  [1, 0.75, 1000, 280],
  [2, 1.5, 390, 844],
]) {
  test(`CSS bounds at ${dpr}x and zoom ${zoom} in ${w}x${h}`, () => {
    const viewport = { width: 800 / zoom, height: 600 / zoom };
    const frame = { width: 800 * dpr, height: 600 * dpr };
    const point = (x: number, y: number) =>
      viewportPoint({ left: 10, top: 5, width: w, height: h }, frame, viewport, x + 10, y + 5);
    const k = Math.min(w / 800, h / 600);
    for (const [u, v] of [
      [0.1, 0.95],
      [0.5, 0.5],
      [0.999, 0.001],
    ]) {
      const result = point(w / 2 + (u - 0.5) * 800 * k, h / 2 + (v - 0.5) * 600 * k);
      expect(Math.abs(result!.x - u * viewport.width)).toBeLessThanOrEqual(2);
      expect(Math.abs(result!.y - v * viewport.height)).toBeLessThanOrEqual(2);
    }
    expect(point(w, h)).toBeUndefined();
    if (w / 800 !== h / 600) expect(point(1, 1)).toBeUndefined();
  });
}
test("AX traversal respects frame, private subtree and child order, never reflecting GET values", () => {
  const node = (nodeId: string, role: string, childIds: string[] = [], frameId = "main") => ({
    nodeId,
    frameId,
    role: { value: role },
    childIds,
    backendDOMNodeId: Number(nodeId),
    value: { value: "private-query" },
    name: { value: "GET ?q=private-query" },
  });
  expect(
    buttonOrder(
      [
        node("1", "RootWebArea", ["3", "2", "4", "5"]),
        node("2", "button"),
        node("3", "button"),
        node("4", "searchbox", ["6"]),
        node("5", "button", [], "child"),
        node("6", "button"),
      ],
      "main",
    ),
  ).toEqual([3, 2]);
});
test("candidate never falls back or replays a pending take; release means page close", async () => {
  const browser = new HostBrowser({ target, intent: async () => {} });
  const calls: string[] = [];
  let command = "";
  const state = { ...sub.state };
  browser.connect({
    close() {},
    request: async () => ({}),
    write: async (method, _params, _context, id) => {
      calls.push(method);
      if (id) command = id;
      if (method === "browser.control.take")
        return { commandId: command, admissionState: "pending" };
      if (method === "command.read") {
        state.owner = "human";
        return { browserResult: { commandId: command, admissionState: "accepted", state } };
      }
      if (method === "browser.close") state.cleanupConfirmed = true;
      return { commandId: command, admissionState: "accepted", state };
    },
  });
  const { preview } = candidatePreview(browser);
  await preview({ ...target, operation: "newPage" });
  await expect(preview({ ...target, operation: "reload" })).rejects.toThrow();
  await expect(preview({ ...target, operation: "claim" })).rejects.toThrow();
  await preview({ ...target, operation: "takeover", userIntent: true });
  await preview({ ...target, operation: "release", userIntent: true });
  expect(calls).toEqual([
    "browser.session.open",
    "browser.control.take",
    "command.read",
    "browser.close",
  ]);
});

test("a human closes the tab after takeover without closing the entire browser", async () => {
  const browser = new HostBrowser({ target });
  const calls: string[] = [];
  browser.connect(
    {
      close() {},
      request: async () => ({}),
      async write(method, params, _context, commandId) {
        calls.push(String(params.op ?? method));
        const state = {
          ...sub.state,
          owner: method === "browser.session.open" ? "agent" : "human",
          revision: calls.length,
        };
        return {
          commandId,
          admissionState: "accepted",
          submissionUnknown: false,
          method,
          op: params.op,
          state:
            params.op === "closeTab"
              ? { ...state, cleanupConfirmed: true, phase: "closed", owner: "closed" }
              : state,
          pages: [],
        };
      },
    },
    new Set(["browser.session.open", "browser.control.take", "browser.page.command"]),
  );
  const { preview } = candidatePreview(browser);
  await preview({ ...target, operation: "newPage" });
  await preview({ ...target, operation: "takeover", userIntent: true });
  await preview({ ...target, operation: "release", userIntent: true, pageId: page.pageId });
  expect(calls).toEqual(["browser.session.open", "browser.control.take", "closeTab"]);
});

test("desktop navigation waits for one confirmed take and uses the new epoch", async () => {
  const browser = new HostBrowser({ target });
  const calls: string[] = [];
  const state = structuredClone(sub.state);
  let takeId: string | undefined;
  browser.connect(
    {
      close() {},
      request: async () => structuredClone(sub),
      write: async (method, params, _, commandId) => {
        calls.push(method);
        if (method === "browser.control.take") {
          takeId = commandId;
          return { commandId, admissionState: "pending" };
        }
        if (method === "command.read") {
          expect(params.commandId).toBe(takeId);
          state.owner = "human";
          state.fence.controlEpoch++;
          state.revision++;
          return {
            browserResult: structuredClone({
              commandId: takeId,
              admissionState: "accepted",
              state,
            }),
          };
        }
        if (method === "browser.page.command") {
          expect(params.fence).toEqual(state.fence);
          state.fence.controlEpoch++;
          state.revision++;
        }
        return structuredClone({
          method,
          op: params.op,
          commandId,
          admissionState: "accepted",
          submissionUnknown: false,
          state,
        });
      },
    },
    new Set([
      "browser.session.open",
      "browser.session.subscribe",
      "browser.control.take",
      "browser.page.command",
    ]),
    true,
  );
  const { preview } = candidatePreview(browser);
  await preview({ ...target, operation: "newPage" });
  const shown = await preview({ ...target, operation: "show", pageId: "page" });
  expect(shown.url).toBe("about:blank");
  const next = await preview({
    ...target,
    operation: "navigate",
    pageId: "page",
    url: "https://example.org/",
  });
  expect(next.url).toBe("https://example.org/");
  expect(calls).toEqual([
    "browser.session.open",
    "browser.control.take",
    "command.read",
    "browser.page.command",
  ]);
});
function gate() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function desktopRace() {
  const browser = new HostBrowser({ target });
  const state = structuredClone(sub.state);
  const started = gate();
  const release = gate();
  const calls: string[] = [];
  browser.connect(
    {
      close() {},
      request: async () => structuredClone(sub),
      write: async (method, params, _, commandId) => {
        if (method !== "browser.session.open") {
          const op = method === "browser.control.take" ? "take" : String(params.op);
          calls.push(op);
          if (calls.length === 1) {
            started.resolve();
            await release.promise;
          } else if (state.revision === 1) throw Error("STALE_EPOCH");
          expect(params.fence).toEqual(state.fence);
          if (op === "take") state.owner = "human";
          if (op === "navigate") state.fence.documentGeneration++;
          if (op === "take" || op === "navigate") state.fence.controlEpoch++;
          state.revision++;
        }
        return structuredClone({
          method,
          op: params.op,
          commandId,
          admissionState: "accepted",
          submissionUnknown: false,
          state,
        });
      },
    },
    undefined,
    true,
  );
  const { preview } = candidatePreview(browser);
  const input = {
    ...target,
    pageId: "page",
    operation: "input",
    pageGeneration: 1,
    documentGeneration: 1,
  } as const;
  return {
    calls,
    started: started.promise,
    release,
    open: () => preview({ ...target, operation: "newPage" }),
    navigate: (signal?: AbortSignal, documentGeneration = 1) =>
      preview({
        ...target,
        pageId: "page",
        operation: "navigate",
        url: "https://example.org/",
        ...(signal ? { signal, sessionId: "session", pageGeneration: 1, documentGeneration } : {}),
      }),
    resize: () => preview({ ...input, event: { kind: "resize", width: 720, height: 400 } }),
    type: () => preview({ ...input, event: { kind: "insertText", text: "中文" } }),
  };
}

test("queued navigation checks its document and cancellation across takeover", async () => {
  const race = desktopRace();
  await race.open();
  const cancel = new AbortController();
  await expect(race.navigate(cancel.signal, 2)).rejects.toThrow("Stale browser page");
  expect(race.calls).toEqual([]);
  const pending = race.navigate(cancel.signal);
  await race.started;
  cancel.abort();
  race.release.resolve();
  await expect(pending).rejects.toThrow("Stale browser page");
  expect(race.calls).toEqual(["take"]);
});

test("first navigation drains takeover before layout and never types into the replacement document", async () => {
  const race = desktopRace();
  await race.open();
  const navigation = race.navigate();
  await race.started;
  const layout = race.resize();
  const typing = expect(race.type()).rejects.toThrow("Stale browser page");
  race.release.resolve();
  const [, resized] = await Promise.all([navigation, layout, typing]);
  expect(resized?.documentGeneration).toBe(2);
  expect(race.calls).toEqual(["take", "navigate", "input"]);
});

test("an admitted layout completes before navigation takes control", async () => {
  const race = desktopRace();
  await race.open();
  const layout = race.resize();
  await race.started;
  const navigation = race.navigate();
  race.release.resolve();
  await Promise.all([layout, navigation]);
  expect(race.calls).toEqual(["input", "take", "navigate"]);
});

test("a genuine resize failure is reported without retrying or sending queued input", async () => {
  const race = desktopRace();
  await race.open();
  const layout = race.resize();
  await race.started;
  const input = race.type();
  race.release.reject(Error("PROVIDER_LOST"));
  await Promise.all([
    expect(layout).rejects.toThrow("PROVIDER_LOST"),
    expect(input).rejects.toThrow("PROVIDER_LOST"),
  ]);
  expect(race.calls).toEqual(["input"]);
});

test("state subscriber cannot supersede a pending live viewport on blank open", async () => {
  const browser = new HostBrowser({ target });
  const close: string[] = [];
  browser.connect({
    close() {},
    request: async (method, params) => {
      if (method === "subscription.close") {
        close.push(String(params.subscriptionId));
        return { closed: true };
      }
      return params.frames
        ? structuredClone(sub)
        : { ...sub, stream: undefined, subscriptionId: "state" };
    },
  });
  await Promise.all([browser.show(fence), browser.show(fence, false)]);
  expect(close).not.toContain("sub");
  await browser.hide();
  expect(close).toContain("sub");
});

test("a later document replaces the new-tab empty state even without an address event", async () => {
  const browser = new HostBrowser({ target });
  const state = structuredClone(sub.state);
  browser.connect({
    close() {},
    request: async () => ({}),
    write: async (_method, _params, _ctx, commandId) => ({
      commandId,
      admissionState: "accepted",
      state,
    }),
  });
  const { preview } = candidatePreview(browser);
  expect((await preview({ ...target, operation: "newPage" })).url).toBe("about:blank");
  browser.onState?.({ ...state, fence: { ...state.fence, documentGeneration: 2 } });
  expect((await preview({ ...target, operation: "state" })).url).not.toBe("about:blank");
});

function liveDesktop(write?: ReadTransport["write"]) {
  const browser = new HostBrowser({ target });
  const view = candidatePreview(browser);
  const state = { ...sub.state, owner: "human" as const };
  browser.connect(
    {
      close() {},
      request: async () => ({ ...sub, state, stream: { ...sub.stream, codec: "hybrid" } }),
      write,
    },
    undefined,
    true,
  );
  browser.pages = [page];
  let sequence = 0;
  const update = (fields: Partial<import("@areal/client/protocol").BrowserUpdated>) =>
    browser.event({
      event: "browser.updated",
      subscriptionId: "sub",
      cause: "navigation",
      sequence: ++sequence,
      state,
      ...fields,
    });
  return {
    browser,
    view,
    state,
    update,
    read: () => view.preview({ ...target, operation: "state" }),
  };
}

test("committed link, back and forward use Chromium addresses and capabilities", async () => {
  const { browser, state, read, update } = liveDesktop();
  await browser.show(fence);
  for (const [generation, title] of [
    [2, "B"],
    [3, "A"],
    [4, "B"],
  ] as const) {
    const navigation = {
      title,
      url: "https://example.org/" + title,
      canGoBack: title === "B",
      canGoForward: title === "A",
      inspecting: false,
    };
    const committed = {
      ...state,
      revision: generation,
      fence: { ...fence, documentGeneration: generation },
    };
    update({ state: committed });
    expect((await read()).url).toBe("");
    update({ state: committed, navigation });
    expect((await read()).browser).toMatchObject(navigation);
    expect((await read()).url).toBe(navigation.url);
  }
});

test("inspector handoff is visible until the inspector closes", async () => {
  const { browser, read, update } = liveDesktop();
  await browser.show(fence);
  for (const inspecting of [true, false]) {
    update({
      navigation: {
        title: "A",
        url: "https://example.org/",
        canGoBack: false,
        canGoForward: false,
        inspecting,
      },
    });
    expect((await read()).browser.inspecting).toBe(inspecting);
  }
});

test("a rejected handoff preserves the desktop frame but changing generation clears it", async () => {
  const { browser, state, update } = liveDesktop();
  await browser.show(fence);
  let clears = 0;
  browser.onFrame = () => clears++;
  update({ state: { ...state, owner: "transferring", phase: "draining", revision: 2 } });
  update({ cause: "blocked", state: { ...state, revision: 3 } });
  expect(clears).toBe(0);
  update({ state: { ...state, revision: 4, fence: { ...fence, pageGeneration: 2 } } });
  expect(clears).toBe(1);
});

test.each(["capture", "annotation"] as const)(
  "a rejected %s settles before the next input without a ready event",
  async (kind) => {
    const browser = new HostBrowser({ target });
    const { preview } = candidatePreview(browser);
    const ready = { ...sub.state, owner: "human" as const, revision: 3 };
    let subscriptions = 0;
    const writes: string[] = [];
    browser.connect(
      {
        close() {},
        async request(method) {
          if (method === "subscription.close") return {};
          expect(method).toBe("browser.session.subscribe");
          subscriptions++;
          return { ...sub, state: subscriptions === 1 ? { ...ready, revision: 1 } : ready };
        },
        async write(method, params, _, commandId) {
          writes.push(method);
          if (params.op === "input")
            return {
              method,
              op: "input",
              commandId,
              admissionState: "accepted",
              submissionUnknown: false,
              state: ready,
            };
          browser.event({
            event: "browser.updated",
            cause: "control",
            subscriptionId: sub.subscriptionId,
            sequence: 1,
            state: { ...ready, owner: "transferring", phase: "draining", revision: 2 },
          });
          return {
            commandId,
            admissionState: "rejected",
            submissionUnknown: false,
            error: { code: "CAPTURE_BLOCKED" },
            ...(kind === "capture" ? { state: ready } : {}),
          };
        },
      },
      undefined,
      true,
    );
    browser.pages = [page];
    await browser.show(fence);
    const attempt =
      kind === "capture"
        ? browser.capture({ mode: "viewport", fence, userIntent: true })
        : browser.command("browser.annotation.command", {
            op: "captureStyleTrialAfter",
            fence,
            trialId: crypto.randomUUID(),
            revision: 1,
            userIntent: true,
          });
    await expect(attempt).rejects.toMatchObject({ code: "CAPTURE_BLOCKED" });
    expect(await preview({ ...target, operation: "state" })).toMatchObject({
      phase: "ready",
      browser: { control: "human" },
    });
    await preview({
      ...target,
      operation: "input",
      pageId: page.pageId,
      documentGeneration: 1,
      pageGeneration: 1,
      event: { kind: "insertText", text: "a" },
    });
    expect(subscriptions).toBe(kind === "capture" ? 1 : 2);
    expect(writes).toEqual([
      kind === "capture" ? "browser.capture" : "browser.annotation.command",
      "browser.page.command",
    ]);
  },
);

test.each(["hide", "disconnect"] as const)(
  "coalesces the replacement frame subscription after %s while the first is pending",
  async (transition) => {
    const browser = new HostBrowser({ target });
    const delayed = gate();
    const calls: string[] = [];
    const connection = (owner: string): ReadTransport => ({
      close() {},
      async request(method, params) {
        if (method === "subscription.close") {
          calls.push(owner + ":close:" + params.subscriptionId);
          return {};
        }
        calls.push(owner + ":subscribe");
        const first = calls.length === 1;
        if (first) await delayed.promise;
        return { ...sub, subscriptionId: first ? "old" : "new" };
      },
    });
    browser.connect(connection("first"));
    const pending = browser.show(fence);
    const owner = transition === "hide" ? "first" : "second";
    if (transition === "hide") await browser.suspendFrames();
    else browser.connect(connection(owner));
    await Promise.all([browser.show(fence), browser.show(fence)]);
    delayed.resolve();
    if (transition === "disconnect") await expect(pending).rejects.toThrow("Browser disconnected");
    else await pending;
    await browser.hide();
    expect(calls).toEqual([
      "first:subscribe",
      owner + ":subscribe",
      ...(transition === "hide" ? ["first:close:old"] : []),
      owner + ":close:new",
    ]);
  },
);

test.each([
  ["navigate", "switch"],
  ["captureRegion", "switch"],
  ["clearCache", "switch"],
  ["navigate", "revoke"],
  ["clearCache", "revoke"],
] as const)("a pending %s cannot undo %s on late refusal", async (operation, transition) => {
  const browser = new HostBrowser({ target });
  const { preview } = candidatePreview(browser);
  const started = gate();
  const release = gate();
  const writes: string[] = [];
  const state = { ...sub.state, owner: "human" as const };
  const selected = transition === "switch" ? { ...page, pageId: "new" } : page;
  const current = {
    ...state,
    revision: 2,
    owner: transition === "switch" ? ("human" as const) : ("agent" as const),
    fence: { ...fence, page: selected, controlEpoch: 2, documentGeneration: 2 },
  };
  browser.connect(
    {
      close() {},
      async request(method) {
        if (method === "browser.profile.query")
          return {
            op: "status",
            profileGeneration: 4,
            busy: false,
            target: {
              projectId: target.projectId,
              serviceGeneration: target.serviceGeneration,
              workspaceId: "workspace",
              profileId: crypto.randomUUID(),
              providerGeneration: crypto.randomUUID(),
            },
          };
        return { ...sub, state };
      },
      async write(method, params, _, commandId) {
        writes.push(String(params.op ?? method));
        started.resolve();
        await release.promise;
        return {
          commandId,
          admissionState: "rejected",
          submissionUnknown: false,
          error: { code: "CONTROL_BUSY" },
          state: { ...state, revision: 3 },
        };
      },
    },
    undefined,
    true,
  );
  browser.pages = [page];
  await browser.show(fence);
  const pending =
    operation === "clearCache"
      ? profile.data(browser, { operation })
      : operation === "navigate"
        ? preview({ ...target, operation, url: "https://example.org/" })
        : preview({ ...target, operation, userIntent: true });
  await started.promise;
  browser.event({
    event: "browser.updated",
    subscriptionId: sub.subscriptionId,
    cause: "control",
    sequence: 1,
    state: current,
    pages: transition === "switch" ? [page, selected] : [page],
  });
  release.resolve();
  await expect(pending).rejects.toMatchObject({ code: "CONTROL_BUSY" });
  expect(await preview({ ...target, operation: "state" })).toMatchObject({
    browser: { pageId: selected.pageId, control: current.owner },
    controlEpoch: 2,
    documentGeneration: 2,
  });
  expect(writes).toEqual([operation === "captureRegion" ? "browser.capture" : operation]);
});

test("a late rejected capture cannot restore the previous document or control owner", async () => {
  const started = gate();
  const release = gate();
  const { browser, state, update, read } = liveDesktop(async (_, __, ___, commandId) => {
    started.resolve();
    await release.promise;
    return {
      commandId,
      admissionState: "rejected",
      submissionUnknown: false,
      error: { code: "CAPTURE_BLOCKED" },
      state: { ...state, revision: 5 },
    };
  });
  await browser.show(fence);
  const pending = browser.capture({ mode: "viewport", fence, userIntent: true });
  await started.promise;
  update({
    state: {
      ...state,
      revision: 4,
      owner: "agent",
      fence: { ...fence, documentGeneration: 2, controlEpoch: 2 },
    },
  });
  release.resolve();
  await expect(pending).rejects.toMatchObject({ code: "CAPTURE_BLOCKED" });
  expect(await read()).toMatchObject({
    browser: { control: "agent" },
    documentGeneration: 2,
    controlEpoch: 2,
  });
});

test("a stale input rejection after createTab never selects the old page", async () => {
  const browser = new HostBrowser({ target });
  const view = candidatePreview(browser);
  const stale = gate();
  const started = gate();
  const created = { ...page, pageId: "new" };
  const state = { ...sub.state, owner: "human" as const };
  browser.connect(
    {
      close() {},
      request: async () => ({ ...sub, state }),
      write: async (method, params, _, commandId) => {
        if (params.op === "input") {
          started.resolve();
          await stale.promise;
          throw Error("STALE_GENERATION");
        }
        return {
          method,
          op: params.op,
          commandId,
          admissionState: "accepted",
          submissionUnknown: false,
          state: {
            ...state,
            revision: 2,
            fence: { ...fence, page: created, pageGeneration: 2, controlEpoch: 2 },
          },
          pages: [page, created],
        };
      },
    },
    undefined,
    true,
  );
  browser.pages = [page];
  await browser.show(fence);
  const input = view.preview({
    ...target,
    operation: "input",
    pageId: "page",
    pageGeneration: 1,
    documentGeneration: 1,
    event: { kind: "insertText", text: "a" },
  });
  await started.promise;
  const receipt = await view.preview({ ...target, operation: "newPage", userIntent: true });
  expect(receipt.workspace.selectedPageId).toBe("new");
  stale.resolve();
  await expect(input).rejects.toThrow("STALE_GENERATION");
  const result = await view.preview({ ...target, operation: "state" });
  expect(result.browser.pageId).toBe("new");
  expect(result.url).toBe("about:blank");
  const show = () => view.preview({ ...target, operation: "show", pageId: "new" });
  expect((await show()).focusAddress).toBe(true);
  expect((await show()).focusAddress).toBeFalsy();
});

test("a committed document without metadata keeps history and reload available without the old URL", async () => {
  const { browser, state, read, update } = liveDesktop();
  await browser.show(fence);
  update({
    navigation: {
      title: "A",
      url: "https://example.org/a",
      canGoBack: false,
      canGoForward: false,
      inspecting: false,
    },
  });
  update({ state: { ...state, revision: 2, fence: { ...fence, documentGeneration: 2 } } });
  expect((await read()).browser).toMatchObject({
    url: "",
    canGoBack: true,
    canGoForward: true,
    canReload: true,
  });
  update({
    state: { ...state, revision: 2, fence: { ...fence, documentGeneration: 2 } },
    navigation: { title: "", url: "", canGoBack: true, canGoForward: false, inspecting: false },
  });
  expect((await read()).browser).toMatchObject({
    url: "",
    canGoBack: true,
    canGoForward: false,
    canReload: true,
  });
});

test.each(["failed", "closing", "closed", "draining"] as const)(
  "inspector status disappears during %s",
  async (phase) => {
    const { browser, state, read, update } = liveDesktop();
    await browser.show(fence);
    update({
      navigation: {
        title: "A",
        url: "https://example.org/a",
        canGoBack: false,
        canGoForward: false,
        inspecting: true,
      },
    });
    expect((await read()).browser.inspecting).toBe(true);
    update({ state: { ...state, revision: 2, phase } });
    expect((await read()).browser.inspecting).toBeFalsy();
  },
);

test("hidden workspace follows agent tab creation, selection, removal and session close without frames", async () => {
  const browser = new HostBrowser({ target });
  const { preview } = candidatePreview(browser);
  let state = structuredClone(sub.state);
  let pages = [page];
  const streams = new Map<string, boolean>();
  const sequences = new Map<string, number>();
  let id = 0;
  const pending = gate();
  let delay = false;
  let fail = false;
  browser.connect({
    close() {},
    async request(method, params) {
      if (method === "subscription.close") {
        streams.delete(String(params.subscriptionId));
        return { closed: true };
      }
      if (state.cleanupConfirmed) throw Error("FORBIDDEN");
      expect(params.page, "STALE_GENERATION").toEqual(state.fence.page);
      const frames = Boolean(params.frames);
      if (fail && frames) throw Error("unavailable");
      const subscriptionId = String(++id);
      streams.set(subscriptionId, frames);
      const snapshot = {
        ...sub,
        subscriptionId,
        state,
        pages,
        stream: frames ? sub.stream : undefined,
      };
      if (delay && frames) await pending.promise;
      return snapshot;
    },
  });
  browser.pages = pages;
  browser.onState?.(state);
  const read = () => preview({ ...target, operation: "state" });
  const show = () => preview({ ...target, operation: "show" });
  const hide = () => preview({ ...target, operation: "hide" });
  function update(next: typeof page, tabs: typeof pages) {
    pages = tabs;
    state = {
      ...state,
      revision: state.revision + 1,
      fence: { ...state.fence, page: next },
      ...(tabs.length
        ? {}
        : { phase: "closed" as const, owner: "closed" as const, cleanupConfirmed: true }),
    };
    for (const subscriptionId of streams.keys()) {
      const sequence = (sequences.get(subscriptionId) ?? 0) + 1;
      sequences.set(subscriptionId, sequence);
      const event = {
        event: "browser.updated" as const,
        subscriptionId,
        cause: "navigation" as const,
        sequence,
        state,
        pages,
      };
      browser.event(event);
      if (!tabs.length) streams.delete(subscriptionId);
    }
  }
  await preview({ ...target, operation: "subscribe" });
  await show();
  await hide();
  expect([...streams.values()]).toEqual([false]);
  const b = { ...page, pageId: "B" };
  update(b, [page, b]);
  expect((await read()).workspace.pages.map((p: typeof page) => p.pageId)).toEqual(["page", "B"]);
  expect((await show()).browser.pageId).toBe("B");
  await hide();
  delay = true;
  const late = show();
  await hide();
  update(page, [page]);
  delay = false;
  await show();
  pending.resolve();
  await late;
  expect((await read()).browser.pageId).toBe("page");
  expect([...streams.values()].sort()).toEqual([false, true]);
  await hide();
  fail = true;
  await expect(show()).rejects.toThrow("unavailable");
  expect([...streams.values()]).toEqual([false]);
  update(b, [page, b]);
  fail = false;
  expect((await show()).browser.pageId).toBe("B");
  await hide();
  update(b, []);
  expect((await read()).browser).toBeNull();
  expect(browser.pages).toEqual([]);
  await preview({ ...target, operation: "unsubscribe" });
  expect(streams.size).toBe(0);
});
