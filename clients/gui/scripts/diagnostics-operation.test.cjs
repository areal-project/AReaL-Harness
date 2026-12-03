const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const diagnostics = require("@areal/workbench/node/diagnostics");

test("operations isolate concurrent events and export only projected fields", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "diagnostics-operation-"));
  const mainRoot = path.join(root, "main"),
    desktopRoot = path.join(root, "desktop");
  diagnostics.start({ role: "main", root: mainRoot, version: "1.2.3", packaged: true });
  const secret = "PRIVATE_TOKEN_PATH";
  const failure = Object.assign(new Error(secret), { code: "ECONNRESET", reason: secret });
  let finishLate;
  const late = new Promise((resolve) => {
    finishLate = resolve;
  });
  await diagnostics.withOperation("startup", {}, async () => {
    setTimeout(() => {
      diagnostics.record({ type: "window-ready", windows: 3 });
      finishLate();
    }, 10);
  });
  await late;
  const results = await Promise.allSettled([
    diagnostics.withOperation("task-send", { projectId: secret }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      diagnostics.record({
        type: "command-complete",
        command: "send",
        outcome: "ok",
        durationMs: 1,
        payload: secret,
      });
      throw failure;
    }),
    diagnostics.withOperation("history-load", {}, async () => {
      diagnostics.record({ type: "window-ready", windows: 1 });
      return 42;
    }),
  ]);
  assert.equal(results[0].reason, failure);
  assert.equal(results[1].value, 42);
  assert.equal(
    await diagnostics.withOperation(
      "reconnect",
      {},
      async () => 7,
      () => "unknown",
    ),
    7,
  );
  const runPath = path.join(mainRoot, (await fs.readdir(mainRoot))[0]);
  await fs.appendFile(
    path.join(runPath, "events-0.ndjson"),
    JSON.stringify({
      schemaVersion: 1,
      runId: path.basename(runPath),
      seq: 999,
      at: new Date().toISOString(),
      uptimeMilliseconds: 1,
      type: "window-ready",
      windows: 1,
      operationId: secret,
      payload: secret,
    }) + "\n",
  );
  const report = await diagnostics.collect({ mainRoot, desktopRoot });
  assert.ok(!JSON.stringify(report).includes(secret));
  const run = report.runs[0];
  const starts = run.events.filter(
    (event) => event.type === "operation" && event.outcome === "started",
  );
  assert.equal(starts.length, 4);
  assert.equal(
    run.events.find((event) => event.type === "window-ready" && event.windows === 3).operationId,
    undefined,
  );
  assert.equal(
    run.events.find(
      (event) =>
        event.type === "operation" && event.name === "reconnect" && event.outcome === "unknown",
    ).outcome,
    "unknown",
  );
  assert.notEqual(starts[0].operationId, starts[1].operationId);
  assert.equal(
    run.events.find((event) => event.type === "command-complete").operationId,
    starts.find((event) => event.name === "task-send").operationId,
  );
  assert.equal(
    run.events.find(
      (event) => event.type === "window-ready" && event.windows === 1 && event.seq !== 999,
    ).operationId,
    starts.find((event) => event.name === "history-load").operationId,
  );
  assert.equal(run.events.find((event) => event.seq === 999).operationId, undefined);
  assert.equal(
    run.incident.operationId,
    starts.find((event) => event.name === "task-send").operationId,
  );
  assert.ok(run.incident.events.some((event) => event.type === "resource-sample"));
  assert.equal(run.header.packaged, true);
  await diagnostics.withOperation("startup", {}, async () => {
    await diagnostics
      .withOperation("history-load", {}, async () => {
        throw Object.assign(new Error(secret), {
          code: "CORE_STOPPED",
          data: { reason: "RESPONSE_TOO_LARGE" },
        });
      })
      .catch(() => {});
  });
  const nested = (await diagnostics.collect({ mainRoot, desktopRoot })).runs[0].events;
  const child = nested.find(
    (event) =>
      event.type === "operation" && event.name === "history-load" && event.outcome === "failed",
  );
  assert.equal(child.code, "CORE_STOPPED");
  assert.equal(child.reason, "RESPONSE_TOO_LARGE");
  assert.ok(
    nested.some(
      (event) =>
        event.type === "operation" &&
        event.name === "startup" &&
        event.operationId === child.parentOperationId,
    ),
  );
  diagnostics.record({ type: "socket-error", boundary: "desktop-core", code: "ECONNRESET" });
  const afterFailure = (await diagnostics.collect({ mainRoot, desktopRoot })).runs[0];
  assert.match(afterFailure.incident.incidentId, /^[a-f0-9-]{36}$/);
  assert.equal(
    afterFailure.events.find((event) => event.type === "socket-error").incidentId,
    afterFailure.incident.incidentId,
  );
  assert.ok(afterFailure.incident.events.some((event) => event.type === "resource-sample"));
  assert.ok(afterFailure.incident.events.some((event) => event.type === "socket-error"));
  assert.equal(typeof afterFailure.incident.windowTruncated, "boolean");

  // 切片 3：结构化 renderer-error 仅保留白名单产品帧，绝不放行自由文本、绝对路径或路径穿越；
  // 同时验证无 desktopRoot 时的 collect 与离线 Host panic 合并及 recall 信号检测。
  diagnostics.record({
    type: "renderer-error",
    source: "error-boundary",
    level: "panel",
    scope: "workbench.main",
    errorName: "TypeError",
    code: "CHUNK_LOAD_FAILED",
    frames: [
      { file: "src/App.tsx", line: 42, column: 7, fn: "renderApp" },
      { file: "/var/tmp/private-secret/leak.ts", line: 1, column: 1, fn: "leakFn" },
      { file: "src/../../etc/passwd", line: 1, column: 1 },
    ],
  });
  diagnostics.record({
    type: "unhandled-rejection",
    errorName: "RangeError",
    code: "PRELOAD_ERROR",
  });
  diagnostics.record({
    type: "operation",
    name: "network-policy",
    outcome: "failed",
    code: "ca_cert_invalid",
  });

  const hostRoot = path.join(root, "host-home");
  await fs.mkdir(path.join(hostRoot, "diagnostics", "panics"), { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(hostRoot, "host"), { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(
      hostRoot,
      "diagnostics",
      "panics",
      "0000000000001000-11111111-2222-4333-8444-555555555555.json",
    ),
    JSON.stringify({
      id: "11111111-2222-4333-8444-555555555555",
      timestampMs: 1000,
      role: "host",
      location: "core/host/src/server.rs:88:4",
      frames: [
        { file: "core/host/src/server.rs", line: 88, column: 4, fn: "areal_host::server::run" },
      ],
    }),
    { mode: 0o600 },
  );
  await fs.writeFile(
    path.join(hostRoot, "host", "service-run.json"),
    JSON.stringify({
      active: false,
      managed: true,
      pid: 123,
      acknowledgedStopRequestId: null,
      crashes: [1000],
      crashLoopStopped: false,
      lastExitKind: "unexpectedRestart",
    }),
    { mode: 0o600 },
  );

  const merged = await diagnostics.collect({ mainRoot, hostRoot });
  const mergedJson = JSON.stringify(merged);
  assert.ok(!mergedJson.includes("private-secret"));
  assert.ok(!mergedJson.includes("etc/passwd"));
  const rendererErrEvent = merged.runs[0].events.find((e) => e.type === "renderer-error");
  assert.equal(rendererErrEvent.frames.length, 1);
  assert.equal(rendererErrEvent.frames[0].file, "src/App.tsx");
  assert.ok(merged.runs[0].events.some((e) => e.type === "unhandled-rejection"));
  assert.ok(
    merged.runs[0].events.some(
      (e) => e.type === "operation" && e.name === "network-policy" && e.code === "ca_cert_invalid",
    ),
  );
  assert.equal(merged.host.panics.length, 1);
  assert.equal(merged.host.serviceRun.crashCount, 1);

  const recall = await diagnostics.readPreviousRunRecall({ mainRoot, hostRoot });
  assert.equal(recall.degraded, true);
  assert.ok(recall.reasons.includes("hostPanic"));
  assert.ok(recall.reasons.includes("hostUnexpectedRestart"));
  assert.ok(typeof recall.signalDigest === "string" && recall.signalDigest.length === 16);

  // P1 #2/#4 回归：离线导出忽略非本模块命名文件（如 unrelated.json），且剥离非源码扩展名路径（如 .txt）。
  await fs.writeFile(
    path.join(hostRoot, "diagnostics", "panics", "unrelated.json"),
    JSON.stringify({
      id: "22222222-3333-4444-8555-666666666666",
      timestampMs: 2000,
      role: "host",
      location: "core/customer-notes.txt:1:2",
      frames: [{ file: "core/customer-notes.txt", line: 1, column: 2 }],
    }),
    { mode: 0o600 },
  );
  await fs.writeFile(
    path.join(
      hostRoot,
      "diagnostics",
      "panics",
      "0000000000000002-33333333-4444-4555-8666-777777777777.json",
    ),
    JSON.stringify({
      id: "33333333-4444-4555-8666-777777777777",
      timestampMs: 2001,
      role: "host",
      location: "core/customer-notes.txt:1:2",
      frames: [
        { file: "core/customer-notes.txt", line: 1, column: 2 },
        { file: "core/host/src/server.rs", line: 10, column: 2 },
      ],
    }),
    { mode: 0o600 },
  );
  const panicStrict = await diagnostics.collect({ mainRoot, hostRoot });
  assert.equal(panicStrict.host.panics.length, 2);
  assert.ok(!JSON.stringify(panicStrict.host.panics).includes("unrelated"));
  assert.ok(!JSON.stringify(panicStrict.host.panics).includes("customer-notes.txt"));
  const secondPanic = panicStrict.host.panics.find(
    (p) => p.id === "33333333-4444-4555-8666-777777777777",
  );
  assert.equal(secondPanic.location, undefined);
  assert.equal(secondPanic.frames.length, 1);
  assert.equal(secondPanic.frames[0].file, "core/host/src/server.rs");

  // P2 #6 回归：Host 按 SHA-256(requestId).json 落盘 prepared 回执时，离线采集必须识别为 "prepared" 而非 "unknown"。
  const crypto = require("node:crypto");
  const prepareReqId = "44444444-5555-4666-8777-888888888888";
  const opDigest = crypto.createHash("sha256").update(prepareReqId, "utf8").digest("hex");
  await fs.mkdir(path.join(hostRoot, "host", "operations"), { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(hostRoot, "host", "update.json"),
    JSON.stringify({ prepareRequestId: prepareReqId }),
    { mode: 0o600 },
  );
  await fs.writeFile(
    path.join(hostRoot, "host", "operations", `${opDigest}.json`),
    JSON.stringify({ digest: "x", receipt: { state: "prepared" } }),
    { mode: 0o600 },
  );
  const offlinePrepared = await diagnostics.collect({ mainRoot, hostRoot });
  assert.equal(offlinePrepared.host.updateState, "prepared");

  // P2 #6 回归：Host 不可达且 update.json / stop.json 损坏时，离线导出绝不可误报为 "none"，必须报 "unknown"。
  await fs.writeFile(path.join(hostRoot, "host", "update.json"), "{corrupt-update", {
    mode: 0o600,
  });
  await fs.writeFile(path.join(hostRoot, "host", "stop.json"), "{corrupt-stop", { mode: 0o600 });
  const offlineCorrupt = await diagnostics.collect({ mainRoot, hostRoot });
  assert.equal(offlineCorrupt.host.updateState, "unknown");
  assert.equal(offlineCorrupt.host.stopState, "unknown");
  assert.ok(
    offlineCorrupt.host.checks.some(
      (c) => c.id === "hostReachability" && c.code === "hostUnreachableOfflineFallback",
    ),
  );

  // P2 #6 回归：父目录 host/ 不可访问（EACCES）时，lstat 失败必须报 "unknown" 而非 "none"。
  const hostStateDir = path.join(hostRoot, "host");
  await fs.chmod(hostStateDir, 0o000);
  try {
    const offlineEacces = await diagnostics.collect({ mainRoot, hostRoot });
    assert.equal(offlineEacces.host.updateState, "unknown");
    assert.equal(offlineEacces.host.stopState, "unknown");
  } finally {
    await fs.chmod(hostStateDir, 0o700);
  }

  // P2 #8 回归：模拟离线先到 vs 在线先到两种异步到达顺序，以及数组元素反序，最终合并结果与 signalDigest 完全一致。
  const offlineSigA = {
    degraded: true,
    signalDigest: "aaaa1111bbbb2222",
    reasons: ["hostPanic", "previousMainError"],
  };
  const onlineSigA = {
    shouldPromptRecall: true,
    signalDigest: "cccc3333dddd4444",
    degradedReasons: ["updateStateUnknown", "hostPanic"],
  };
  // 顺序 1：先收到 offline，再收到 online
  let stateOrder1 = diagnostics.mergeRecallSignals(offlineSigA, null);
  assert.deepEqual(stateOrder1.reasons, ["hostPanic", "previousMainError"]);
  stateOrder1 = diagnostics.mergeRecallSignals(offlineSigA, onlineSigA);

  // 顺序 2：先收到 online，再收到 offline（且输入 reasons 排列顺序不同）
  const offlineSigB = { ...offlineSigA, reasons: ["previousMainError", "hostPanic"] };
  const onlineSigB = { ...onlineSigA, degradedReasons: ["hostPanic", "updateStateUnknown"] };
  let stateOrder2 = diagnostics.mergeRecallSignals(null, onlineSigB);
  assert.deepEqual(stateOrder2.reasons, ["hostPanic", "updateStateUnknown"]);
  stateOrder2 = diagnostics.mergeRecallSignals(offlineSigB, onlineSigB);

  assert.deepEqual(stateOrder1, stateOrder2);
  assert.deepEqual(stateOrder1.reasons, ["hostPanic", "previousMainError", "updateStateUnknown"]);
  assert.equal(stateOrder1.signalDigest.length, 16);
});
