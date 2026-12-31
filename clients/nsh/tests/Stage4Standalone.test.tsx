import { expect, open, test } from "nsh/test";
import { SessionBridge } from "areal-nsh-native";
import {
  createStandaloneUpdater,
  validatePackageManifest,
  type NshPackageManifest,
  type NshUpdaterRuntime,
} from "../app-shell/updater";
import {
  formatRepairDiagnosticSummary,
  probeStartupIntegrity,
} from "../app-shell/repairMode";
import {
  QUIT_TOTAL_BUDGET_MS,
  TERMINAL_DRAIN_BUDGET_MS,
  createQuitCoordinator,
  hasStopDiagnosticsV1,
  negotiateStopDiagnostics,
} from "../app-shell/quitCoordinator";

const desktop = { platform: "macos" as const, width: 1040, height: 720 };

// 使用 node:crypto Ed25519 生成的标准 RFC 8032 测试向量（公钥 + 全量/增量 .nshpkg 清单签名）。
const TEST_ED25519_PUBLIC_KEY_B64 = "cp1Kqm2KW51AA8OdMT+SG1cOQf7If4nHN8AGQo7GLao=";

const VALID_FULL_MANIFEST: NshPackageManifest = {
  version: "0.2.0",
  build: 12,
  kind: "full",
  compression: "zstd",
  archiveSha256: "a".repeat(64),
  sizeBytes: 2048000,
  url: "https://releases.example.com/areal-nsh-0.2.0.nshpkg",
  signatureBase64:
    "FYh06SHk8HYACi40Yipd3q+LD0/BGECSfuNMPRbmQOxsHRmL9fcnHTzi0SJCSttL2Smgi4kxtyIVlcOBu9GaCA==",
};

const VALID_DELTA_MANIFEST: NshPackageManifest = {
  version: "0.2.0",
  build: 12,
  kind: "delta",
  baseBuild: 11,
  compression: "zstd",
  archiveSha256: "b".repeat(64),
  sizeBytes: 312400,
  url: "https://releases.example.com/areal-nsh-11-to-12.delta.nshpkg",
  signatureBase64:
    "2Qq0zwFBF8+s3ApcfPNimQ2aamNrBEmKYuTDTPU+uqY4m+WS7MhAVvsV4E3888Jj2agzHJ4mRFPHR13aVwcwCw==",
};

function stubRuntime(calls: string[]): NshUpdaterRuntime {
  return {
    checkForUpdate: async () => null,
    downloadUpdate: async () => {},
    installAndRestart: async () => {
      calls.push("installAndRestart");
    },
    installOnQuit: async () => {
      calls.push("installOnQuit");
    },
    checkForPackage: async () => null,
    downloadPackage: async () => {},
    restartToPackage: async () => {
      calls.push("restartToPackage");
    },
    runningPackage: () => ({ version: "0.1.0", build: 11 }),
    shellInfo: () => ({ version: "0.1.0", build: 1, nshVersion: "0.12.0", packages: true }),
  };
}

test("4A: Ed25519 verifies valid zstd full & delta .nshpkg manifests and rejects tampered payloads", () => {
  const fullOk = validatePackageManifest(VALID_FULL_MANIFEST, {
    publicKeyBase64: TEST_ED25519_PUBLIC_KEY_B64,
    currentBuild: 11,
  });
  expect(fullOk.ok).toBe(true);

  const deltaOk = validatePackageManifest(VALID_DELTA_MANIFEST, {
    publicKeyBase64: TEST_ED25519_PUBLIC_KEY_B64,
    currentBuild: 11,
    expectedBaseBuild: 11,
  });
  expect(deltaOk.ok).toBe(true);

  // 篡改 archiveSha256 必须触发 Ed25519 验签拒绝。
  const tampered = validatePackageManifest(
    { ...VALID_FULL_MANIFEST, archiveSha256: "c".repeat(64) },
    { publicKeyBase64: TEST_ED25519_PUBLIC_KEY_B64, currentBuild: 11 },
  );
  expect(tampered.ok).toBe(false);
  if (!tampered.ok) expect(tampered.code).toBe("invalid_signature");

  // 错误的增量 baseBuild 必须在验签前拒绝。
  const badDelta = validatePackageManifest(VALID_DELTA_MANIFEST, {
    publicKeyBase64: TEST_ED25519_PUBLIC_KEY_B64,
    currentBuild: 10,
    expectedBaseBuild: 10,
  });
  expect(badDelta.ok).toBe(false);
  if (!badDelta.ok) expect(badDelta.code).toBe("invalid_manifest");
});

