import { test, expect, open } from "nsh/test";
import { createThreadPersistenceStore, type DraftStorageBackend } from "../app-shell/AppShell";
import { displayBrowserHost, normalizeBrowserAddress } from "../features/browser/address";
import {
  createBrowserTextBridge,
  R6B_INTERACTIVE_PARITY_VERIFIED,
  resolveBrowserLocationDisplay,
  resolveBrowserProviderSummary,
  resolveBrowserRecoveryView,
} from "../features/browser/BrowserPane";
import { BrowserInputAdapter, encodeModifiers, resolveKeyCode } from "../features/browser/inputAdapter";
import {
  HYBRID_MAX_FPS,
  HYBRID_MAX_PACKET_BYTES,
  HYBRID_MAX_PAYLOAD_BYTES,
  JPEG_MAX_FPS,
  JPEG_MAX_PACKET_BYTES,
  JPEG_MAX_PAYLOAD_BYTES,
  Viewport,
  classifyBrowserUnknown,
  point,
  type Request,
} from "../features/browser/viewport";
import { validateHttpUrl } from "../features/surfaces/launch";
import {
  createOrdinaryHostWsAdapter,
  type LocalTicket,
} from "../transports/localHostTransport";
import type {
  BrowserDesktopInput,
  BrowserRuntimeStatus,
} from "../../client-ts/generated/host-protocol";

const target = { projectId: "project", threadId: "thread", serviceGeneration: "service" };
const page = { target, sessionId: "session", providerGeneration: "provider", pageId: "page" };
const fence = { page, pageGeneration: 1, documentGeneration: 1, controlEpoch: 1 };
const agentState = {
  fence,
  revision: 1,
  owner: "agent",
  phase: "ready",
  cleanupConfirmed: false,
} as const;
const humanState = {
  fence: { ...fence, controlEpoch: 2 },
  revision: 2,
  owner: "human",
  phase: "ready",
  cleanupConfirmed: false,
} as const;

function fixture(options: { interactive?: boolean; owner?: "agent" | "human"; threadId?: string } = {}) {
  const target = { ...page.target, threadId: options.threadId ?? page.target.threadId };
  const interactive = options.interactive ?? false;
  const base = options.owner === "human" ? humanState : agentState;
  const initialState = { ...base, fence: { ...base.fence, page: { ...page, target } } };
  const calls: Array<{ method: string; params: Record<string, unknown>; commandId?: string }> = [];
  let id = 0;
  const rpc: Request = async <T,>(
    method: string,
    params: Record<string, unknown>,
    commandId?: string,
  ) => {
    calls.push({ method, params, commandId });
    if (method === "browser.session.subscribe") {
      return {
        subscriptionId: String(++id),
        sequence: 0,
        state: initialState,
        pages: [initialState.fence.page],
        stream: {
          streamId: "stream",
          codec: params.codec ?? "jpeg",
          maxBytes: params.codec === "hybrid" ? HYBRID_MAX_PAYLOAD_BYTES : JPEG_MAX_PAYLOAD_BYTES,
          maxFps: params.maxFps,
        },
      } as T;
    }
    return {
      commandId,
      method,
      op: params.op,
      state: initialState,
      submissionUnknown: false,
      admissionState: "accepted",
    } as T;
  };
  const pending: ((s: string | null) => void)[] = [];
  const seen: number[] = [];
  const client = new Viewport(
    target,
    rpc,
    async (bytes) => {
      seen.push(bytes[0]);
      return new Promise((resolve) => pending.push(resolve));
    },
    undefined,
    false,
    interactive,
  );
  return { client, pending, seen, calls, rpc };
}

async function flush() {
  for (let i = 0; i < 16; i++) await Promise.resolve();
}

for (const [method, params, admissionState] of [
  ...["accepted", "rejected", "notFound", "failed"].map(state =>
    ["browser.page.command", { op: "navigate", url: "https://example.org" }, state] as const),
  ["browser.capture", { mode: "viewport" }, "rejected"],
] as const) {
  test("Browser reconciles the disconnected write before resuming a newer page: " + admissionState + " " + method, async () => {
    const original = fixture();
    const first = new Viewport(target, (name, params, id) => {
      if (name !== method) return original.rpc(name, params, id);
      first.disconnect();
      return Promise.reject(Error("disconnected"));
    });
    await first.open("");
    const resumePage = first.view.state!.fence.page;
    await expect(first.command(method, params)).rejects.toThrow("disconnected");
    const pendingCommand = first.view.pendingCommand!;
    expect(pendingCommand.state).toBe("unknown");
    const host = fixture({ owner: "human" });
    const calls: string[] = [];
    const request: Request = async <T,>(name: string, params: Record<string, unknown>) => {
      calls.push(name);
      if (name !== "command.read") return host.rpc<T>(name, params);
      expect(params.commandId).toBe(pendingCommand.commandId);
      return {
        commandId: params.commandId, method,
        browserResult: { admissionState, submissionUnknown: false, state: agentState },
      } as T;
    };
    const vp = new Viewport(target, request, undefined, { pages: [], pendingCommand },
      false, false, undefined, false, resumePage);
    const canResume = vp.hasSubscriptionTarget;
    if (admissionState === "notFound") vp.onChange = () => {};
    else await vp.show();
    const beforeRead = [canResume, calls.length, vp.view.state];
    expect((await vp.checkPendingCommand())?.admissionState).toBe(admissionState);
    expect(beforeRead).toEqual([false, 0, undefined]);
    expect(vp.view.pendingCommand).toBe(undefined);
    expect(vp.view.error).toBe(admissionState === "accepted" ? undefined : "Browser command rejected");
    expect(calls).toEqual(["command.read", "browser.session.subscribe"]);
    expect(vp.hasActiveSubscription).toBe(true);
    expect(vp.view.state?.revision).toBe(humanState.revision);
  });
}

for (const code of ["FORBIDDEN", "STALE_GENERATION", "NOT_FOUND", "invalid", "HOST_TIMEOUT"]) {
  test("Browser retains the resume page only on transient subscription failure: " + code, async () => {
    const request: Request = async <T,>(method: string) => {
      if (method === "subscription.close") return {} as T;
      if (code === "invalid") return { subscriptionId: "invalid" } as T;
      if (code === "STALE_GENERATION") throw Error(code);
      throw Object.assign(Error(code), { rpcError: true, code });
    };
    const vp = new Viewport(target, request, undefined, undefined, false, false, undefined, false, page);
    const error = await vp.show().catch(String);
    expect(error).toBe("Error: " + (code === "invalid" ? "Invalid browser subscription" : code));
    expect(vp.hasSubscriptionTarget).toBe(code === "HOST_TIMEOUT");
    expect(vp.hasActiveSubscription).toBe(false);
  });
}

test("Browser ignores a late resume rejection after hide", async () => {
  let reject!: (error: Error) => void;
  const request: Request = () => new Promise((_, fail) => { reject = fail; });
  const vp = new Viewport(target, request, undefined, undefined, false, false, undefined, false, page);
  const attempt = vp.show().catch(String);
  await flush();
  await vp.hide();
  reject(Object.assign(Error("FORBIDDEN"), { rpcError: true, code: "FORBIDDEN" }));
  await attempt;
  expect(vp.hasSubscriptionTarget).toBe(true);
  expect(vp.hasActiveSubscription).toBe(false);
});

for (const turn of ["hide", "replace", "disconnect"] as const) {
  test("Browser closes only the late subscription after " + turn, async () => {
    const { rpc, calls } = fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const request: Request = async <T,>(method: string, params: Record<string, unknown>, id?: string) => {
      const result = rpc<T>(method, params, id);
      if (calls.length === 1) await gate;
      return result;
    };
    const vp = new Viewport(target, request, undefined, undefined, false, false, undefined, false, page);
    const pending = vp.show();
    await flush();
    expect(calls.map(c => c.method)).toEqual(["browser.session.subscribe"]);
    if (turn === "hide") await vp.hide();
    if (turn === "replace") await vp.show();
    if (turn === "disconnect") vp.disconnect();
    release();
    await pending;
    expect(vp.hasActiveSubscription).toBe(turn === "replace");
    expect(vp.view.state?.fence.page).toEqual(turn === "replace" ? page : undefined);
    expect(calls.filter(c => c.method === "subscription.close").map(c => c.params.subscriptionId)).toEqual(["1"]);
    expect(calls.filter(c => c.commandId)).toEqual([]);
    if (turn === "replace") {
      await vp.hide();
      expect(calls.map(c => c.params.subscriptionId)).toEqual([undefined, undefined, "1", "2"]);
    }
  });
}

for (const late of ["frame", "stale"] as const) {
  test("Browser keeps the selected tab and input owner after late decode: " + late, async () => {
    const { rpc, calls } = fixture({ owner: "human" });
    const next = { ...page, pageId: "other" };
    const selected = { ...humanState, revision: 4, fence: { ...fence, page: next, pageGeneration: 2, controlEpoch: 3 } };
    const state = { ...agentState, revision: 6, fence: { ...selected.fence, controlEpoch: 4 } };
    const request: Request = async <T,>(method: string, params: Record<string, unknown>, id?: string) => {
      const response = await rpc<T>(method, params, id);
      // 切页本身不转移控制权。新订阅再报告 Agent 接管，迟到的旧帧不得恢复人工输入。
      if (params.op === "selectPage") return {
        ...response, state: selected, pages: [page, next],
      };
      return (params.page as typeof page | undefined)?.pageId === next.pageId
        ? { ...response, state, pages: [page, next] } : response;
    };
    let finish!: (raw: string) => void;
    const vp = new Viewport(target, request, async () => new Promise<string>(resolve => { finish = resolve; }),
      undefined, false, true);
    await vp.open("");
    vp.frame(new Uint8Array([1]));
    await vp.command("browser.page.command", { op: "selectPage", pageId: next.pageId });
    finish(late === "stale" ? late : JSON.stringify({
      v: 1, codec: "jpeg", streamId: "stream", subscriptionId: "1", seq: 1, ptsMs: 1,
      width: 1, height: 1, payloadBytes: 1, viewport: { width: 800, height: 600, scale: 2 }, fence: humanState.fence,
    }));
    await flush();
    expect(vp.view.picture).toBe(undefined);
    expect(vp.view.state?.fence).toEqual(state.fence);
    expect(vp.sendInput({ kind: "insertText", text: "old" })).toBe(false);
    expect(calls.map(c => c.method)).toEqual([
      "browser.session.open", "browser.session.subscribe", "browser.page.command",
      "subscription.close", "browser.session.subscribe",
    ]);
  });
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
      v: 1,
      codec: "jpeg",
      streamId: "stream",
      subscriptionId: "1",
      seq: 49,
      ptsMs: 10,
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
    state: agentState,
    sequence: 2,
    subscriptionId: "1",
    cause: "control",
  });
  await flush();
  expect(calls.map((c) => c.method).join(",")).toBe(
    "browser.session.open,browser.session.subscribe,subscription.close,browser.session.subscribe",
  );
  client.event({
    event: "browser.updated",
    state: agentState,
    sequence: 3,
    subscriptionId: "1",
    cause: "control",
  });
  await client.hide();
  expect(calls.length).toBe(5);
  expect(calls[4].method).toBe("subscription.close");
  expect(client.view.state?.fence.page.pageId).toBe("page");
});

