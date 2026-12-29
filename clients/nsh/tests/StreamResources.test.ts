import { expect, test } from "nsh/test";
import { fetchHostWorkspaceMedia } from "../features/chat/hostMedia";
import { detailReads } from "../features/chat/detailReads";
import { conversationPreview } from "../features/chat/projection";
import { PreviewCache } from "../features/chat/previewCache";

test("owned media parents balance success, denial, abort and malformed tickets without releasing shared parents", async () => {
  let acquired = 0;
  const released: string[] = [];
  const request = { projectId: "p", threadId: "t", operation: "readImage" as const, path: "image.png" };
  const shared = { origin: "https://fixture.invalid", ticket: "fixture", nativeParent: "shared" };
  for (const outcome of [...Array(24).fill("success"), "denied", "aborted", "malformed", "shared"]) {
    const controller = new AbortController();
    const bridge = {
      connectHost: async () => {
        const nativeParent = String(++acquired);
        if (outcome === "aborted") controller.abort();
        return JSON.stringify({ ...shared, nativeParent, ticket: outcome === "malformed" ? "" : "fixture" });
      },
      releaseNativeParent: (id: string) => { released.push(id); },
    };
    let success = false;
    try {
      const value = await fetchHostWorkspaceMedia({ ...request, signal: controller.signal }, {
        bridge,
        issueTicket: outcome === "shared" ? async () => shared : undefined,
        fetchImpl: async () => {
          if (outcome === "denied") return new Response(null, {status:403});
          return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
        },
      });
      success = value.totalBytes === 3;
    } catch { /* 断言每次调用的终态与所有权。 */ }
    expect(success).toBe(outcome === "success" || outcome === "shared");
    expect(released.length).toBe(acquired);
  }
  expect(released).toEqual(Array.from({length:27}, (_, index) => String(index + 1)));
});


const owner = {
  projectId: "p", threadId: "t", connectionId: "connection", gatewayGeneration: "gateway",
  serviceGeneration: "service", subscriptionId: "sub", sequence: 1,
};

test("two 256KiB+ images share one Host download slot across independent readers through the final byte", async () => {
  const urls = ["a", "b"].map((c) => "areal://blob/" + c.repeat(64));
  const log: number[] = [];
  let slot = "";
  const chunk = 262144;
  const query = async <T>(method: string, params: Record<string, unknown>) => {
    expect(method).toBe("attachment.read");
    const uri = String(params.uri), offset = Number(params.offset);
    if (!offset) slot = uri;
    else if (slot !== uri) throw Error("RESOURCE_UNAVAILABLE");
    const index = urls.indexOf(uri);
    log.push(index);
    return { ...owner, uri, offset, mimeType: "image/png", totalBytes: chunk + 3,
      base64: btoa((index ? "b" : "a").repeat(offset ? 3 : chunk)), nextOffset: offset ? null : chunk } as T;
  };
  const previews = await Promise.all(urls.map((uri) =>
    detailReads({ ...owner }, query, async () => { throw Error("Unexpected fragment"); }).preview({ uri }),
  ));
  expect(log).toEqual([0, 0, 1, 1]);
  previews.forEach((image, i) => {
    expect(image.totalBytes).toBe(chunk + 3);
    expect(image.chunks.map((data) => atob(data)).join("") === (i ? "b" : "a").repeat(chunk + 3)).toBe(true);
  });
});

test("inherited media preserves original thread, turn and item identity", () => {
  const uri = "areal://blob/" + "a".repeat(64);
  expect(conversationPreview({ id:"display", type:"dynamicToolCall", text:"",
    historySource:{ threadId:"parent", turnId:"original", itemId:"capture" } }, "display-turn", uri))
    .toEqual({uri, artifact:{sourceThreadId:"parent", turnId:"original", itemId:"capture"}});
});


const ready = {kind:"ready" as const, value:{mimeType:"image/png", totalBytes:3, chunks:["YWJj"]}};
test("one LRU bounds a long scroll, keeps recently used previews and releases the final consumer", async () => {
  const cache = new PreviewCache(12, 2);
  let reads = 0;
  const visit = (key: string) => cache.load(key, async (_, publish) => { reads++; publish(ready); });
  for (let i = 0; i < 100; i++) {
    visit(String(i));
    await Promise.resolve();
    expect(cache.retainedBytes <= 12).toBe(true);
  }
  expect(cache.peek("0")).toBe(undefined);
  expect(cache.get("97")?.kind).toBe("ready");
  visit("0");
  expect(cache.peek("98")).toBe(undefined);
  expect(cache.peek("97")?.kind).toBe("ready");
  expect(reads).toBe(101);
  const leave = cache.retain("0"), leaveOther = cache.retain("0");
  leave();
  expect(cache.retainedBytes).toBe(12);
  leaveOther();
  expect(cache.retainedBytes).toBe(8);
  cache.remove("97");
  expect(cache.retainedBytes).toBe(4);
  cache.dispose();
  expect(cache.retainedBytes).toBe(0);
});

test("late preview work cannot refill a collapsed, reset or disposed owner and running reads stay capped", async () => {
  const cache = new PreviewCache(16, 2);
  const finish: (() => void)[] = [], signals: AbortSignal[] = [];
  const old = cache.epoch;
  for (const key of ["a", "b", "c", "d"]) cache.load(key, async (signal, publish) => {
    signals.push(signal);
    await new Promise<void>((resolve) => finish.push(resolve));
    publish(ready);
  });
  expect(finish.length).toBe(2);
  cache.remove("a");
  cache.clear();
  expect(signals.every((s) => s.aborted)).toBe(true);
  cache.load("stale", async (_, publish) => publish(ready), old);
  cache.load("a", async (_, publish) => publish({...ready, value:{...ready.value, chunks:["ZGVm"]}}));
  expect(cache.peek("a")?.kind).toBe("loading");
  finish.forEach((resolve) => resolve());
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  expect(finish.length).toBe(2);
  expect(cache.peek("stale")).toBe(undefined);
  expect(cache.peek("b")).toBe(undefined);
  expect(cache.peek("a")).toEqual({...ready, value:{...ready.value, chunks:["ZGVm"]}});
  cache.load("late", async (_, publish) => { await Promise.resolve(); publish(ready); });
  cache.dispose();
  await Promise.resolve();
  expect(cache.retainedBytes).toBe(0);
});