test("4A: updater gate enforces codesign --deep --strict and offline proc_pidpath bundle-holder refusal", async () => {
  const calls: string[] = [];
  const runtime = stubRuntime(calls);

  // 1) codesign 失败 -> 拒绝且不调用官方 nsh/updater 激活接口。
  const badSignUpdater = createStandaloneUpdater({
    runtime,
    security: {
      verifyBundleCodesign: (bundlePath) => ({
        valid: false,
        bundlePath,
        detail: "code object is not signed at all",
      }),
      checkBundleHolders: (bundlePath) => ({ blocked: false, bundlePath, holders: [] }),
    },
  });
  const signVerdict = await badSignUpdater.applyVerifiedUpdate({
    manifest: VALID_FULL_MANIFEST,
    publicKeyBase64: TEST_ED25519_PUBLIC_KEY_B64,
    currentBuild: 11,
    stagedBundlePath: "/tmp/staged/AReaLHarnessNSH.app",
    targetBundlePath: "/Applications/AReaLHarnessNSH.app",
    mode: "restart_package",
  });
  expect(signVerdict.ok).toBe(false);
  if (!signVerdict.ok) expect(signVerdict.code).toBe("codesign_failed");
  expect(calls.length).toBe(0);

  // 2) 目标应用包被其他进程占用 -> 拒绝原地覆写并返回结构化 PID/路径诊断。
  const heldUpdater = createStandaloneUpdater({
    runtime,
    security: {
      verifyBundleCodesign: (bundlePath) => ({ valid: true, bundlePath, detail: "valid" }),
      checkBundleHolders: (bundlePath) => ({
        blocked: true,
        bundlePath,
        holders: [{ pid: 4242, path: `${bundlePath}/Contents/Resources/areal-core/bin/areal` }],
      }),
    },
  });
  const heldVerdict = await heldUpdater.applyVerifiedUpdate({
    manifest: VALID_DELTA_MANIFEST,
    publicKeyBase64: TEST_ED25519_PUBLIC_KEY_B64,
    currentBuild: 11,
    stagedBundlePath: "/tmp/staged/AReaLHarnessNSH.app",
    targetBundlePath: "/Applications/AReaLHarnessNSH.app",
    mode: "install_on_quit",
  });
  expect(heldVerdict.ok).toBe(false);
  if (!heldVerdict.ok) {
    expect(heldVerdict.code).toBe("bundle_in_use");
    expect(heldVerdict.holders?.holders[0]?.pid).toBe(4242);
  }
  expect(calls.length).toBe(0);

  // 3) 全部三道门禁通过 -> 调用官方 nsh/updater 激活。
  const cleanUpdater = createStandaloneUpdater({
    runtime,
    security: {
      verifyBundleCodesign: (bundlePath) => ({ valid: true, bundlePath, detail: "valid" }),
      checkBundleHolders: (bundlePath) => ({ blocked: false, bundlePath, holders: [] }),
    },
  });
  const okVerdict = await cleanUpdater.applyVerifiedUpdate({
    manifest: VALID_DELTA_MANIFEST,
    publicKeyBase64: TEST_ED25519_PUBLIC_KEY_B64,
    currentBuild: 11,
    stagedBundlePath: "/tmp/staged/AReaLHarnessNSH.app",
    targetBundlePath: "/Applications/AReaLHarnessNSH.app",
    mode: "restart_package",
  });
  expect(okVerdict.ok).toBe(true);
  expect(calls).toEqual(["restartToPackage"]);

  // 4) 验证原生 Rust 桥接真实可用（不触碰任何用户目录）。
  const missingCodesign = JSON.parse(
    SessionBridge.verifyBundleCodesign("/nonexistent/stage4-test-bundle.app"),
  );
  expect(missingCodesign.valid).toBe(false);
  const noHolders = JSON.parse(
    SessionBridge.checkBundleHolders("/nonexistent/stage4-test-bundle.app"),
  );
  expect(noHolders.blocked).toBe(false);
});

