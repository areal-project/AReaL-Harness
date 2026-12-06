import { expect, it, vi } from "vite-plus/test";
import { createDesktopServices, type DesktopBridge } from "./desktop-services.js";

it("uses the newer native state when the initial snapshot arrives late", async () => {
  const page = new EventTarget();
  vi.stubGlobal("window", page);
  try {
    let resolveBaseline: (value: unknown) => void = () => {};
    const baseline = new Promise<unknown>((resolve) => {
      resolveBaseline = resolve;
    });
    const unsubscribe = vi.fn();
    let deliver: (value: unknown) => void = () => {
      throw new Error("Native state listener was not installed");
    };
    const bridge = {
      nativeState: () => baseline,
      onNativeState(listener: (value: unknown) => void) {
        deliver = listener;
        return unsubscribe;
      },
    } satisfies Pick<DesktopBridge, "nativeState" | "onNativeState">;
    const services = createDesktopServices(bridge as unknown as DesktopBridge);
    const observe = vi.fn();
    services.onState(observe);
    const reading = services.snapshot();
    const fresh = { projects: [], serviceSummary: { state: "running", busy: false } };
    deliver(fresh);
    resolveBaseline({ projects: [], serviceSummary: { state: "stopped", busy: false } });
    await expect(reading).resolves.toEqual(fresh);
    expect(observe).toHaveBeenCalledExactlyOnceWith(fresh);
    page.dispatchEvent(new Event("pagehide"));
    expect(unsubscribe).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("dispatches shell actions only on their named bridge and retains the original import request on a malformed reply", async () => {
  const { call } = await import("./services.js");
  const generic = vi.fn();
  const shell = {
    bugReport: vi.fn(async () => ({ ok: true, value: { reports: [] } })),
    browserData: vi.fn(async () => ({
      ok: true,
      value: { persistent: true, shared: true, busy: false },
    })),
    exportDiagnostics: vi.fn(async () => ({ ok: true, value: { canceled: true } })),
    revealProviderKey: vi.fn(async () => ({ ok: true, value: { apiKey: "fixture-key" } })),
    pluginArchive: vi.fn(async () => ({ ok: true, value: { canceled: true } })),
  };
  const services = {
    shell,
    command: generic,
    workbench: { call: generic },
  } as unknown as import("./services.js").PlatformServices;
  await expect(call(services, "bugReport", { operation: "list" })).resolves.toEqual({
    reports: [],
  });
  await expect(call(services, "browserData", { operation: "status" })).resolves.toMatchObject({
    persistent: true,
  });
  await expect(call(services, "exportDiagnostics", {})).resolves.toEqual({ canceled: true });
  await expect(
    call(services, "providers", { operation: "revealKey", id: "fixture", expectedRevision: "rev" }),
  ).resolves.toEqual({ apiKey: "fixture-key" });
  await expect(
    call(services, "manage", { operation: "pluginArchivePick", projectId: "project" }),
  ).resolves.toEqual({ canceled: true });
  const request = {
    operation: "pluginArchiveImport" as const,
    projectId: "project",
    selectionToken: "selected",
    expectedRevision: 10,
    requestId: "original",
  };
  await expect(call(services, "manage", request)).rejects.toMatchObject({
    code: "DESKTOP_RESPONSE_INVALID",
    requestId: "original",
    submissionUnknown: true,
  });
  expect(shell.pluginArchive).toHaveBeenLastCalledWith(request);
  expect(generic).not.toHaveBeenCalled();
});