test("R6b hybrid viewport subscribes 60fps/8MiB, decodes PNG & JPEG 4K frames with CSS viewport, and degrades strictly when non-interactive", async () => {
  // 1. Non-interactive strictly degrades to JPEG <=10fps, 524288 bytes, 1920x1080, and NEVER sends op:input.
  const degraded = fixture({ interactive: false, owner: "human" });
  await degraded.client.open("https://example.org");
  const openCall = degraded.calls.find((c) => c.method === "browser.session.open")!;
  expect(openCall.params.viewport).toEqual({ width: 800, height: 600, scale: 1 });
  const subCall = degraded.calls.find((c) => c.method === "browser.session.subscribe")!;
  expect(subCall.params).toEqual({ page, frames: true, maxFps: 5, codec: "jpeg" });

  let rateRejected = false;
  try {
    await degraded.client.show(JPEG_MAX_FPS + 1);
  } catch {
    rateRejected = true;
  }
  expect(rateRejected).toBe(true);

  expect(
    degraded.client.sendInput({
      kind: "insertText",
      text: "blocked",
    }),
  ).toBe(false);
  let cmdInputRejected = false;
  try {
    await degraded.client.command("browser.page.command", {
      op: "input",
      event: { kind: "insertText", text: "blocked" },
    });
  } catch {
    cmdInputRejected = true;
  }
  expect(cmdInputRejected).toBe(true);
  expect(degraded.calls.some((c) => c.params.op === "input")).toBe(false);

  // Oversized degraded packet (>526340) is dropped before decode.
  degraded.client.frame(new Uint8Array(JPEG_MAX_PACKET_BYTES + 1));
  expect(degraded.seen.length).toBe(0);

  // 2. Interactive (browserInteractiveV1) subscribes hybrid 60fps / 8388608 bytes and accepts 4K PNG + JPEG with CSS viewport.
  const interactive = fixture({ interactive: true, owner: "human" });
  await interactive.client.open("https://example.org");
  const hOpen = interactive.calls.find((c) => c.method === "browser.session.open")!;
  expect(hOpen.params.viewport).toEqual({ width: 800, height: 600, scale: 2 });
  const hSub = interactive.calls.find((c) => c.method === "browser.session.subscribe")!;
  expect(hSub.params).toEqual({ page, frames: true, maxFps: HYBRID_MAX_FPS, codec: "hybrid" });

  // Oversized hybrid packet (>8390660) is rejected before decode.
  interactive.client.frame(new Uint8Array(HYBRID_MAX_PACKET_BYTES + 1));
  expect(interactive.seen.length).toBe(0);

  // Valid 4K PNG hybrid frame with CSS viewport { width: 1920, height: 1080, scale: 2 }.
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  interactive.client.frame(pngBytes);
  expect(interactive.seen.length).toBe(1);
  interactive.pending.shift()!(
    JSON.stringify({
      v: 1,
      codec: "png",
      streamId: "stream",
      subscriptionId: "1",
      seq: 1,
      ptsMs: 100,
      width: 3840,
      height: 2160,
      payloadBytes: pngBytes.length,
      viewport: { width: 1920, height: 1080, scale: 2 },
      fence: humanState.fence,
    }),
  );
  await flush();
  expect(interactive.client.view.picture?.width).toBe(3840);
  expect(interactive.client.view.picture?.height).toBe(2160);
  expect(interactive.client.view.picture?.codec).toBe("png");
  expect(interactive.client.view.picture?.viewport).toEqual({ width: 1920, height: 1080, scale: 2 });

  // Hybrid frame missing CSS viewport must be rejected.
  interactive.client.frame(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
  interactive.pending.shift()!(
    JSON.stringify({
      v: 1,
      codec: "jpeg",
      streamId: "stream",
      subscriptionId: "1",
      seq: 2,
      ptsMs: 120,
      width: 1600,
      height: 1200,
      payloadBytes: 4,
      fence: humanState.fence,
    }),
  );
  await flush();
  expect(interactive.client.view.picture?.seq).toBe(1);
});

test("R6b Probe 4: CSS coordinate conversion subtracts letterbox offsets and maps Retina scale=2 pixels to CSS viewport", () => {
  // 16:9 4K frame (3840x2160, CSS 1920x1080 scale=2) inside a 1000x800 box -> drawn width 1000, height 562.5, top letterbox 118.75.
  const box = { width: 1000, height: 800 };
  const frame4k = { width: 3840, height: 2160 };
  const cssVp = { width: 1920, height: 1080 };
  // Inside top letterbox (y=50 < 118.75) -> undefined.
  expect(point(box, frame4k, 500, 50, cssVp)).toBe(undefined);
  // Exact center (500, 400) -> CSS (960, 540), NEVER raw 4K (1920, 1080).
  expect(point(box, frame4k, 500, 400, cssVp)).toEqual({ x: 960, y: 540 });
  // Top-left active pixel (0, 119) -> CSS (0, 0).
  expect(point(box, frame4k, 0, 119, cssVp)).toEqual({ x: 0, y: 0 });
  // Legacy frozen 1600x1200 with default 800x600 viewport.
  expect(point({ width: 320, height: 400 }, { width: 1600, height: 1200 }, 50, 20)).toBe(undefined);
  expect(point({ width: 320, height: 400 }, { width: 1600, height: 1200 }, 160, 200)).toEqual({
    x: 400,
    y: 300,
  });
});

test("R6b Probes 1, 2, 3 & 5: IME single commit, out-of-viewport MouseUp release, blur key release, and stale input queue drop", async () => {
  const emitted: BrowserDesktopInput[] = [];
  let clearCount = 0;
  let focused = 0;
  const adapter = new BrowserInputAdapter({
    isEnabled: () => true,
    getBoxSize: () => ({ width: 800, height: 600 }),
    getPicture: () => ({
      src: "blob:test",
      width: 1600,
      height: 1200,
      viewport: { width: 800, height: 600, scale: 2 },
    }),
    submit: (event, onSettled) => {
      emitted.push(event);
      onSettled?.(true);
    },
    onClearQueue: () => {
      clearCount += 1;
    },
    focusInput: () => {
      focused += 1;
    },
  });

  // Probe 1: Chinese IME single commit (f82061a sends onChange BEFORE empty compositionend).
  adapter.handleCompositionChange({ composing: true, text: "ni" });
  adapter.handleCompositionChange({ composing: true, text: "nihao" });
  // Keydown while composing must not emit raw key events.
  expect(
    adapter.handleKeyDown({
      key: "Enter",
      code: "Enter",
      modifiers: { control: false, alt: false, shift: false, platform: false, altGraph: false },
      repeat: false,
      defaultPrevented: false,
      timestamp: 1,
      cancelled: false,
      isComposing: true,
    }),
  ).toBe(false);
  adapter.handleInputChange({ value: "你好世界" });
  adapter.handleCompositionChange({ composing: false, text: "" });
  expect(emitted).toEqual([{ kind: "insertText", text: "你好世界" }]);
  emitted.length = 0;

  // Alternate platform order: non-empty compositionend without preceding onChange still commits once.
  adapter.handleCompositionChange({ composing: true, text: "zhong" });
  adapter.handleCompositionChange({ composing: false, text: "中" });
  expect(emitted).toEqual([{ kind: "insertText", text: "中" }]);
  emitted.length = 0;

  // Probe 2: Out-of-viewport MouseUp release (drag starts inside, pointer leaves viewport -> synthesized mouseReleased).
  const noMods = { control: false, alt: false, shift: false, platform: false, altGraph: false };
  adapter.handleWheel({ position: { x: 120, y: 140 }, pagePosition: { x: 420, y: 380 },
    deltaMode: "lines", delta: { x: -1, y: 3 }, modifiers: noMods });
  expect(emitted.pop()).toEqual({ kind: "wheel", x: 120, y: 140, deltaX: -16, deltaY: 48, modifiers: 0 });
  adapter.handlePressDown({
    position: { x: 100, y: 120 },
    pagePosition: { x: 100, y: 120 },
    modifiers: noMods,
    clickCount: 1,
  });
  expect(focused).toBe(1);
  expect(adapter.pressedButton).toBe("left");
  adapter.handleMouseLeave({
    position: { x: 820, y: 120 },
    pagePosition: { x: 820, y: 120 },
    modifiers: noMods,
    pressedButton: "left",
    button: null,
    pointerType: "mouse",
    pressure: 0.5,
    tiltX: 0,
    tiltY: 0,
  });
  expect(adapter.pressedButton).toBe(null);
  expect(emitted.at(-1)).toEqual({
    kind: "mouse",
    action: "mouseReleased",
    x: 100,
    y: 120,
    button: "left",
    buttons: 0,
    clickCount: 1,
    modifiers: 0,
  });
  emitted.length = 0;

  // Probe 3: Window blur clears held keys & modifiers and releases held buttons cleanly.
  adapter.handleKeyDown({
    key: "Shift",
    code: "ShiftLeft",
    modifiers: { ...noMods, shift: true },
    repeat: false,
    defaultPrevented: false,
    timestamp: 2,
    cancelled: false,
    isComposing: false,
  });
  adapter.handleKeyDown({
    key: "ArrowRight",
    code: "ArrowRight",
    modifiers: { ...noMods, shift: true },
    repeat: false,
    defaultPrevented: false,
    timestamp: 3,
    cancelled: false,
    isComposing: false,
  });
  expect(adapter.heldKeyCount).toBe(2);
  emitted.length = 0;
  adapter.reset(true);
  expect(clearCount).toBe(1);
  expect(adapter.heldKeyCount).toBe(0);
  expect(emitted).toEqual([
    { kind: "key", action: "keyUp", key: "Shift", code: "ShiftLeft", keyCode: 16, modifiers: 0, repeat: false },
    { kind: "key", action: "keyUp", key: "ArrowRight", code: "ArrowRight", keyCode: 39, modifiers: 0, repeat: false },
  ]);
  expect(encodeModifiers({ alt: true, control: true, platform: true, shift: true })).toBe(15);
  expect(resolveKeyCode("ArrowLeft", "ArrowLeft")).toBe(37);
  expect(resolveKeyCode("a", "KeyA")).toBe(65);

  // Probe 5: Stale input queue drop on takeover/return/fence change.
  const gates: Array<() => void> = [];
  const dispatchedInputs: BrowserDesktopInput[] = [];
  let currentEpoch = 2;
  const slowRpc: Request = async <T,>(
    method: string,
    params: Record<string, unknown>,
    commandId?: string,
  ) => {
    const activeFence = { ...fence, controlEpoch: currentEpoch };
    if (method === "browser.session.subscribe") {
      return {
        subscriptionId: "sub-5",
        sequence: 0,
        state: { fence: activeFence, revision: 2, owner: "human", phase: "ready", cleanupConfirmed: false },
        stream: { streamId: "stream-5", codec: "hybrid", maxBytes: HYBRID_MAX_PAYLOAD_BYTES, maxFps: 60 },
      } as T;
    }
    if (method === "browser.page.command" && params.op === "input") {
      dispatchedInputs.push(params.event as BrowserDesktopInput);
      await new Promise<void>((resolve) => gates.push(resolve));
      return {
        commandId,
        method,
        op: "input",
        state: { fence: activeFence, revision: 2, owner: "human", phase: "ready", cleanupConfirmed: false },
        submissionUnknown: false,
        admissionState: "accepted",
      } as T;
    }
    if (method === "browser.control.release") {
      currentEpoch = 3;
      return {
        commandId,
        state: {
          fence: { ...fence, controlEpoch: 3 },
          revision: 3,
          owner: "agent",
          phase: "ready",
          cleanupConfirmed: false,
        },
        submissionUnknown: false,
        admissionState: "accepted",
      } as T;
    }
    return {
      commandId,
      state: { fence: activeFence, revision: 2, owner: "human", phase: "ready", cleanupConfirmed: false },
      submissionUnknown: false,
      admissionState: "accepted",
    } as T;
  };
  const vp = new Viewport(target, slowRpc, undefined, undefined, false, true);
  await vp.open("https://example.org");
  // First input is in-flight, next two are queued behind it.
  expect(vp.sendInput({ kind: "insertText", text: "first" })).toBe(true);
  expect(vp.sendInput({ kind: "insertText", text: "stale-1" })).toBe(true);
  expect(vp.sendInput({ kind: "insertText", text: "stale-2" })).toBe(true);
  expect(vp.queuedInputCount).toBe(2);
  // Return to agent -> immediately clears queued stale inputs, waits for first in-flight input to settle, and advances controlEpoch.
  const releasePromise = vp.command("browser.control.release", { userIntent: true });
  expect(vp.queuedInputCount).toBe(0);
  expect(vp.droppedInputCount).toBeGreaterThanOrEqual(2);
  // Unblock first in-flight call: stale-1 and stale-2 must NEVER be dispatched!
  gates.shift()?.();
  await releasePromise;
  await flush();
  expect(dispatchedInputs).toEqual([{ kind: "insertText", text: "first" }]);
});

test("R6a 4-environment recoveryAction + older Host missing fallback strictly obeys Host authority", () => {
  const base: BrowserRuntimeStatus = {
    phase: "missing",
    expandedBytes: 0,
    bytes: 0,
    received: 0,
    restartRequired: false,
    canManage: true,
    schedulePreflight: false,
    installedVersions: [],
  };

  // 1. repairBundle: NEVER show Download & install / Import even if canManage=true!
  const repair = resolveBrowserRecoveryView({
    ...base,
    reason: "incompatible",
    recoveryAction: "repairBundle",
  });
  expect(repair.kind).toBe("repairBundle");
  if (repair.kind === "repairBundle") {
    expect(repair.showInstallOrImport).toBe(false);
    expect(repair.title).toContain("Repair");
    expect(repair.message).toContain("signed");
  }

  // 2. provisionStore: Download & install / Import card enabled.
  const provision = resolveBrowserRecoveryView({
    ...base,
    recoveryAction: "provisionStore",
  });
  expect(provision.kind).toBe("provisionStore");
  if (provision.kind === "provisionStore") {
    expect(provision.showInstallOrImport).toBe(true);
  }

  // 3. unavailable: read-only diagnostic notice, zero dead buttons.
  const unavail = resolveBrowserRecoveryView({
    ...base,
    canManage: false,
    recoveryAction: "unavailable",
  });
  expect(unavail.kind).toBe("unavailable");
  if (unavail.kind === "unavailable") {
    expect(unavail.showInstallOrImport).toBe(false);
    expect(unavail.showRestartHost).toBe(false);
  }

  // 4. restartHost: guide R2 idle Host restart reconciliation.
  const restart = resolveBrowserRecoveryView({
    ...base,
    phase: "draining",
    restartRequired: true,
    recoveryAction: "restartHost",
  });
  expect(restart.kind).toBe("restartHost");
  if (restart.kind === "restartHost") {
    expect(restart.showInstallOrImport).toBe(false);
    expect(restart.showRestartHost).toBe(true);
  }

  // 5. Missing recoveryAction (older Host): read-only diagnostic only, never show install button.
  const older = resolveBrowserRecoveryView({ ...base, canManage: true });
  expect(older.kind).toBe("olderHostReadOnly");
  if (older.kind === "olderHostReadOnly") {
    expect(older.showInstallOrImport).toBe(false);
    expect(older.showRestartHost).toBe(false);
  }

  // Ready phase returns ready.
  expect(resolveBrowserRecoveryView({ ...base, phase: "ready" }).kind).toBe("ready");
});

test("R6a 5-dimension BrowserProvider summary handles corrupt config (configuredMode=null) without implying external MCP, and separates manual preview", () => {
  const invalid = resolveBrowserProviderSummary(
    {
      configuredMode: null,
      effectiveMode: "disabled",
      reason: "invalidConfig",
      restartRequiredToApply: false,
    },
    "ready",
  )!;
  expect(invalid.isConfigInvalid).toBe(true);
  expect(invalid.isAgentToolsDisabled).toBe(true);
  expect(invalid.configuredLabel).toBe("Invalid configuration");
  expect(invalid.effectiveLabel).toBe("Disabled");
  expect(invalid.agentToolsNotice).toContain("external MCP is not assumed installed or enabled");
  expect(invalid.manualPreviewNotice).toContain("Manual Host Chromium preview remains available");

  const disabledConfig = resolveBrowserProviderSummary(
    {
      configuredMode: "disabledForExternalMcp",
      effectiveMode: "disabled",
      reason: "disabledByConfig",
      restartRequiredToApply: true,
    },
    "missing",
  )!;
  expect(disabledConfig.isConfigInvalid).toBe(false);
  expect(disabledConfig.agentToolsNotice).toContain("external MCP is not assumed installed or enabled");
  expect(disabledConfig.manualPreviewNotice).toBe(undefined);
  expect(disabledConfig.restartNotice).toContain("Restart Host when idle");
});

test("R6a unknown receipt reconciliation distinguishes Native structuredContent outcome_unknown vs Chromium submissionUnknown and never replays", async () => {
  expect(
    classifyBrowserUnknown({
      success: false,
      contentItems: [],
      structuredContent: { code: "outcome_unknown", dispatch: "unknown" },
    }),
  ).toEqual({ kind: "nativeStructuredOutcomeUnknown", replayAllowed: false });

  expect(
    classifyBrowserUnknown({
      commandId: "cmd-1",
      admissionState: "unknown",
      submissionUnknown: true,
    }),
  ).toEqual({ kind: "chromiumSubmissionUnknown", commandId: "cmd-1", replayAllowed: false });

  // Chromium unknown open tracks original commandId and resolves via command.read without replaying browser.session.open.
  const methods: string[] = [];
  let openCommandId = "";
  let readResolved = false;
  const rpc: Request = async <T,>(
    method: string,
    params: Record<string, unknown>,
    commandId?: string,
  ) => {
    methods.push(method);
    if (method === "browser.session.open") {
      openCommandId = commandId!;
      return { commandId, admissionState: "unknown", submissionUnknown: true } as T;
    }
    if (method === "command.read") {
      expect(params.commandId).toBe(openCommandId);
      readResolved = true;
      return {
        commandId: openCommandId,
        method: "browser.session.open",
        browserResult: {
          commandId: openCommandId,
          admissionState: "accepted",
          submissionUnknown: false,
          state: agentState,
        },
      } as T;
    }
    if (method === "browser.session.subscribe") {
      return {
        subscriptionId: "sub-r6a-rec",
        sequence: 0,
        state: agentState,
        pages: [page],
        stream: { streamId: "stream-r6a-rec", codec: "jpeg", maxBytes: 524288, maxFps: 5 },
      } as T;
    }
    return { commandId, state: agentState, submissionUnknown: false, admissionState: "accepted" } as T;
  };
  const vp = new Viewport(target, rpc);
  let threw = false;
  try {
    await vp.open("https://example.org");
  } catch {
    threw = true;
  }
  expect(threw).toBe(true);
  expect(vp.view.pendingCommand?.commandId).toBe(openCommandId);
  await vp.checkPendingCommand();
  expect(readResolved).toBe(true);
  expect(vp.view.pendingCommand).toBe(undefined);
  expect(vp.view.state?.fence.page.pageId).toBe("page");
  expect(vp.hasActiveSubscription).toBe(true);
  // Strictly ONE browser.session.open — zero replay!
  expect(methods.filter((m) => m === "browser.session.open").length).toBe(1);
  expect(methods.filter((m) => m === "command.read").length).toBe(1);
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
      recoveryAction: id ? undefined : "provisionStore",
      canManage: true,
      digest: "pinned",
      installedVersions: [],
      operationId: "active",
      expandedBytes: 0,
      bytes: 0,
      received: 0,
      restartRequired: false,
      schedulePreflight: false,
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

test("Browser address normalization and location display match Electron browserAddress/displayHost", () => {
  expect(normalizeBrowserAddress("https://example.com/docs?q=1")).toEqual({
    ok: true,
    url: "https://example.com/docs?q=1",
    origin: "https://example.com",
  });
  expect(normalizeBrowserAddress("google.com")).toEqual({
    ok: true,
    url: "https://google.com/",
    origin: "https://google.com",
  });
  expect(normalizeBrowserAddress("localhost:3000/app")).toEqual({
    ok: true,
    url: "http://localhost:3000/app",
    origin: "http://localhost:3000",
  });
  expect(normalizeBrowserAddress("javascript:alert(1)").ok).toBe(false);
  expect(normalizeBrowserAddress("file:///etc/passwd").ok).toBe(false);
  expect(normalizeBrowserAddress("https://user:pass@example.com/").ok).toBe(false);
  expect(validateHttpUrl("google.com").ok).toBe(false);
  expect(displayBrowserHost("https://www.example.com/docs?secret=1")).toBe("example.com");
  expect(
    resolveBrowserLocationDisplay({
      committedUrl: "https://www.example.com/docs",
      addressInput: "https://www.example.com/docs",
      focused: false,
      loading: false,
      awaitingCommit: false,
      pendingUrl: "",
    }),
  ).toEqual({ value: "example.com", showHttpsLock: true });
  expect(
    resolveBrowserLocationDisplay({
      committedUrl: "https://www.example.com/docs",
      addressInput: "http://localhost:3000",
      focused: false,
      loading: false,
      awaitingCommit: false,
      pendingUrl: "",
    }),
  ).toEqual({ value: "http://localhost:3000", showHttpsLock: false });
  expect(R6B_INTERACTIVE_PARITY_VERIFIED).toBe(false);
});

test("[R6-R1 P1-1] Unknown command preserves original commandId across disconnect, command.read failure, reconnect rebuild, blocks conflicting writes, rejects stale reconciliation, and auto-subscribes settled open", async () => {
  // 1. Disconnect after submit preserves original commandId and blocks conflicting writes.
  let openCommandId = "";
  let failReads = 1;
  const methods: string[] = [];
  let subscribed = false;
  const rpc1: Request = async <T,>(
    method: string,
    params: Record<string, unknown>,
    commandId?: string,
  ) => {
    methods.push(method);
    if (method === "browser.session.open") {
      openCommandId = commandId!;
      throw Error("Host disconnected");
    }
    if (method === "command.read") {
      expect(params.commandId).toBe(openCommandId);
      if (failReads > 0) {
        failReads -= 1;
        throw Error("Host disconnected");
      }
      return {
        commandId: openCommandId,
        method: "browser.session.open",
        browserResult: {
          commandId: openCommandId,
          admissionState: "accepted",
          submissionUnknown: false,
          state: agentState,
        },
      } as T;
    }
    if (method === "browser.session.subscribe") {
      subscribed = true;
      return {
        subscriptionId: "sub-after-reconcile",
        sequence: 0,
        state: agentState,
        pages: [page],
        stream: { streamId: "stream-rec", codec: "hybrid", maxBytes: 8388608, maxFps: 60 },
      } as T;
    }
    return {} as T;
  };
  const vp1 = new Viewport(target, rpc1, undefined, undefined, false, true, {
    principal: "local-desktop",
    gatewayGeneration: "gw-1",
  });
  let openFailed = false;
  try {
    await vp1.open("https://example.org");
  } catch {
    openFailed = true;
  }
  expect(openFailed).toBe(true);
  expect(vp1.view.pendingCommand?.commandId).toBe(openCommandId);

  // Conflicting second open is strictly blocked while UNKNOWN is unsettled.
  let conflictBlocked = false;
  try {
    await vp1.open("https://other.example.org");
  } catch (e) {
    conflictBlocked = String(e).includes("unknown");
  }
  expect(conflictBlocked).toBe(true);
  expect(methods.filter((m) => m === "browser.session.open").length).toBe(1);

  // Disconnect preserves pendingCommand for thread-switch / reconnect rebuild.
  vp1.disconnect();
  expect(vp1.view.pendingCommand?.commandId).toBe(openCommandId);

  // Rebuild Viewport with resumed pendingCommand (simulating reconnect / thread return).
  const vp2 = new Viewport(
    target,
    rpc1,
    undefined,
    { pages: vp1.view.pages, pendingCommand: vp1.view.pendingCommand },
    false,
    true,
    { principal: "local-desktop", gatewayGeneration: "gw-1" },
  );
  // First command.read fails -> original commandId MUST remain preserved.
  let firstReadFailed = false;
  try {
    await vp2.checkPendingCommand();
  } catch {
    firstReadFailed = true;
  }
  expect(firstReadFailed).toBe(true);
  expect(vp2.view.pendingCommand?.commandId).toBe(openCommandId);

  // Second command.read settles accepted -> clears pending, binds state, AND auto-subscribes even though visible started false!
  await vp2.checkPendingCommand();
  expect(vp2.view.pendingCommand).toBe(undefined);
  expect(vp2.view.state?.fence.page.pageId).toBe("page");
  expect(subscribed).toBe(true);
  expect(vp2.hasActiveSubscription).toBe(true);
  expect(methods.filter((m) => m === "browser.session.open").length).toBe(1);

  // 2. Stale / cross-session reconciliation MUST NOT clear pending or overwrite newer state.
  let staleCmdId = "";
  const foreignPage = { ...page, sessionId: "foreign-session", pageId: "foreign-page" };
  const foreignState = {
    fence: { page: foreignPage, pageGeneration: 1, documentGeneration: 1, controlEpoch: 2 },
    revision: 9,
    owner: "human" as const,
    phase: "ready" as const,
    cleanupConfirmed: false,
  };
  const vp3 = new Viewport(
    target,
    async <T,>(method: string, _params: Record<string, unknown>, commandId?: string) => {
      if (method === "browser.session.subscribe") {
        return {
          subscriptionId: "sub-3",
          sequence: 0,
          state: agentState,
          pages: [page],
          stream: { streamId: "stream-3", codec: "jpeg", maxBytes: 524288, maxFps: 5 },
        } as T;
      }
      if (method === "browser.control.take") {
        staleCmdId = commandId!;
        throw Error("Host disconnected");
      }
      if (method === "command.read") {
        return {
          commandId: staleCmdId,
          method: "browser.control.take",
          browserResult: {
            commandId: staleCmdId,
            admissionState: "accepted",
            submissionUnknown: false,
            state: foreignState,
          },
        } as T;
      }
      return {} as T;
    },
    undefined,
    { state: agentState, pages: [page] },
  );
  await vp3.show();
  try {
    await vp3.command("browser.control.take", { userIntent: true });
  } catch {
    /* expected disconnect */
  }
  expect(vp3.view.pendingCommand?.commandId).toBe(staleCmdId);
  let staleRejected = false;
  try {
    await vp3.checkPendingCommand();
  } catch {
    staleRejected = true;
  }
  expect(staleRejected).toBe(true);
  expect(vp3.view.pendingCommand?.commandId).toBe(staleCmdId);
  expect(vp3.view.state?.fence.page.sessionId).toBe("session");
});

test("[R6-R1 P1-5] Delayed press ACK + queued release survives double blur with zero held keys/buttons on Host and waits before control.release", async () => {
  const hostHeldKeys = new Set<string>();
  let hostPressedButton: string | null = null;
  let releaseFirstPress!: () => void;
  let firstPressBlocked = true;
  let inputPendingOnHost = false;
  let controlBusyErrors = 0;

  const vp = new Viewport(
    target,
    async <T,>(method: string, params: Record<string, unknown>, commandId?: string) => {
      if (method === "browser.session.subscribe") {
        return {
          subscriptionId: "sub-p15",
          sequence: 0,
          state: humanState,
          pages: [page],
          stream: { streamId: "s-p15", codec: "hybrid", maxBytes: 8388608, maxFps: 60 },
        } as T;
      }
      if (method === "browser.page.command" && params.op === "input") {
        inputPendingOnHost = true;
        const ev = params.event as BrowserDesktopInput;
        if (firstPressBlocked && ev.kind === "key" && ev.action === "rawKeyDown") {
          firstPressBlocked = false;
          await new Promise<void>((r) => {
            releaseFirstPress = r;
          });
        }
        if (ev.kind === "key") {
          if (ev.action === "rawKeyDown") hostHeldKeys.add(ev.code || ev.key);
          if (ev.action === "keyUp") hostHeldKeys.delete(ev.code || ev.key);
        }
        if (ev.kind === "mouse") {
          if (ev.action === "mousePressed") hostPressedButton = ev.button;
          if (ev.action === "mouseReleased") hostPressedButton = null;
        }
        inputPendingOnHost = false;
        return {
          commandId,
          method,
          op: "input",
          admissionState: "accepted",
          submissionUnknown: false,
          state: humanState,
        } as T;
      }
      if (method === "browser.control.release") {
        if (inputPendingOnHost) {
          controlBusyErrors += 1;
          throw Object.assign(Error("CONTROL_BUSY"), { rpcError: true, code: "CONTROL_BUSY" });
        }
        return {
          commandId,
          admissionState: "accepted",
          submissionUnknown: false,
          state: { ...agentState, fence: { ...fence, controlEpoch: 3 }, revision: 3 },
        } as T;
      }
      return {} as T;
    },
    undefined,
    { state: humanState, pages: [page] },
    false,
    true,
  );
  await vp.show();

  const adapter = new BrowserInputAdapter({
    isEnabled: () => true,
    getBoxSize: () => ({ width: 800, height: 600 }),
    getPicture: () => ({
      src: "blob:p15",
      width: 1600,
      height: 1200,
      viewport: { width: 800, height: 600, scale: 2 },
    }),
    submit: (ev, onSettled) => vp.sendInput(ev, onSettled),
    onClearQueue: () => vp.clearInputQueue(),
    onClearNonReleaseQueue: () => vp.clearNonReleaseInputs(),
  });

  // 1. KeyDown is in flight (delayed ACK), then mousePressed + keyUp + mouseReleased are queued, then DOUBLE blur fires!
  const baseKey = {
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    timestamp: 0,
    cancelled: false,
    modifiers: { alt: false, altGraph: false, control: false, platform: false, shift: false },
  };
  adapter.handleKeyDown({ ...baseKey, key: "a", code: "KeyA" });
  adapter.handleKeyUp({ ...baseKey, key: "a", code: "KeyA" });
  adapter.handlePressDown({
    position: { x: 400, y: 300 },
    clickCount: 1,
    modifiers: { alt: false, control: false, platform: false, shift: false },
  } as never);
  // Double blur (window + viewport + hidden input): MUST preserve queued KeyA release AND queue mouseReleased once without wiping it!
  adapter.reset(true);
  adapter.reset(true);
  adapter.reset(true);

  releaseFirstPress();
  await new Promise((r) => setTimeout(r, 30));
  expect(hostHeldKeys.size).toBe(0);
  expect(hostPressedButton).toBe(null);

  // 2. While another input is in flight, browser.control.release waits for in-flight input ACK -> zero CONTROL_BUSY!
  firstPressBlocked = true;
  adapter.handleKeyDown({ ...baseKey, key: "b", code: "KeyB" });
  const releasePromise = vp.command("browser.control.release", { userIntent: true });
  await new Promise((r) => setTimeout(r, 10));
  releaseFirstPress();
  await releasePromise;
  expect(controlBusyErrors).toBe(0);
  expect(vp.view.state?.owner).toBe("agent");
});

test("R7 P1-3 aborts control transfer on timeout, disconnect, and submissionUnknown", async () => {
  for (const mode of ["timeout", "disconnect", "unknown"] as const) {
    const calls: string[] = [];
    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => { unblock = resolve; });
    const vp = new Viewport(
      target,
      async <T,>(method: string, params: Record<string, unknown>, commandId?: string) => {
        calls.push(method);
        if (method === "browser.session.subscribe") {
          return {
            subscriptionId: "r7", sequence: 0, state: humanState, pages: [page],
            stream: { streamId: "r7", codec: "hybrid", maxBytes: HYBRID_MAX_PAYLOAD_BYTES, maxFps: 60 },
          } as T;
        }
        if (method === "browser.page.command") {
          const event = params.event as BrowserDesktopInput;
          if (event.kind === "key" && event.action === "keyUp") {
            await gate;
            if (mode === "disconnect") throw Error("disconnected");
            if (mode === "unknown") return { commandId, admissionState: "unknown", submissionUnknown: true } as T;
          }
        }
        return { commandId, method, op: params.op, state: humanState, admissionState: "accepted", submissionUnknown: false } as T;
      },
      undefined, { state: humanState, pages: [page] }, false, true,
    );
    await vp.show();
    const adapter = new BrowserInputAdapter({
      isEnabled: () => true,
      getBoxSize: () => ({ width: 800, height: 600 }),
      getPicture: () => undefined,
      submit: (event, done) => vp.sendInput(event, done),
      onClearQueue: () => vp.clearInputQueue(),
      onClearNonReleaseQueue: () => vp.clearNonReleaseInputs(),
    });
    for (const key of ["ArrowLeft", "ArrowRight"]) {
      adapter.handleKeyDown({
        key, code: key, repeat: false, isComposing: false, defaultPrevented: false,
        timestamp: 0, cancelled: false,
        modifiers: { alt: false, altGraph: false, control: false, platform: false, shift: false },
      });
      await flush();
    }
    adapter.reset(true);
    const transfer = vp.command("browser.control.release", { userIntent: true }).then(
      () => "sent", (error: Error) => error.message,
    );
    if (mode === "disconnect") vp.disconnect();
    if (mode !== "timeout") unblock();
    else await new Promise((resolve) => setTimeout(resolve, 330));
    expect(await transfer).toBe("Browser input release not confirmed");
    expect(adapter.heldKeyCount).toBe(2);
    expect(vp.queuedInputCount).toBe(mode === "timeout" ? 1 : 2);
    expect(calls.filter((method) => method.startsWith("browser.control."))).toHaveLength(0);
    if (mode === "timeout") {
      expect(vp.view.state?.fence).toEqual(humanState.fence);
      unblock();
      await flush();
      expect(adapter.heldKeyCount).toBe(0);
      expect(vp.queuedInputCount).toBe(0);
    } else {
      expect(vp.view.pendingCommand?.state).toBe("unknown");
      expect((await vp.flushReleasesBeforeControlChange()).drained).toBe(false);
    }
  }
});

test("[R6-R1 P2-1] Frozen capture preserves narrow (400x600) and wide (1280x720) CSS viewports for coordinate picking", async () => {
  const pngHeader = (w: number, h: number) => {
    const buf = new Uint8Array(24);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, 0x89504e47);
    dv.setUint32(4, 0x0d0a1a0a);
    dv.setUint32(16, w);
    dv.setUint32(20, h);
    let bin = "";
    for (const b of buf) bin += String.fromCharCode(b);
    return btoa(bin);
  };
  for (const dim of [
    { cssW: 400, cssH: 600, pxW: 800, pxH: 1200, expectedCenter: { x: 200, y: 300 } },
    { cssW: 1280, cssH: 720, pxW: 2560, pxH: 1440, expectedCenter: { x: 640, y: 360 } },
  ]) {
    const uri = `areal://blob/${"a".repeat(64)}`;
    const vp = new Viewport(
      target,
      async <T,>(method: string, params: Record<string, unknown>, commandId?: string) => {
        if (method === "browser.session.subscribe") {
          return {
            subscriptionId: "sub-freeze",
            sequence: 0,
            state: humanState,
            pages: [page],
            stream: { streamId: "s-freeze", codec: "hybrid", maxBytes: 8388608, maxFps: 60 },
          } as T;
        }
        if (method === "browser.page.command" && params.op === "input") {
          return {
            commandId,
            method,
            op: "input",
            admissionState: "accepted",
            submissionUnknown: false,
            state: humanState,
          } as T;
        }
        if (method === "browser.select") {
          expect(params).toEqual({ fence: humanState.fence, op: "pick", captureId: "cap-1", point: dim.expectedCenter });
          return { commandId, admissionState: "accepted", submissionUnknown: false, state: humanState,
            selectionId: "01234567-89ab-cdef-0123-456789abcdef", rect: { x: 10, y: 20, width: 50, height: 25 } } as T;
        }
        if (method === "browser.capture") {
          return {
            commandId,
            admissionState: "accepted",
            submissionUnknown: false,
            state: humanState,
            captureId: "cap-1",
            mediaRef: uri,
            mime: "image/png",
            width: dim.pxW,
            height: dim.pxH,
          } as T;
        }
        if (method === "attachment.read") {
          return {
            uri,
            projectId: target.projectId,
            threadId: target.threadId,
            serviceGeneration: target.serviceGeneration,
            mimeType: "image/png",
            offset: 0,
            totalBytes: 24,
            nextOffset: null,
            base64: pngHeader(dim.pxW, dim.pxH),
          } as T;
        }
        return {} as T;
      },
      undefined,
      { state: humanState, pages: [page] },
      false,
      true,
    );
    await vp.show();
    vp.sendInput({ kind: "resize", width: dim.cssW, height: dim.cssH });
    await new Promise((r) => setTimeout(r, 20));
    await vp.command("browser.capture", { mode: "viewport" });
    const pic = vp.view.picture!;
    expect(pic.captureId).toBe("cap-1");
    expect(pic.viewport).toEqual({ width: dim.cssW, height: dim.cssH, scale: 2 });
    const center = point(
      { width: dim.cssW, height: dim.cssH },
      pic,
      dim.cssW / 2,
      dim.cssH / 2,
      pic.viewport,
    );
    expect(center).toEqual(dim.expectedCenter);
    await vp.command("browser.select", { op: "pick", captureId: pic.captureId, point: center });
    expect(vp.view.picture?.selectionId).toBe("01234567-89ab-cdef-0123-456789abcdef");
    expect(vp.sendInput({ kind: "insertText", text: "frozen" })).toBe(false);
  }
});

test("[R6-R1 P2-2] resolveBrowserProviderSummary separates disk configuredMode from live effectiveMode before restart without self-contradiction", () => {
  // Mismatch 1: disk config corrupted after startup, live Host is STILL running hostChromium.
  const diskCorruptLiveActive = resolveBrowserProviderSummary(
    {
      configuredMode: null,
      effectiveMode: "hostChromium",
      reason: "autoResolved",
      restartRequiredToApply: true,
    },
    "ready",
  )!;
  expect(diskCorruptLiveActive.configuredLabel).toBe("Invalid configuration");
  expect(diskCorruptLiveActive.effectiveLabel).toBe("Host Chromium");
  expect(diskCorruptLiveActive.isDiskConfigInvalid).toBe(true);
  expect(diskCorruptLiveActive.isAgentToolsDisabled).toBe(false);
  expect(diskCorruptLiveActive.agentToolsNotice).toBe(undefined);
  expect(diskCorruptLiveActive.restartNotice).toContain("invalid");

  // Mismatch 2: disk config fixed to hostChromium, live Host STILL disabled until restart.
  const diskFixedLiveDisabled = resolveBrowserProviderSummary(
    {
      configuredMode: "hostChromium",
      effectiveMode: "disabled",
      reason: "invalidConfig",
      restartRequiredToApply: true,
    },
    "ready",
  )!;
  expect(diskFixedLiveDisabled.configuredLabel).toBe("Host Chromium (pinned)");
  expect(diskFixedLiveDisabled.effectiveLabel).toBe("Disabled");
  expect(diskFixedLiveDisabled.isDiskConfigInvalid).toBe(false);
  expect(diskFixedLiveDisabled.isAgentToolsDisabled).toBe(true);
  expect(diskFixedLiveDisabled.agentToolsNotice).toContain("external MCP is not assumed");
  expect(diskFixedLiveDisabled.manualPreviewNotice).toContain("Manual Host Chromium preview");
  expect(diskFixedLiveDisabled.restartNotice).toContain("Restart Host when idle");

  // R2 P1-2: Fail-closed older Host on phase==="installing" without recoveryAction -> ZERO write buttons.
  const olderInstallingNoOpt = resolveBrowserRecoveryView({
    phase: "installing",
    canManage: true,
    installedVersions: [],
    operationId: "op-1",
    bytes: 100,
    expandedBytes: 200,
    received: 50,
    restartRequired: false,
    schedulePreflight: false,
  });
  expect(olderInstallingNoOpt.kind).toBe("olderHostReadOnly");
  if (olderInstallingNoOpt.kind === "olderHostReadOnly") {
    expect(olderInstallingNoOpt.allowCancel).toBe(false);
    expect(olderInstallingNoOpt.showInstallOrImport).toBe(false);
    expect(olderInstallingNoOpt.showRestartHost).toBe(false);
  }

  const olderInstallingExplicitFalse = resolveBrowserRecoveryView(
    {
      phase: "installing",
      canManage: true,
      installedVersions: [],
      operationId: "op-1",
      bytes: 100,
      expandedBytes: 200,
      received: 50,
      restartRequired: false,
      schedulePreflight: false,
    },
    { hostSupportsRecoveryAction: false },
  );
  expect(olderInstallingExplicitFalse.kind).toBe("olderHostReadOnly");
  if (olderInstallingExplicitFalse.kind === "olderHostReadOnly") {
    expect(olderInstallingExplicitFalse.allowCancel).toBe(false);
  }

  // Current Host active local install (proven via hostSupportsRecoveryAction: true) -> allowCancel === true.
  const installingCard = resolveBrowserRecoveryView(
    {
      phase: "installing",
      canManage: true,
      installedVersions: [],
      operationId: "op-1",
      bytes: 100,
      expandedBytes: 200,
      received: 50,
      restartRequired: false,
      schedulePreflight: false,
    },
    { hostSupportsRecoveryAction: true },
  );
  expect(installingCard.kind).toBe("installing");
  if (installingCard.kind === "installing") {
    expect(installingCard.allowCancel).toBe(true);
  }
});

function browserSocketFixture(acceptOpen = false) {
  const ticket: LocalTicket = {
    origin: "http://127.0.0.1:43199",
    websocketUrl: "ws://127.0.0.1:43199/host/socket",
    hostId: "host-r2-p11",
    generation: "gw-r2-1",
    ticket: "b".repeat(64),
    principal: "local-desktop",
  };
  let connNum = 0;
  let capturedCommandId = "";
  let conn1ReadCount = 0;
  let conn2OpenCount = 0;
  let conn2ReadCommandId = "";
  let conn2Subscribed = false;
  let disconnect!: () => void;

  let deliver!: (event: typeof agentState) => void;
  const openFakeSocket = async () => {
    const myConn = ++connNum;
    const queue: Array<string | null> = [];
    let waiting: ((v: string | null) => void) | undefined;
    let closed = false;
    const enqueue = (raw: string | null) => {
      if (waiting) {
        const res = waiting;
        waiting = undefined;
        res(raw);
      } else {
        queue.push(raw);
      }
    };
    disconnect = () => enqueue(null);
    deliver = (state) => enqueue(JSON.stringify({
      version: 1,
      method: "browser.updated",
      params: {event:"browser.updated", subscriptionId:"sess-1", cause:"opened", sequence:1, state, pages:[state.fence.page]},
    }));
    const sendOk = (id: unknown, result: unknown) =>
      enqueue(JSON.stringify({ version: 1, id, ok: true, result }));

    return {
      async write(data: string | Uint8Array) {
        if (typeof data !== "string") return;
        const frame = JSON.parse(data) as Record<string, unknown>;
        const method = String(frame.method ?? "");
        const params = (frame.params ?? {}) as Record<string, unknown>;
        if (method === "hello") {
          sendOk(frame.id, {
            version: 1,
            transport: "loopback",
            scopes: ["observe", "submit", "manage"],
            hostId: ticket.hostId,
            generation: ticket.generation,
            gatewayGeneration: ticket.generation,
            connectionId: `conn-${myConn}`,
            methods: [
              "session.open",
              "shell.subscribe",
              "command.read",
              "browser.session.open",
              "browser.session.subscribe",
              "browser.runtime.status",
              "subscription.close",
            ],
            negotiatedCapabilities: [
              "gui-read-v1",
              "gui-write-v1",
              "sessionOpenAutoV1",
              "conversationTextAppendV1",
              "browserServiceV1",
              "browserRuntimeV1",
              "browserFramesV1",
              "browserPageV1",
              "browserInteractiveV1",
            ],
            writeMethods: [
              "session.send",
              "session.create",
              "command.read",
              "browser.session.open",
              "browser.runtime.install",
            ],
          });
          return;
        }
        if (method === "shell.subscribe") {
          sendOk(frame.id, {
            connectionId: `conn-${myConn}`,
            gatewayGeneration: ticket.generation,
            subscriptionId: `shell-${myConn}`,
            sequence: 0,
            snapshot: {
              projects: [
                {
                  projectId: target.projectId,
                  name: "P",
                  serviceGeneration: target.serviceGeneration,
                  summaries: { items: [{ id: target.threadId, name: "T", updatedAt: 1 }] },
                },
              ],
              navigation: [],
              browserProviderEffective: {
                configuredMode: "auto",
                effectiveMode: "hostChromium",
                reason: "autoResolved",
                restartRequiredToApply: false,
              },
            },
          });
          return;
        }
        if (method === "session.open") {
          sendOk(frame.id, {
            connectionId: `conn-${myConn}`,
            gatewayGeneration: ticket.generation,
            subscriptionId: `sess-${myConn}`,
            projectId: target.projectId,
            serviceGeneration: target.serviceGeneration,
            threadId: target.threadId,
            sequence: 0,
            access: { kind: "live" },
            snapshot: { thread: { id: target.threadId, turns: [] } },
          });
          return;
        }
        if (method === "browser.session.open") {
          if (myConn === 1) {
            capturedCommandId = String(frame.commandId ?? "");
            if (acceptOpen) {
              sendOk(frame.id, { commandId: capturedCommandId, admissionState: "accepted",
                submissionUnknown: false, state: agentState });
              return;
            }
            sendOk(frame.id, {
              commandId: capturedCommandId,
              admissionState: "pending",
              submissionUnknown: true,
            });
            // 在 100ms 轮询发出首次 command.read 之前立刻断开底层 WS！
            closed = true;
            enqueue(null);
            return;
          }
          conn2OpenCount += 1;
          sendOk(frame.id, { commandId: frame.commandId, admissionState: "rejected", submissionUnknown: false });
          return;
        }
        if (method === "command.read") {
          if (myConn === 1) {
            conn1ReadCount += 1;
            return;
          }
          conn2ReadCommandId = String(params.commandId ?? "");
          sendOk(frame.id, {
            commandId: conn2ReadCommandId,
            method: "browser.session.open",
            browserResult: {
              commandId: conn2ReadCommandId,
              admissionState: "accepted",
              submissionUnknown: false,
              state: agentState,
              pages: [page],
            },
          });
          return;
        }
        if (method === "browser.session.subscribe") {
          conn2Subscribed = myConn === 2;
          expect(params.page).toEqual(page);
          sendOk(frame.id, {
            subscriptionId: "sub-reconnected-p11-" + myConn,
            sequence: 0,
            state: acceptOpen && myConn === 2 ? humanState : agentState,
            pages: [page],
            stream: { streamId: "stream-r2", codec: "hybrid", maxBytes: 8388608, maxFps: 60 },
          });
          return;
        }
        sendOk(frame.id, {});
      },
      async read() {
        if (queue.length > 0) return queue.shift()!;
        if (closed) return null;
        return await new Promise<string | null>((res) => {
          waiting = res;
        });
      },
      async close() {
        closed = true;
        enqueue(null);
      },
    };
  };

  const adapter = createOrdinaryHostWsAdapter(
    () => ({ ...ticket }),
    openFakeSocket,
  );
  return {adapter, ticket, disconnect: () => disconnect(), notify: (state: typeof agentState) => deliver(state), reads: () => ({
    capturedCommandId, conn1ReadCount, conn2OpenCount, conn2ReadCommandId, conn2Subscribed,
  })};
}

for (const rotate of [false, true]) {
  test("Browser resubscribes only in the same Host generation, rotate=" + rotate, async () => {
    const { adapter, ticket, disconnect, reads } = browserSocketFixture(true);
    const connect = async () => {
      await adapter.subscribeShell(() => {});
      await adapter.openThread(target.projectId, target.threadId, target.serviceGeneration);
      return adapter.browser(target.projectId, target.threadId)!;
    };
    try {
      const initial = await connect();
      await initial.open("");
      expect(initial.view.state?.owner).toBe("agent");
      const offline = new Promise<void>((resolve) => adapter.onDisconnect!(() => resolve()));
      disconnect();
      await offline;
      expect(initial.view.state).toBe(undefined);
      if (rotate) ticket.generation = "gw-r2-2";
      const next = await connect();
      expect(next.view.state).toBe(undefined);
      expect(next.view.pages).toEqual([]);
      expect(next.view.picture).toBe(undefined);
      await next.show();
      expect(reads().conn2Subscribed).toBe(!rotate);
      expect(next.hasActiveSubscription).toBe(!rotate);
      expect(next.view.state?.owner).toBe(rotate ? undefined : "human");
      expect(reads().conn2OpenCount).toBe(0);
    } finally {
      adapter.close();
    }
  });
}

test("Unsolicited browser.updated without an active browser.session.subscribe is ignored", async () => {
  const { adapter, notify } = browserSocketFixture();
  await adapter.subscribeShell(() => {});
  await adapter.openThread(target.projectId, target.threadId, target.serviceGeneration);
  notify({ ...agentState, fence: { ...fence, page: { ...page, target: { ...target, threadId: "other" } } } });
  notify(agentState);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(adapter.browser(target.projectId, target.threadId)?.view.state).toBe(undefined);
  adapter.close();
});

test("[R6-R2 P1-1] createOrdinaryHostWsAdapter preserves original commandId when browser.session.open returns admissionState:pending and disconnects BEFORE first command.read", async () => {
  const { adapter, reads } = browserSocketFixture();
  await adapter.subscribeShell(() => {});
  await adapter.openThread(target.projectId, target.threadId, target.serviceGeneration);
  const vp1 = adapter.browser(target.projectId, target.threadId)!;
  expect(Boolean(vp1)).toBe(true);
  expect(vp1.supportsRecoveryAction).toBe(true);

  let openRejected = false;
  try {
    await vp1.open("https://example.org");
  } catch {
    openRejected = true;
  }
  expect(openRejected).toBe(true);
  expect(reads().capturedCommandId.length > 0).toBe(true);
  expect(reads().conn1ReadCount).toBe(0);

  // 重连后重建 Viewport：原 commandId 必须完整保留且为未决 unknown，严禁重放二次 open。
  await adapter.subscribeShell(() => {});
  await adapter.openThread(target.projectId, target.threadId, target.serviceGeneration);
  const vp2 = adapter.browser(target.projectId, target.threadId)!;
  expect(vp2 !== vp1).toBe(true);
  expect(vp2.view.pendingCommand?.commandId).toBe(reads().capturedCommandId);
  expect(vp2.view.pendingCommand?.state).toBe("unknown");

  let replayBlocked = false;
  try {
    await vp2.open("https://duplicate.example.org");
  } catch {
    replayBlocked = true;
  }
  expect(replayBlocked).toBe(true);
  expect(reads().conn2OpenCount).toBe(0);

  // 通过 command.read 按原 commandId 核对落定，清除 pending 并自动订阅。
  await vp2.checkPendingCommand();
  expect(reads().conn2ReadCommandId).toBe(reads().capturedCommandId);
  expect(vp2.view.pendingCommand).toBe(undefined);
  expect(vp2.view.state?.fence.page.pageId).toBe("page");
  expect(reads().conn2Subscribed).toBe(true);
  expect(vp2.hasActiveSubscription).toBe(true);
  adapter.close();
});

test("Per-thread persistence store survives component unmount during delayed load and merges queued draft mutations atomically", async () => {
  const key = JSON.stringify(["areal:nsh", "r6-store-unit", "draft", "p1", "t1"]);
  const disk = new Map<string, string>([
    [
      key,
      JSON.stringify({
        text: "Persisted body",
        revision: 4,
        attachments: [
          { type: "file", name: "doc.pdf", url: "file:///doc.pdf", mimeType: "application/pdf" },
        ],
      }),
    ],
  ]);
  let releaseRead!: () => void;
  const backend: DraftStorageBackend = {
    async getItem(k) {
      if (k === key) {
        await new Promise<void>((r) => {
          releaseRead = r;
        });
      }
      return disk.get(k) ?? null;
    },
    async setItem(k, v) {
      disk.set(k, v);
    },
  };
  const store = createThreadPersistenceStore("r6-store-unit", backend);
  const loadPromise = store.loadDraft("p1", "t1");
  const mutatePromise = store.mutateDraft!("p1", "t1", { kind: "set_text", text: "Updated body" });
  releaseRead();
  await Promise.all([loadPromise, mutatePromise]);
  await store.flush();
  const saved = JSON.parse(disk.get(key)!);
  expect(saved.text).toBe("Updated body");
  expect(saved.revision).toBe(5);
  expect(saved.attachments.length).toBe(1);
});

test("pane recovery: browser retry reopens a conversation whose initial open failed", async () => {
  const app = await open("./BrowserR1FixesProbe.tsx", {
    platform: "macos", width: 1120, height: 760, storage: { failOpen: "1" },
  });
  await app.waitFor("Could not open this conversation.");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.error");
  await app.type("id:browser.url", "google.com");
  await app.submit("id:browser.url");
  await app.waitFor("id:chat.turn/turn-thread-a/item-thread-a");
  await app.waitFor("id:browser.viewport");
});

test("pane recovery: switching conversations drops the URL queued during activation", async () => {
  const app = await open("./BrowserR1FixesProbe.tsx", {
    platform: "macos", width: 1120, height: 760, storage: { failActivations: "0" },
  });
  await app.waitFor("id:chat.turn/turn-thread-a/item-thread-a");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.waitFor("Connecting…");
  await app.type("id:browser.url", "google.com");
  await app.submit("id:browser.url");
  await app.setViewport(1320, 760);
  await app.press("id:sidebar.thread/proj-a/thread-b");
  await app.waitFor("id:chat.turn/turn-thread-b/item-thread-b");
  await app.press("id:probe.activate");
  await app.waitUntil(() => app.texts("id:probe.log").join("").includes("shellB:browser.runtime.status"));
  expect(app.texts("id:probe.log").join("")).not.toContain("browser.session.open");
  expect(app.value("id:browser.url")).toBe("");
});

for (const failures of [1, 2]) {
  test("pane recovery: cold browser activation and queued URL after " + failures + " failures", async () => {
    const app = await open("./BrowserR1FixesProbe.tsx", {
      platform: "macos", width: 1120, height: 760, storage: { failActivations: String(failures) },
    });
    const log = () => app.texts("id:probe.log").join("");
    await app.waitFor("id:chat.turn/turn-thread-a/item-thread-a");
    await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
    await app.waitUntil(() => log().includes("activate1"));
    await app.waitFor("id:browser.reconnect");
    if (failures === 2) expect(app.texts("id:browser.error").join("")).toContain("Could not start the project");
    await app.type("id:browser.url", "google.com");
    if (failures === 1) await app.submit("id:browser.url");
    else {
      await app.press("id:browser.go");
      await app.waitUntil(() => log().includes("activate2"));
      await app.waitFor("id:browser.error");
      await app.press("id:browser.reconnect");
    }
    expect(app.count("id:browser.error")).toBe(0);
    await app.waitFor("Connecting…");
    expect(log()).not.toContain("shell:browser.session.open");
    await app.press("id:probe.activate");
    await app.waitFor("id:browser.viewport");
    expect(log()).toContain("opened=https://google.com/");
    expect(log().split("shell:browser.session.open").length).toBe(2);
  });
}

test("Native Browser keeps command failures across state polls until the next command", async () => {
  const app = await open("./visual/ProdChatApp.tsx", {
    platform: "macos",
    width: 1120,
    height: 740,
    host: { params: { browserFixture: true } },
  });
  await app.waitFor("id:chat.turn/turn-1/a1");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.tabs");
  for (const [op, error] of [
    ["inspect", "Use Safari’s Develop menu to inspect this tab"],
    ["external", "Cannot open URL"],
    ["clearSiteData", "Invalid site"],
    ["reload", "Browser unavailable"],
  ]) {
    if (op === "clearSiteData") {
      await app.press("id:browser.clear");
      await app.press("Clear this site");
    } else await app.press("id:browser." + op);
    await app.waitFor(op + " polled");
    expect(app.texts().includes(error)).toBe(true);
  }
  await app.type("id:browser.url", ":5173");
  await app.submit("id:browser.url");
  await app.waitFor("AReaL Local Fixture");
  expect(app.count("id:browser.error")).toBe(0);
});

test("Native Browser validates URLs without Chromium recovery, takeover, or untrusted citations", async () => {
  const app = await open("./visual/ProdChatApp.tsx", {
    platform: "macos",
    width: 1120,
    height: 740,
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.pane");
  await app.waitFor("id:browser.tabs");

  const texts = app.texts();
  expect(texts.some((t) => t.includes("Built-in Browser"))).toBe(false);
  expect(texts.some((t) => t.includes("Untrusted citation"))).toBe(false);
  expect(app.count("id:browser.cite")).toBe(0);
  expect(app.count("id:browser.runtime.install")).toBe(0);

  // 1. 非法协议 -> 行内报错并保留空态。
  await app.type("id:browser.url", "javascript:alert(1)");
  await app.press("id:browser.go");
  await app.waitFor("id:browser.error");
  expect(app.count("id:browser.tabs")).toBe(1);

  // 2. 失败后重试裸域名 google.com（点击 Go）-> 归一化为 https://google.com/ 且保留原生标签并清除报错。
  await app.clear("id:browser.url");
  await app.type("id:browser.url", "google.com");
  await app.press("id:browser.go");
  await app.waitFor("id:browser.viewport");
  expect(app.value("id:browser.url")).toBe("https://google.com/");
  expect(app.count("id:browser.error")).toBe(0);
  expect(app.count("id:browser.control.toggle")).toBe(0);
  await app.clear("id:browser.url");
  await app.type("id:browser.url", ":5173");
  await app.submit("id:browser.url");
  expect(app.value("id:browser.url")).toBe("http://localhost:5173/");
});

test("[R6a] BrowserPane Enter enforces exact Open page / Go admission checks and emits zero RPCs when runtime missing or selection frozen", async () => {
  const app = await open("./RouteAEnterProbe.tsx", {
    platform: "macos",
    width: 640,
    height: 640,
  });
  await app.waitFor("id:browser.url");
  await app.waitUntil(() => app.texts().some((t) => t.includes("browser.runtime.status")));

  // 1. 运行时缺失（provisionStore 恢复卡可见）时按回车 -> 严禁发出 browser.session.open RPC。
  await app.waitFor("id:browser.recovery.provisionStore");
  await app.type("id:browser.url", "example.com");
  await app.submit("id:browser.url");
  await new Promise((r) => setTimeout(r, 40));
  const afterMissing = app.texts().find((t) => t.includes("browser.runtime.status")) ?? "";
  expect(afterMissing.includes("browser.session.open")).toBe(false);
  expect(afterMissing.includes("browser.page.command")).toBe(false);

  // 2. 冻结选区（captureId 非空）时按回车 -> 严禁发出 browser.page.command navigate RPC。
  await app.press("id:probe.set.human.frozen");
  await app.waitFor("End selection");
  await app.clear("id:browser.url");
  await app.type("id:browser.url", "localhost:3000");
  await app.submit("id:browser.url");
  await new Promise((r) => setTimeout(r, 40));
  const afterFrozen = app.texts().find((t) => t.includes("browser.runtime.status")) ?? "";
  expect(afterFrozen.includes("browser.page.command")).toBe(false);

  // 3. 解除冻结且 human 接管时按回车 -> 归一化并发出 navigate RPC。
  await app.press("id:probe.set.human.live");
  await app.waitFor("id:browser.freeze");
  await app.submit("id:browser.url");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("browser.page.command:navigate")),
  );
});

test("interactive picker attaches only the selected element to the active draft without sending", async () => {
  const app = await open("./BrowserR1FixesProbe.tsx", { platform: "macos", width: 1200, height: 860 });
  await app.waitFor("id:chat.turn/turn-thread-a/item-thread-a");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.press("id:probe.agent.triggerA");
  await app.waitFor("id:browser.viewport");
  await app.press("id:browser.control.toggle");
  await app.waitFor("id:browser.freeze");
  await app.press("id:browser.picker");
  await app.waitFor("id:browser.frame");
  await app.press("id:browser.viewport");
  await app.waitFor("id:browser.cite");
  expect(app.count("id:composer.attachment.0")).toBe(0);
  await app.press("id:browser.cite");
  await app.waitFor("id:composer.attachment.0");
  const label = app.texts("id:composer.attachment.0").join(" ");
  expect(label).toContain("⌖ Untrusted element");
  expect(label).toContain("0,0 1×1");
  expect(app.count("id:browser.cite")).toBe(0);
  expect(app.texts().some(t => t.includes("capture-element"))).toBe(true);
  expect(app.texts().some(t => t.includes("sent-turn"))).toBe(false);
  await app.type("id:composer.input", "Inspect this");
  await app.press("id:composer.send");
  await app.waitUntil(() => app.texts().some(t => t.includes("sent-turn")));
  const sent = app.texts("id:probe.log").join("");
  expect(sent).toContain("Inspect this");
  expect(sent).toContain("Untrusted");
  expect(sent).toContain("0,0 1×1");
  expect(sent).toContain("areal://blob/" + "b".repeat(64));
});

test("[R6-R1 P1-2/P1-3/P1-4] Real component integration: Agent auto-open from closed pane, worker crash recovery, older-Host zero write buttons, and cross-thread isolation", async () => {
  const app = await open("./BrowserR1FixesProbe.tsx", {
    platform: "macos",
    width: 1120,
    height: 760,
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-thread-a/item-thread-a") === 1);
  // Pane starts CLOSED.
  expect(app.count("id:browser.pane")).toBe(0);

  // Standard HostBrowser flow: open browser pane via shell toggle + browser.session.open -> browser.session.subscribe!
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.pane");
  await app.press("id:probe.agent.triggerA");
  await app.waitFor("id:browser.viewport");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("shell:browser.session.subscribe")),
  );
  // Take over & return to agent work on opened page.
  await app.press("id:browser.control.toggle");
  await app.waitUntil(() => app.texts().some((t) => t.includes("shell:browser.control.take")));
  await app.press("id:browser.control.toggle");
  await app.waitUntil(() => app.texts().some((t) => t.includes("shell:browser.control.release")));

  // Close browser pane, switch to Thread B, fire unsolicited browser.updated for Thread A -> MUST NOT reopen pane!
  await app.press("id:browser.hide");
  await app.waitUntil(() => app.count("id:browser.pane") === 0);
  await app.press("id:sidebar.thread/proj-a/thread-b");
  await app.waitUntil(() => app.count("id:chat.turn/turn-thread-b/item-thread-b") === 1);
  await app.press("id:probe.agent.lateA");
  await new Promise((r) => setTimeout(r, 40));
  expect(app.count("id:browser.pane")).toBe(0);

  // P1-3: Mid-session Chromium worker crash clears stale controls and shows restartHost card; older Host shows ZERO write buttons.
  await app.press("id:probe.mode.crash");
  await app.waitFor("id:browser.controls");
  await app.press("id:probe.crash.worker");
  await app.waitFor("id:browser.recovery.restartHost");
  expect(app.count("id:browser.controls")).toBe(0);
  expect(app.count("id:browser.viewport")).toBe(0);

  await app.press("id:probe.crash.older");
  await app.waitFor("id:browser.recovery.olderHostReadOnly");
  expect(app.count("id:browser.runtime.install")).toBe(0);
  expect(app.count("id:browser.runtime.import")).toBe(0);
  expect(app.count("id:browser.runtime.cancel")).toBe(0);
  expect(app.count("id:browser.runtime.prune")).toBe(0);

  // R2 P1-2: Older Host returning phase==="installing" with canManage:true + operationId WITHOUT recoveryAction -> ZERO cancel/write buttons!
  await app.press("id:probe.crash.olderInstalling");
  await app.waitFor("id:browser.recovery.olderHostReadOnly");
  expect(app.count("id:browser.runtime.install")).toBe(0);
  expect(app.count("id:browser.runtime.import")).toBe(0);
  expect(app.count("id:browser.runtime.cancel")).toBe(0);
  expect(app.count("id:browser.runtime.prune")).toBe(0);

  // R2 P1-3: Real BrowserPane Return-to-agent button drains queued keyUp to Host BEFORE browser.control.release!
  await app.press("id:probe.mode.ctrl");
  await app.waitFor("id:browser.controls");
  await app.waitFor("id:browser.control.toggle");
  await app.press("id:probe.ctrl.stage");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("ctrlOrder:keyDown:KeyA>inFlight:start")),
  );
  // Click REAL BrowserPane "Return to agent" button while keyUp:KeyA is queued behind in-flight insertText!
  await app.press("id:browser.control.toggle");
  await new Promise((r) => setTimeout(r, 20));
  await app.press("id:probe.ctrl.unblock");
  await app.waitUntil(() =>
    app.texts().some((t) =>
      t.includes("ctrlOrder:keyDown:KeyA>inFlight:start>inFlight:done>keyUp:KeyA>control.release"),
    ),
  );
  expect(app.texts().some((t) => t.includes("held:0|busy:0"))).toBe(true);

  // P1-4: Thread A URL with query string + slow in-flight failing status NEVER leaks into blank Thread B!
  await app.press("id:probe.mode.cross");
  await app.waitFor("id:browser.controls");
  await app.press("id:probe.cross.navA");
  await app.press("id:probe.cross.slowAStart");
  await app.press("id:probe.cross.switchB");
  await app.waitUntil(() => app.texts().some((t) => t.includes("statusB:1")));
  await app.waitFor("id:browser.empty");
  expect(app.texts().some((t) => t.includes("secret?token=abc"))).toBe(false);
  expect(app.texts().some((t) => t.includes("Checking browser runtime"))).toBe(false);
  await app.press("id:probe.cross.failA");
  await new Promise((r) => setTimeout(r, 30));
  expect(app.count("id:browser.error")).toBe(0);
});