test("4B: startup integrity probe & repair-mode perform zero writes and recover cleanly", async () => {
  let writes = 0;
  const missingRuntime = probeStartupIntegrity({
    hasNativeBridge: () => true,
    readShellInfo: () => {
      throw new Error("runtime missing");
    },
  });
  expect(missingRuntime.ok).toBe(false);
  if (!missingRuntime.ok) {
    expect(missingRuntime.report.code).toBe("missing_runtime");
    expect(missingRuntime.report.writesPerformed).toBe(0);
    const summary = formatRepairDiagnosticSummary(missingRuntime.report);
    expect(summary.includes('"mode": "repair-mode"')).toBe(true);
    expect(summary.includes("runtime missing")).toBe(false);
  }
  expect(writes).toBe(0);

  const app = await open("./Stage4RepairModeProbe.tsx", desktop);
  await app.waitFor("id:repair.mode.root");
  await app.waitFor("id:repair.mode.card");
  expect(app.texts()).toContain("Safe Recovery Mode");
  expect(app.texts()).toContain("writes:0");
  await app.press("id:repair.copy");
  await app.waitFor("text:copied:yes");
  await app.press("id:repair.reverify");
  await app.waitFor("text:reverify:1");
  expect(app.texts()).toContain("writes:0");
  await app.press("id:repair.retry");
  await app.waitFor("id:probe.healthy");
  expect(app.texts()).toContain("writes:0");
});

test("4C: quit coordinator enforces draft flush, 900ms terminal drain, 4,000ms cap, and preserves detached Host", async () => {
  expect(QUIT_TOTAL_BUDGET_MS).toBe(4000);
  expect(TERMINAL_DRAIN_BUDGET_MS).toBe(900);

  const events: string[] = [];
  let quitCompleted = false;
  let destructiveStopCalled = 0;
  const fastCoordinator = createQuitCoordinator({
    unbindDesktopSession: async () => {
      events.push("unbind-desktop-only");
      return true;
    },
    completeQuit: () => {
      quitCompleted = true;
    },
  });
  fastCoordinator.registerDraftFlusher(async () => {
    events.push("flush-draft");
  });
  fastCoordinator.registerTerminalDrain(async () => {
    events.push("drain-term-1");
  });
  fastCoordinator.registerTerminalDrain(async () => {
    events.push("drain-term-2");
  });

  const fast = await fastCoordinator.runQuit();
  expect(fast.completed).toBe(true);
  expect(fast.timedOutTotal).toBe(false);
  expect(fast.draftsFlushed).toBe(1);
  expect(fast.terminalsDrained).toBe(2);
  expect(fast.terminalsTimedOut).toBe(false);
  expect(fast.hostPreserved).toBe(true);
  expect(fast.destructiveHostStopSent).toBe(false);
  expect(fast.desktopUnbound).toBe(true);
  expect(quitCompleted).toBe(true);
  expect(destructiveStopCalled).toBe(0);
  expect(events[0]).toBe("flush-draft");
  expect(events[events.length - 1]).toBe("unbind-desktop-only");

  // 挂起的终端必须在有界预算内超时截断，绝不拖死退出。
  const slowTermCoordinator = createQuitCoordinator({
    terminalDrainBudgetMs: 40,
    totalBudgetMs: 250,
    unbindDesktopSession: async () => true,
  });
  slowTermCoordinator.registerTerminalDrain(() => new Promise<void>(() => {}));
  const slowTerm = await slowTermCoordinator.runQuit();
  expect(slowTerm.completed).toBe(true);
  expect(slowTerm.terminalsTimedOut).toBe(true);
  expect(slowTerm.timedOutTotal).toBe(false);
  expect(slowTerm.hostPreserved).toBe(true);

  // 总预算硬上限兜底，即使解绑操作卡死也能保证应用按期退出。
  let hardCapCompleted = false;
  const hardCapCoordinator = createQuitCoordinator({
    terminalDrainBudgetMs: 30,
    totalBudgetMs: 60,
    unbindDesktopSession: () => new Promise<boolean>(() => {}),
    completeQuit: () => {
      hardCapCompleted = true;
    },
  });
  const capped = await hardCapCoordinator.runQuit();
  expect(capped.completed).toBe(true);
  expect(capped.timedOutTotal).toBe(true);
  expect(capped.hostPreserved).toBe(true);
  expect(hardCapCompleted).toBe(true);
});

