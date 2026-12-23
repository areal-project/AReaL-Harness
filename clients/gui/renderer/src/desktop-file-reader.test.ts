import { expect, test, vi } from "vite-plus/test";
import { desktopFileReader } from "./desktop-file-reader.js";

test("media uses a fresh desktop ticket per HTTP read and never invokes file IPC", async () => {
  const fileOpen = vi.fn();
  const getHostTicket = vi.fn(async () => ({
    version: 1,
    hostId: "fixture",
    generation: "generation",
    origin: "areal-ui://app",
    websocketUrl: "ws://127.0.0.1:3456/host/socket",
    ticket: "one-use",
    expiresAt: Date.now() + 10000,
  }));
  const read = desktopFileReader({ getHostTicket, fileOpen });
  const bytes = new Uint8Array(2097152);
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(
      async () => new Response(bytes, { headers: { "content-type": "application/pdf" } }),
    );
  try {
    const request = {
      operation: "readPdf",
      projectId: "p",
      threadId: "t",
      path: "test.pdf",
    } as const;
    const value = await read(request);
    expect("bytes" in value && value.bytes.byteLength).toBe(bytes.length);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("http://127.0.0.1:3456/host/media");
    expect(init).toMatchObject({
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { Authorization: "Bearer one-use" },
      body: JSON.stringify(request),
    });
    fetch.mockResolvedValueOnce(new Response(null, { status: 413 }));
    await expect(read({ ...request, operation: "readImage", path: "large.png" })).rejects.toThrow(
      "20 MB",
    );
    expect(getHostTicket).toHaveBeenCalledTimes(2);
    expect(fileOpen).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});