test("viewport click keeps the text bridge focused across mouse receipts for ASCII and Unicode", async () => {
  const app = await open("./BrowserR1FixesProbe.tsx", { platform: "macos", width: 1200, height: 860 });
  await app.press("id:probe.mode.ctrl");
  await app.waitFor("id:browser.frame");
  await app.press("id:browser.viewport");
  await app.keyboard.press("a");
  await app.type("id:browser.input.bridge", "你好");
  await app.type("id:browser.input.bridge", "好");
  const log = app.texts("id:probe.log").join("");
  console.log("Browser committed input", log);
  expect(log.split(",").filter(t => t.startsWith("typed:"))).toEqual(["typed:a", "typed:你", "typed:好", "typed:好"]);
});

test("definite busy open offers a single explicit retry without a second automatic write", async () => {
  const app = await open("./BrowserR1FixesProbe.tsx", { platform: "macos", width: 1200, height: 860 });
  await app.waitFor("id:chat.turn/turn-thread-a/item-thread-a");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.empty");
  await app.type("id:browser.url", "https://busy.example/");
  await app.press("id:browser.go");
  await app.waitFor("id:browser.error");
  const opens = () => app.texts("id:probe.log").join("").split("shell:browser.session.open").length - 1;
  expect(opens()).toBe(1);
  await app.press("id:browser.retryOpen");
  await app.waitFor("id:browser.viewport");
  expect(opens()).toBe(2);
  expect(app.count("id:browser.retryOpen")).toBe(0);
});