test("4C: stopDiagnosticsV1 negotiates structured stop receipts without degrading to legacyUnknown", () => {
  expect(hasStopDiagnosticsV1(["projects", "stopOperations", "stopBlockersV1", "stopDiagnosticsV1"])).toBe(true);
  expect(hasStopDiagnosticsV1(["projects", "stopOperations"])).toBe(false);

  const structuredPayload = JSON.stringify({
    category: "activeWork",
    stopId: "stop-1",
    blockerRequestId: "turn-99",
    projectId: "proj-1",
    projectLabel: "AReaL",
    generation: "gen-4",
    method: "session.send",
    phase: "running",
  });
  const negotiated = negotiateStopDiagnostics(
    ["stopOperations", "stopBlockersV1", "stopDiagnosticsV1"],
    structuredPayload,
  );
  expect(negotiated.negotiated).toBe(true);
  expect(negotiated.structured).toBe(true);
  expect(negotiated.unstructuredFallback).toBe(false);
  expect(negotiated.detail.category).toBe("activeWork");
  expect(negotiated.detail.blockerRequestId).toBe("turn-99");

  const unnegotiated = negotiateStopDiagnostics(["stopOperations"], "unrecognized_status_code");
  expect(unnegotiated.negotiated).toBe(false);
  expect(unnegotiated.unstructuredFallback).toBe(true);
  expect(unnegotiated.detail.category).toBe("legacyUnknown");
});

function updateFixture() {
  const calls: string[] = [];
  const runtime = stubRuntime(calls);
  let held = false;
  const app = { version: "0.2.0", url: "https://example.invalid/app", canInstall: true, shell: true };
  runtime.checkForUpdate = async (options) => { calls.push(options?.channel ?? "stable"); return app; };
  runtime.downloadUpdate = async () => { calls.push("download"); };
  const updater = createStandaloneUpdater({
    runtime,
    security: {
      checkBundleHolders: (bundlePath) => ({ blocked: held, holders: [], bundlePath }),
      verifyBundleCodesign: (bundlePath) => ({ valid: true, detail: "", bundlePath }),
    },
  });
  const config = { bundlePath: "/Applications/Test.app", stable: true, beta: true };
  return { updater, calls, runtime, app, config, hold: () => { held = true; } };
}

test("app update checks on demand, honors beta and downloads only on explicit install", async () => {
  const { updater, calls, config } = updateFixture();
  const session = updater.settings(config);
  expect(calls).toEqual([]);
  await session.install(false);
  expect(calls).toEqual([]);
  const checking = session.check(true);
  expect(session.state().phase).toBe("checking");
  await checking;
  expect(session.state().phase).toBe("available");
  expect(session.state().version).toBe("0.2.0");
  await session.install(false);
  expect(calls).toEqual(["beta"]);
  await session.install(true);
  expect(calls).toEqual(["beta", "download", "installAndRestart"]);
});

test("app update reports up-to-date, unavailable, failed check and failed download", async () => {
  const { updater, runtime, config, app, calls } = updateFixture();
  const session = updater.settings(config);
  runtime.checkForUpdate = async () => null;
  await session.check(false);
  expect(session.state().phase).toBe("current");
  runtime.checkForUpdate = async () => { throw Error("offline"); };
  await session.check(false);
  expect(session.state().phase).toBe("checkFailed");
  runtime.checkForUpdate = async () => ({ ...app, canInstall: false });
  await session.check(false);
  expect(session.state().phase).toBe("manual");
  await session.install(false);
  expect(calls.length).toBe(0);
  runtime.checkForUpdate = async () => app;
  runtime.downloadUpdate = async () => { throw Error("failed"); };
  await session.check(false);
  await session.install(false);
  expect(session.state().phase).toBe("installFailed");
  expect(calls.length).toBe(0);
});

test("app update checks target occupancy after download and fences cleanup", async () => {
  const { updater, runtime, calls, config, hold } = updateFixture();
  const session = updater.settings(config);
  await session.check(false);
  runtime.downloadUpdate = async () => { hold(); };
  await session.install(false);
  expect(session.state().phase).toBe("blocked");
  expect(calls).toEqual(["stable"]);
  session.dispose();
  await session.check(false);
  expect(calls).toEqual(["stable"]);
});

test("headless, unbundled and missing feed checks never contact the network", async () => {
  const { updater, calls, config } = updateFixture();
  for (const session of [updater.settings(), updater.settings({ ...config, bundlePath: null }),
      updater.settings({ ...config, stable: false, beta: false })]) {
    await session.check(false);
    await session.install(false);
    expect(session.state().phase).toBe("unavailable");
  }
  expect(calls).toEqual([]);
});
