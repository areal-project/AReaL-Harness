import { expect, test } from "nsh/test";
import { fetchHostWorkspaceMedia } from "../features/chat/hostMedia";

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