test("restart on the same Host reauthorizes the remembered page without replaying open", async () => {
  const launch = (storage = {}) => open("./BrowserR1FixesProbe.tsx", {
    platform: "macos", width: 1200, height: 860, storage,
  });
  const first = await launch();
  await first.waitFor("id:chat.turn/turn-thread-a/item-thread-a");
  await first.press("id:workbench.toggle");
  await first.press("id:workbench.tab.browser");
  await first.press("id:probe.agent.triggerA");
  await first.waitFor("id:browser.viewport");
  const saved = first.storage();
  expect(JSON.stringify(saved).includes("example.org")).toBe(false);
  const rotated = await launch(Object.fromEntries(Object.entries(saved).map(([k, value]) =>
    [k, value.replaceAll("gw-1", "gw-2")])));
  await rotated.waitFor("id:chat.turn/turn-thread-a/item-thread-a");
  await rotated.press("id:workbench.toggle");
  await rotated.press("id:workbench.tab.browser");
  await rotated.waitFor("id:browser.empty");
  expect(rotated.texts("id:probe.log").join("").includes("shell:browser.session.subscribe")).toBe(false);
  const restarted = await launch(saved);
  await restarted.waitFor("id:chat.turn/turn-thread-a/item-thread-a");
  await restarted.press("id:workbench.toggle");
  await restarted.press("id:workbench.tab.browser");
  await restarted.waitFor("id:browser.viewport");
  const log = restarted.texts("id:probe.log").join("");
  expect(log).toContain("shell:browser.session.subscribe");
  expect(log.includes("shell:browser.session.open")).toBe(false);
});

