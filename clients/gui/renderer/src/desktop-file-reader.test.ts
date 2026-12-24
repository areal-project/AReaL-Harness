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

const media = { operation: "readImage", projectId: "p", path: "sample.png" } as const;
function tickets() {
  let issued = 0;
  return vi.fn(async () => ({
    version: 1,
    hostId: "fixture",
    generation: String(++issued),
    origin: "areal-ui://app",
    websocketUrl: "ws://127.0.0.1:3456/host/socket",
    ticket: "ticket-" + issued,
    expiresAt: Date.now() + 10000,
  }));
}
const png = () => new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } });

test("a large image burst reserves at most six tickets until response bodies finish", async () => {
  const getHostTicket = tickets();
  const read = desktopFileReader({ getHostTicket, fileOpen: vi.fn() });
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let active = 0,
    peak = 0;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    const response = png();
    peak = Math.max(peak, ++active);
    response.arrayBuffer = async () => {
      await gate;
      active--;
      return new ArrayBuffer(1);
    };
    return response;
  });
  const batch = Promise.all(Array.from({ length: 80 }, () => read(media)));
  try {
    await vi.waitFor(() => expect(fetch.mock.calls.length).toBeGreaterThanOrEqual(6));
    expect(getHostTicket).toHaveBeenCalledTimes(6);
    resume();
    expect(await batch).toHaveLength(80);
    expect(peak).toBe(6);
    expect(getHostTicket).toHaveBeenCalledTimes(80);
  } finally {
    resume();
    await batch;
    fetch.mockRestore();
  }
});

for (const fault of [403, 503, "reset", "body reset"]) {
  test("reacquires a single use ticket after " + fault, async () => {
    const getHostTicket = tickets();
    const read = desktopFileReader({ getHostTicket, fileOpen: vi.fn() });
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => {
        if (typeof fault === "number") return new Response(null, { status: fault });
        if (fault === "reset") throw new TypeError("Failed to fetch");
        const response = png();
        response.arrayBuffer = async () => {
          throw new TypeError("connection reset");
        };
        return response;
      })
      .mockResolvedValueOnce(png());
    try {
      await expect(read(media)).resolves.toMatchObject({ mimeType: "image/png" });
      expect(
        fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization")),
      ).toEqual(["Bearer ticket-1", "Bearer ticket-2"]);
    } finally {
      fetch.mockRestore();
    }
  });
}

test("persistent denial stops after two attempts", async () => {
  const getHostTicket = tickets();
  const read = desktopFileReader({ getHostTicket, fileOpen: vi.fn() });
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(null, { status: 403 }));
  try {
    await expect(read(media)).rejects.toThrow();
    expect(getHostTicket).toHaveBeenCalledTimes(2);
  } finally {
    fetch.mockRestore();
  }
});
