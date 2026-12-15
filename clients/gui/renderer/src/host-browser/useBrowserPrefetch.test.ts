import { afterEach, expect, it, vi } from "vite-plus/test";
import type { BrowserRuntimeStatus } from "@areal/client/protocol";
import { scheduleBrowserPrefetch } from "./useBrowserPrefetch.js";

const missing: BrowserRuntimeStatus = {
  phase: "missing",
  canManage: true,
  canPrefetch: true,
  digest: "a".repeat(64),
  received: 0,
  bytes: 1,
  expandedBytes: 2,
  installedVersions: [],
  schedulePreflight: false,
  restartRequired: false,
};

afterEach(() => vi.useRealTimers());

it.each([
  { phase: "ready" },
  { phase: "installing" },
  { canManage: false },
  { canPrefetch: false },
  { canPrefetch: undefined },
  { digest: undefined },
  { reason: "cancelled" },
  { reason: "failed" },
  { operationId: "existing" },
] as Partial<BrowserRuntimeStatus>[])("skips downloads for %j", async (change) => {
  vi.useFakeTimers();
  const request = vi.fn(async () => ({ ...missing, ...change }));
  scheduleBrowserPrefetch(request, "p", "t", { current: false });
  expect(request).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  expect(request).toHaveBeenCalledExactlyOnceWith("p", "t", { action: "status" });
});

it.each(["offline", "timeout", "503"])(
  "does not replay an uncertain write after %s",
  async (error) => {
    vi.useFakeTimers();
    const attempted = { current: false };
    const request = vi.fn().mockResolvedValueOnce(missing).mockRejectedValue(Error(error));
    scheduleBrowserPrefetch(request, "p", "t", attempted);
    await vi.runAllTimersAsync();
    scheduleBrowserPrefetch(request, "p", "other", attempted);
    await vi.runAllTimersAsync();
    expect(request.mock.calls).toEqual([
      ["p", "t", { action: "status" }],
      ["p", "t", { action: "prefetch" }],
    ]);
  },
);

it("opting out while status is pending suppresses admission", async () => {
  vi.useFakeTimers();
  let resolve!: (value: BrowserRuntimeStatus) => void;
  const status = new Promise<BrowserRuntimeStatus>((done) => {
    resolve = done;
  });
  const request = vi.fn(() => status);
  const stop = scheduleBrowserPrefetch(request, "p", "", { current: false });
  await vi.runAllTimersAsync();
  stop();
  resolve(missing);
  await status;
  expect(request).toHaveBeenCalledTimes(1);
});