test("native input emits only the suffix when AppKit drops a stale clear, then commits IME once", async () => {
  const sent: BrowserDesktopInput[] = [];
  const bridge = createBrowserTextBridge(new BrowserInputAdapter({
    isEnabled: () => true,
    getBoxSize: () => ({ width: 800, height: 600 }),
    getPicture: () => undefined,
    submit: (event) => { sent.push(event); return true; },
    onClearQueue: () => {},
    onClearNonReleaseQueue: () => {},
    focusInput: () => {},
  }));
  bridge.onChange({ value: "a" });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(bridge.value()).toBe("");
  // 原生已输入第二个字符，拒收前一次清空。下一次通知仍带有已派发的前缀。
  bridge.onChange({ value: "ab" });
  bridge.onCompositionChange({ composing: true, text: "nihao" });
  bridge.onChange({ value: "ab你好" });
  bridge.onCompositionChange({ composing: false, text: "" });
  bridge.reset();
  expect(sent).toEqual(["a", "b", "你好"].map(text => ({ kind: "insertText", text })));
});

function pageStorageFixture() {
  const entries = new Map<string, string>();
  const storage = {
    getItem: async (key: string) => entries.get(key) ?? null,
    setItem: async (key: string, value: string) => { entries.set(key, value); },
    removeItem: async (key: string) => { entries.delete(key); },
    keys: async () => [...entries.keys()],
  };
  return { entries, storage };
}

test("two threads resume independently and confirmed cleanup only removes its own page", async () => {
  const { entries, storage } = pageStorageFixture();
  const launch = async (threadId: string, principal = "desktop", gatewayGeneration = "gw-1") => {
    const { rpc } = fixture({ interactive: true, threadId });
    const vp = new Viewport({ ...target, threadId }, rpc, undefined, undefined, true, true,
      { principal, gatewayGeneration });
    await vp.showExisting(storage);
    return vp;
  };
  for (const id of ["A", "B"]) {
    const vp = await launch(id);
    await vp.open("");
    await vp.hide();
  }
  const a = await launch("A");
  const b = await launch("B");
  expect([a.hasActiveSubscription, b.hasActiveSubscription]).toEqual([true, true]);
  a.event({ event: "browser.updated", subscriptionId: "1", sequence: 1, cause: "closed",
    state: { ...a.view.state!, revision: 2, owner: "closed", phase: "closed", cleanupConfirmed: true } });
  expect((await launch("A")).hasActiveSubscription).toBe(false);
  expect((await launch("B")).hasActiveSubscription).toBe(true);
  expect((await launch("B", "other")).hasActiveSubscription).toBe(false);
  expect(entries.size).toBe(1);
  expect((await launch("B", "desktop", "gw-2")).hasActiveSubscription).toBe(false);
  expect(entries.size).toBe(0);
});

for (const code of ["FORBIDDEN", "STALE_GENERATION", "NOT_FOUND", "HOST_TIMEOUT"]) {
  test("restart handles stored page subscription rejection " + code, async () => {
    const launch = async (storage: Record<string, string> = {}) => {
      const app = await open("./BrowserR1FixesProbe.tsx", { platform: "macos", width: 1200, height: 860, storage });
      await app.waitFor("id:chat.turn/turn-thread-a/item-thread-a");
      await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
      return app;
    };
    const first = await launch();
    await first.press("id:probe.agent.triggerA");
    await first.waitFor("id:browser.viewport");
    const saved = first.storage();
    const key = Object.keys(saved).find(k => saved[k].includes("sess-a"))!;
    expect(key).toBeTruthy();
    const app = await launch({ ...saved, "probe.rejectSubscribe": code });
    await app.waitUntil(() => app.accessibility("id:browser.empty")?.value === "ready");
    expect(app.texts("id:probe.log").join("")).toContain("shell:browser.session.subscribe");
    const transient = code === "HOST_TIMEOUT";
    expect([app.count("id:browser.error"), app.storage()[key] !== undefined]).toEqual(
      transient ? [1, true] : [0, false]);
  });
}

for (const [op, code] of [
  ["navigate", "FORBIDDEN"], ["selectPage", "STALE_GENERATION"], ["closeTab", "STALE_GENERATION"],
]) {
  test("rejected " + op + " keeps the live page, subscription and stored handle", async () => {
    const { entries, storage } = pageStorageFixture();
    const { rpc, calls } = fixture({ interactive: true, owner: "human" });
    const vp = new Viewport(target, async <T,>(method: string, params: Record<string, unknown>, commandId?: string) => {
      if (method === "browser.page.command" && params.op === op)
        return { commandId, admissionState: "rejected", submissionUnknown: false, error: { code } } as T;
      return rpc<T>(method, params, commandId);
    }, undefined, undefined, true, true, { principal: "desktop", gatewayGeneration: "gw" });
    await vp.showExisting(storage);
    await vp.open("");
    const saved = [...entries];
    expect(saved.length).toBe(1);
    const params = op === "navigate" ? { op, url: "http://127.0.0.1:1234/" } : { op, pageId: "missing" };
    await expect(vp.command("browser.page.command", params)).rejects.toThrow(code);
    expect(vp.view.pendingCommand).toBe(undefined);
    expect(vp.view.state).toEqual(humanState);
    expect(vp.hasActiveSubscription).toBe(true);
    expect(calls.some(call => call.method === "subscription.close")).toBe(false);
    expect([...entries]).toEqual(saved);
  });
}

for (const [operation, code] of [
  ["browser.close", "FORBIDDEN"], ["browser.session.subscribe", "FORBIDDEN"],
  ["browser.control.take", "FORBIDDEN"], ["browser.close", "SESSION_NOT_FOUND"],
  ["browser.session.subscribe", "STALE_GENERATION"], ["browser.close", "Browser unavailable"],
  ["browser.control.take", "CONTROL_BUSY"],
]) {
  test("same-window browser recovery after " + operation + " " + code, async () => {
    const { entries, storage } = pageStorageFixture();
    const { rpc } = fixture({ interactive: true });
    let fail = false;
    const vp = new Viewport(target, async <T,>(method: string, params: Record<string, unknown>, id?: string) => {
      if (fail && method === operation) throw Object.assign(Error(code), { code, rpcError: true, submissionUnknown: false });
      return rpc<T>(method, params, id);
    }, undefined, undefined, true, true, { principal: "desktop", gatewayGeneration: "gw" });
    await vp.showExisting(storage);
    await vp.open("");
    expect(entries.size).toBe(1);
    fail = true;
    const result = operation === "browser.session.subscribe" ? vp.show() : vp.command(operation);
    expect(await result.catch(String)).toBe("Error: " + code);
    if (code === "CONTROL_BUSY") {
      expect([vp.view.state?.owner, entries.size, vp.hasActiveSubscription]).toEqual(["agent", 1, true]);
      return;
    }
    expect([vp.view.state, vp.view.pages, entries.size, vp.hasActiveSubscription]).toEqual([undefined, [], 0, false]);
    fail = false;
    await vp.open("https://example.org/");
    expect(vp.hasActiveSubscription).toBe(true);
  });
}

async function openAgentPage(storage: Record<string, string>, manualClock = false) {
  const app = await open("./BrowserR1FixesProbe.tsx", { platform: "macos", width: 1200, height: 860, storage, clock: manualClock ? {} : undefined });
  await app.waitFor("id:chat.turn/turn-thread-a/item-thread-a");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.press("id:probe.agent.triggerA");
  await app.waitFor("id:browser.viewport");
  await app.press("id:browser.control.toggle");
  return app;
}

test("crashed Take over and failed event unlock Go without replay or a receipt loop", async () => {
  const app = await openAgentPage({ crash: "1" });
  await app.waitFor("id:browser.empty");
  expect(app.count("id:browser.unknown.check")).toBe(0);
  await app.type("id:browser.url", "https://example.org");
  await app.press("id:browser.go");
  await app.waitFor("id:browser.viewport");
  const log = app.texts("id:probe.log").join("");
  expect(log.split("shell:browser.control.take").length).toBe(2);
  expect(log.split("shell:browser.session.open").length).toBe(3);
  expect(log.indexOf("shell:browser.close")).toBeGreaterThan(0);
});

for (const entry of ["picker", "freeze"]) {
  test(entry + " resamples after a DOM tick during a delayed capture and attaches without sending", async () => {
    const app = await openAgentPage({ dynamic: "1" });
    await app.waitFor("id:browser.freeze");
    await app.press("id:browser." + entry);
    await app.waitFor("id:browser.frame");
    await app.waitUntil(() => app.texts("id:probe.dynamic").join("").includes("DOM revision"));
    await app.press("id:browser.viewport");
    await app.waitUntil(() => app.count("id:browser.cite") === 1 || app.count("id:browser.error") === 1);
    const log = app.texts("id:probe.log").join("");
    expect(log).toContain("stale DOM");
    expect(log).toContain("capture-viewport,shell:browser.select,shell:attachment.read");
    expect(log.includes("stale preview")).toBe(false);
    expect(app.count("id:browser.cite")).toBe(1);
    await app.press("id:browser.cite");
    await app.waitFor("id:composer.attachment.0");
    expect(app.texts("id:probe.log").join("").includes("sent-turn")).toBe(false);
  });
}

for (const exit of ["endSelection", "escape", "picker"]) {
  test("blocked pick keeps the latest Host capture for " + exit, async () => {
    const app = await openAgentPage({ blocked: "1" });
    await app.waitFor("id:browser.freeze");
    await app.press("id:browser.picker");
    await app.waitFor("id:browser.frame");
    await app.press("id:browser.viewport");
    await app.waitFor("id:browser.error");
    expect(app.count("id:browser.cite")).toBe(0);
    const log = () => app.texts("id:probe.log").join("");
    const captures = log().split("capture-viewport").length - 1;
    expect(captures).toBeGreaterThanOrEqual(2);
    expect(captures).toBeLessThanOrEqual(4);
    expect(log()).toContain("capture-viewport,shell:browser.select,stale DOM,shell:attachment.read");
    expect(log()).toContain("displayed-C2");
    if (exit === "escape") await app.keyboard.press("escape");
    else await app.press("id:browser." + exit);
    await app.waitUntil(() => log().includes("endRegion") || log().includes("ended-C"));
    expect(log()).toContain("ended-C2");
    expect(log().includes("stale preview")).toBe(false);
    await app.waitFor("id:browser.freeze");
    expect(app.count("id:browser.unknown.check")).toBe(0);
  });
}

test("failed stream detaches immediately and next Go settles only the failed lease", async () => {
  const { rpc } = fixture();
  const writes: string[] = [];
  const vp = new Viewport(target, async <T,>(method: string, params: Record<string, unknown>, commandId?: string) => {
    if (commandId) writes.push(method);
    if (method === "browser.close") {
      expect(params.fence).toEqual(fence);
      return { commandId, admissionState: "accepted", submissionUnknown: false,
        state: { ...agentState, revision: 3, phase: "closed", cleanupConfirmed: true } } as T;
    }
    return rpc<T>(method, params, commandId);
  });
  await vp.open("");
  vp.event({ event: "browser.updated", subscriptionId: "1", sequence: 1, cause: "crash",
    state: { ...agentState, revision: 2, phase: "failed", owner: "closed" }, pages: [page] });
  expect(vp.view.state).toBe(undefined);
  expect(writes).toEqual(["browser.session.open"]);
  await vp.open("https://example.org");
  expect(writes).toEqual(["browser.session.open", "browser.close", "browser.session.open"]);
  vp.event({ event: "browser.invalidated", subscriptionId: "1", sequence: 2, reason: "crash" });
  expect(vp.hasActiveSubscription).toBe(true);
});

const failedTakeover = { ...humanState, revision: 3, phase: "failed", owner: "closed" } as const;

const released = { ...agentState, revision: 3, fence: { ...fence, controlEpoch: 3 } } as const;
for (const [reason, invalid] of [
  ["older controlEpoch", { ...released, fence }],
  ["wrong owner", { ...released, owner: "human" }],
  ["older revision", { ...released, revision: 1 }],
  ["foreign provider", { ...released, fence: { ...released.fence, page: { ...page, providerGeneration: "other" } } }],
  ["uncleaned close", { ...released, owner: "closed", phase: "closing" }],
] as const) {
  test("Browser keeps the original receipt through direct and recovered " + reason, async () => {
    const { rpc } = fixture({ owner: "human" });
    const method = reason === "uncleaned close" ? "browser.close" : "browser.control.release";
    const valid = method === "browser.close"
      ? { ...released, owner: "closed", phase: "closed", cleanupConfirmed: true } : released;
    const writes: string[] = [];
    const reads: unknown[] = [];
    const vp = new Viewport(target, async <T,>(name: string, params: Record<string, unknown>, id?: string) => {
      const ack = { commandId: id, admissionState: "accepted", submissionUnknown: false, state: invalid };
      if (name === method) {
        writes.push(id!);
        return ack as T;
      }
      if (name === "command.read") {
        reads.push(params.commandId);
        return { commandId: writes[0], method, browserResult: {
          ...ack, commandId: writes[0], state: reads.length === 1 ? invalid : valid,
        } } as T;
      }
      return rpc<T>(name, params, id);
    });
    await vp.open("");
    await expect(vp.command(method)).rejects.toThrow("Browser changed");
    expect(vp.view.pendingCommand?.commandId).toBe(writes[0]);
    expect(vp.view.pendingCommand?.state).toBe("unknown");
    await expect(vp.checkPendingCommand()).rejects.toThrow("Browser outcome unknown");
    expect(vp.view.state).toEqual(humanState);
    if (method === "browser.close") {
      vp.event({ event: "browser.invalidated", subscriptionId: "1", sequence: 1, reason: "crash" });
      expect(vp.view.pendingCommand?.commandId).toBe(writes[0]);
    }
    await expect(vp.command(method)).rejects.toThrow("Previous browser command");
    await vp.checkPendingCommand();
    expect(vp.view.pendingCommand).toBe(undefined);
    expect(vp.view.state).toEqual(valid.cleanupConfirmed ? undefined : valid);
    expect(writes.length).toBe(1);
    expect(reads).toEqual([writes[0], writes[0]]);
  });
}

for (const path of ["direct", "recovery"]) {
  test("Browser settles a " + path + " CAPTURE_BLOCKED rejection after a newer update", async () => {
    const { rpc } = fixture({ owner: "human" });
    const newer = { ...humanState, revision: 4, fence: { ...fence, documentGeneration: 2, controlEpoch: 3 } };
    const writes: string[] = [];
    const vp = new Viewport(target, async <T,>(method: string, params: Record<string, unknown>, id?: string) => {
      const blocked = { commandId: id ?? params.commandId, admissionState: "rejected", submissionUnknown: false,
        error: { code: "CAPTURE_BLOCKED" }, state: { ...humanState, revision: 3 } };
      if (method === "browser.select") {
        writes.push(id!);
        vp.event({ event: "browser.updated", subscriptionId: "1", sequence: 1, cause: "control", state: newer });
        if (path === "recovery") throw Error("Disconnected");
        return blocked as T;
      }
      if (method === "command.read") {
        expect(params.commandId).toBe(writes[0]);
        return { commandId: writes[0], method: "browser.select", browserResult: blocked } as T;
      }
      if (method === "browser.control.release") {
        expect(params.fence).toEqual(newer.fence);
        return { commandId: id, admissionState: "accepted", submissionUnknown: false,
          state: { ...agentState, revision: 5, fence: { ...newer.fence, controlEpoch: 4 } } } as T;
      }
      return rpc<T>(method, params, id);
    });
    await vp.open("");
    const pick = vp.command("browser.select", { op: "pick", captureId: "pic", point: { x: 1, y: 2 } });
    if (path === "direct") {
      await expect(pick).rejects.toThrow("CAPTURE_BLOCKED");
    } else {
      await expect(pick).rejects.toThrow("Disconnected");
      expect(vp.view.pendingCommand?.state).toBe("unknown");
      expect((await vp.checkPendingCommand())?.error?.code).toBe("CAPTURE_BLOCKED");
    }
    expect(vp.view.pendingCommand).toBe(undefined);
    expect(vp.view.state).toEqual(newer);
    await vp.command("browser.control.release");
    expect(vp.view.state?.owner).toBe("agent");
    expect(writes.length).toBe(1);
  });
}

test("Browser ignores a direct success across disconnect and a late read after the next write", async () => {
  const { rpc } = fixture({ owner: "human" });
  const writes: string[] = [];
  let finish!: () => void;
  let reads = 0;
  const vp = new Viewport(target, async <T,>(method: string, params: Record<string, unknown>, id?: string) => {
    const ack = { commandId: id, state: released, admissionState: "accepted", submissionUnknown: false };
    if (method === "browser.control.release") {
      writes.push(id!);
      vp.disconnect();
      return ack as T;
    }
    if (method === "command.read") {
      expect(params.commandId).toBe(writes[0]);
      const late = ++reads === 1;
      if (late) await new Promise<void>(resolve => { finish = resolve; });
      return { commandId: writes[0], method: "browser.control.release", browserResult: {
        ...ack, commandId: writes[0], state: late ? humanState : released,
      } } as T;
    }
    if (method === "browser.session.open" && writes.length) {
      writes.push(id!);
      throw Error("Disconnected");
    }
    return rpc<T>(method, params, id);
  });
  await vp.open("");
  await expect(vp.command("browser.control.release")).rejects.toThrow("Browser changed");
  expect(vp.view.pendingCommand?.commandId).toBe(writes[0]);
  const late = vp.checkPendingCommand();
  await vp.checkPendingCommand();
  expect(vp.view.state).toEqual(released);
  vp.disconnect();
  await expect(vp.open("")).rejects.toThrow("Disconnected");
  expect(writes.length).toBe(2);
  finish();
  expect(await late).toBe(null);
  expect(vp.view.pendingCommand?.commandId).toBe(writes[1]);
  expect(vp.view.state).toBe(undefined);
});

for (const outcome of ["ack", "receipt", "crash"]) {
  test("only the failed page releases the pending takeover via " + outcome, async () => {
    const { rpc } = fixture();
    const writes: string[] = [];
    let original = "";
    const vp = new Viewport(target, async <T,>(method: string, params: Record<string, unknown>, commandId?: string) => {
      if (commandId) writes.push(method);
      const lost = (id: string) => ({ commandId: id, admissionState: "unknown", submissionUnknown: true,
        error: { code: "PROVIDER_LOST" } });
      if (method === "browser.control.take") {
        original = commandId!;
        if (outcome === "ack") return lost(original) as T;
        throw Error("Disconnected");
      }
      if (method === "command.read") {
        expect(params.commandId).toBe(original);
        return { commandId: original, method: "browser.control.take", browserResult: lost(original) } as T;
      }
      if (method === "browser.session.subscribe" && original && params.frames === false)
        return { subscriptionId: "lookup", sequence: 0, state: failedTakeover } as T;
      if (method === "browser.close") {
        expect(params.fence).toEqual(failedTakeover.fence);
        return { commandId, admissionState: "accepted", submissionUnknown: false,
          state: { ...failedTakeover, phase: "closed", cleanupConfirmed: true } } as T;
      }
      return rpc<T>(method, params, commandId);
    });
    await vp.open("");
    await expect(vp.command("browser.control.take", { userIntent: true })).rejects.toThrow(
      outcome === "ack" ? "PROVIDER_LOST" : "Disconnected");
    if (outcome !== "ack") {
      expect(vp.view.pendingCommand?.commandId).toBe(original);
      await expect(vp.open("")).rejects.toThrow("Previous browser command");
      if (outcome === "receipt") await vp.checkPendingCommand();
      else vp.event({ event: "browser.invalidated", subscriptionId: "1", sequence: 1, reason: "crash" });
    }
    expect([vp.view.pendingCommand, vp.view.state]).toEqual([undefined, undefined]);
    await vp.open("https://example.org");
    expect(writes).toEqual(["browser.session.open", "browser.control.take", "browser.close", "browser.session.open"]);
  });
}

test("unknown open with PROVIDER_LOST still requires proof of its outcome", async () => {
  const vp = new Viewport(target, async <T,>(method: string, params: Record<string, unknown>, id?: string) => {
    const commandId = id ?? params.commandId;
    const lost = { commandId, admissionState: "unknown", submissionUnknown: true, error: { code: "PROVIDER_LOST" } };
    return (method === "command.read" ? { commandId, method: "browser.session.open", browserResult: lost } : lost) as T;
  });
  await expect(vp.open("")).rejects.toThrow("PROVIDER_LOST");
  const id = vp.view.pendingCommand!.commandId;
  await vp.checkPendingCommand();
  expect(vp.view.pendingCommand?.commandId).toBe(id);
  await expect(vp.open("")).rejects.toThrow("Previous browser command");
});

test("after restart a failed page already closed on Host is forgotten before Go", async () => {
  const { entries, storage } = pageStorageFixture();
  const identity = { principal: "desktop", gatewayGeneration: "gw" };
  const { rpc } = fixture({ interactive: true });
  const first = new Viewport(target, rpc, undefined, undefined, true, true, identity);
  await first.showExisting(storage);
  await first.open("");
  first.event({ event: "browser.updated", subscriptionId: "1", sequence: 1, cause: "crash", state: failedTakeover });
  await flush();
  expect(JSON.parse([...entries.values()][0]).failed).toBe(true);
  const calls: string[] = [];
  const restarted = new Viewport(target, async <T,>(method: string, params: Record<string, unknown>, commandId?: string) => {
    calls.push(method);
    if (method === "browser.session.subscribe" && params.frames === false) {
      expect(params.page).toEqual(page);
      throw Object.assign(Error("STALE_GENERATION"), { code: "STALE_GENERATION", rpcError: true });
    }
    if (method === "browser.session.open") expect(entries.size).toBe(0);
    return rpc<T>(method, params, commandId);
  }, undefined, undefined, true, true, identity);
  await restarted.showExisting(storage);
  await restarted.open("https://example.org");
  expect(calls).toEqual(["browser.session.subscribe", "browser.session.open", "browser.session.subscribe"]);
  expect(restarted.hasActiveSubscription).toBe(true);
  expect(JSON.parse([...entries.values()][0])).toEqual({ identity, page });
});

test("after restart a failed lease survives unconfirmed cleanup and closes before Go", async () => {
  const entries = new Map<string, string>();
  const order: string[] = [];
  const storage = {
    async keys() { return [...entries.keys()]; },
    async getItem(key: string) { return entries.get(key) ?? null; },
    async setItem(key: string, value: string) { entries.set(key, value); },
    async removeItem(key: string) { order.push("forget"); entries.delete(key); },
  };
  let failed = false;
  let cleaned = false;
  const launch = async () => {
    const { rpc } = fixture({ interactive: true });
    const vp = new Viewport(target, async <T,>(method: string, params: Record<string, unknown>, commandId?: string) => {
      if (commandId) order.push(method);
      if (method === "browser.session.subscribe" && failed) {
        const result = await rpc<object>(method, params, commandId);
        return { ...result, state: failedTakeover } as T;
      }
      if (method === "browser.close") {
        expect(params.fence).toEqual(failedTakeover.fence);
        expect(entries.size).toBe(1);
        if (!cleaned) throw Object.assign(Error("CONTROL_BUSY"), { code: "CONTROL_BUSY", rpcError: true });
        failed = false;
        return { commandId, admissionState: "accepted", submissionUnknown: false,
          state: { ...failedTakeover, phase: "closed", cleanupConfirmed: true } } as T;
      }
      if (method === "browser.session.open" && failed) throw Error("CONTROL_BUSY");
      return rpc<T>(method, params, commandId);
    }, undefined, undefined, true, true, { principal: "desktop", gatewayGeneration: "gw" });
    await vp.showExisting(storage);
    return vp;
  };
  const first = await launch();
  await first.open("");
  failed = true;
  first.event({ event: "browser.updated", subscriptionId: "1", sequence: 1, cause: "crash", state: failedTakeover });
  await flush();
  expect(entries.size).toBe(1);
  const restarted = await launch();
  await expect(restarted.open("https://example.org")).rejects.toThrow("CONTROL_BUSY");
  expect(entries.size).toBe(1);
  cleaned = true;
  await restarted.open("https://example.org");
  expect(order).toEqual(["browser.session.open", "browser.close", "browser.close", "forget", "browser.session.open"]);
  expect(restarted.hasActiveSubscription).toBe(true);
});

test("retained Browser leaves Escape to Explorer and preserves the frozen capture", async () => {
  const app = await openAgentPage({});
  const calls = (name: string) => app.texts("id:probe.log").join("").split(",").filter(x => x === name).length;
  await app.waitFor("id:browser.freeze");
  await app.press("id:browser.picker");
  await app.waitFor("id:browser.frame");
  await app.press("id:workbench.tab.files");
  await app.keyboard.press("escape");
  expect(calls("shell:browser.annotation.command")).toBe(0);
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.endSelection");
  expect(calls("pane.mount")).toBe(1);
  await app.keyboard.press("escape");
  await app.waitFor("id:browser.freeze");
  expect(calls("shell:browser.annotation.command")).toBe(1);
  expect(calls("ended-C1")).toBe(1);
});

test("retained Browser cancels pending resize in Explorer and measures again on return", async () => {
  const app = await openAgentPage({}, true);
  const calls = (name: string) => app.texts("id:probe.log").join("").split(",").filter(x => x === name).length;
  await app.wait(120);
  const before = calls("resize");
  const closed = calls("shell:subscription.close");
  await app.press("id:workbench.expand");
  await app.press("id:workbench.tab.files");
  await app.wait(120);
  expect(calls("resize")).toBe(before);
  expect(calls("shell:subscription.close")).toBe(closed + 1);
  await app.press("id:workbench.tab.browser");
  await app.wait(120);
  expect(calls("resize")).toBe(before + 1);
  expect(calls("pane.mount")).toBe(1);
});

test("retained Browser settles a capture started before hiding without replay", async () => {
  const app = await openAgentPage({ blocked: "1" }, true);
  const log = () => app.texts("id:probe.log").join("").split(",");
  await app.waitFor("id:browser.freeze");
  await app.press("id:browser.picker");
  expect(log()).toContain("capture-viewport");
  expect(log()).not.toContain("shell:attachment.read");
  await app.press("id:workbench.tab.files");
  await app.waitUntil(() => log().includes("shell:attachment.read"));
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.endSelection");
  expect(log().filter(event => event === "shell:browser.capture")).toHaveLength(1);
  expect(log()).not.toContain("shell:subscription.close");
});
