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

  diagnostics.record({
    type: "operation",
    name: "updater",
    outcome: "failed",
    code: "LIFECYCLE_BLOCKED",
    blockers: [
      { pid: 32, parent: 1, uid: 0, name: "ShipIt", path: secret },
      { pid: 44, name: secret, uid: secret, parent: -1 },
      { pid: -1, name: "areal" },
    ],
  });
  const merged = await diagnostics.collect({ mainRoot, hostRoot });
  assert.deepEqual(merged.runs[0].events.find((e) => e.name === "updater").blockers, [
    { pid: 32, name: "ShipIt", parent: 1, uid: 0 },
    { pid: 44, name: "other" },
  ]);
  const mergedJson = JSON.stringify(merged);
  assert.ok(!mergedJson.includes(secret));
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

  // P1/P2 #6 回归：Host 按 SHA-256(requestId).json 落盘完整合法回执（含无连字符 32 位 UUID）时，
  // 离线采集必须正确识别；缺字段回执（即使 state=completed）或非法 applyRequestId 绝不能误报为正常或回退旧 prepare。
  const crypto = require("node:crypto");
  const compactPrepareId = "44444444555546668777888888888888";
  const compactOpDigest = crypto
    .createHash("sha256")
    .update(compactPrepareId, "utf8")
    .digest("hex");
  await fs.mkdir(path.join(hostRoot, "host", "operations"), { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(hostRoot, "host", "update.json"),
    JSON.stringify({ prepareRequestId: compactPrepareId }),
    { mode: 0o600 },
  );
  // 1) 缺 requestId/method/action 的损坏回执即使 state=completed 也必须报 "unknown" 而非 "none"。
  await fs.writeFile(
    path.join(hostRoot, "host", "operations", `${compactOpDigest}.json`),
    JSON.stringify({ digest: "x", receipt: { state: "completed" } }),
    { mode: 0o600 },
  );
  const offlineMissingFields = await diagnostics.collect({ mainRoot, hostRoot });
  assert.equal(offlineMissingFields.host.updateState, "unknown");
  assert.ok(
    offlineMissingFields.host.checks.some(
      (c) => c.id === "updatePointer" && c.status === "error" && c.code === "updateStateUnknown",
    ),
  );

  // 2) 合法完整 prepare 回执（无连字符 UUID）必须识别为 "prepared"。
  await fs.writeFile(
    path.join(hostRoot, "host", "operations", `${compactOpDigest}.json`),
    JSON.stringify({
      digest: "x",
      receipt: {
        requestId: compactPrepareId,
        method: "host.update",
        action: "prepare",
        state: "prepared",
      },
    }),
    { mode: 0o600 },
  );
  const offlinePrepared = await diagnostics.collect({ mainRoot, hostRoot });
  assert.equal(offlinePrepared.host.updateState, "prepared");

  // 3) prepare 带连字符、apply 为无连字符 UUID 时，必须读取 apply 回执（pending），绝不回退到旧 prepare。
  const hyphenPrepareId = "44444444-5555-4666-8777-888888888888";
  const compactApplyId = "55555555666647778888999999999999";
  const hyphenPrepDigest = crypto
    .createHash("sha256")
    .update(hyphenPrepareId, "utf8")
    .digest("hex");
  const applyDigest = crypto.createHash("sha256").update(compactApplyId, "utf8").digest("hex");
  await fs.writeFile(
    path.join(hostRoot, "host", "update.json"),
    JSON.stringify({ prepareRequestId: hyphenPrepareId, applyRequestId: compactApplyId }),
    { mode: 0o600 },
  );
  await fs.writeFile(
    path.join(hostRoot, "host", "operations", `${hyphenPrepDigest}.json`),
    JSON.stringify({
      digest: "p",
      receipt: {
        requestId: hyphenPrepareId,
        method: "host.update",
        action: "prepare",
        state: "prepared",
      },
    }),
    { mode: 0o600 },
  );
  await fs.writeFile(
    path.join(hostRoot, "host", "operations", `${applyDigest}.json`),
    JSON.stringify({
      digest: "a",
      receipt: {
        requestId: compactApplyId,
        method: "host.update",
        action: "apply",
        state: "acceptedPending",
      },
    }),
    { mode: 0o600 },
  );
  const offlineApplyCompact = await diagnostics.collect({ mainRoot, hostRoot });
  assert.equal(offlineApplyCompact.host.updateState, "pending");

  // 4) 大写 URN:UUID: 前缀会被 Rust uuid 1.22.0 拒绝：即使 apply 回执仍合法，离线采集也必须返回 "unknown"。
  await fs.writeFile(
    path.join(hostRoot, "host", "update.json"),
    JSON.stringify({
      prepareRequestId: `URN:UUID:${hyphenPrepareId}`,
      applyRequestId: compactApplyId,
    }),
    { mode: 0o600 },
  );
  const offlineUppercaseUrn = await diagnostics.collect({ mainRoot, hostRoot });
  assert.equal(offlineUppercaseUrn.host.updateState, "unknown");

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

  // P2 #8 回归：通过 Main 同款 createRecallCoordinator + 两个可控 Promise 分别以相反异步顺序完成，
  // 断言两次发布的中间态与第二次发布最终态均不互相覆盖，且最终 reasons 与 signalDigest 完全一致。
  const runAsyncOrder = async (firstToResolve) => {
    /** @type {Array<{degraded:boolean,signalDigest?:string,reasons:string[]}>} */
    const published = [];
    const coordinator = diagnostics.createRecallCoordinator({
      onChange: (state) => published.push(state),
    });
    let resolveOffline;
    let resolveOnline;
    const offlinePromise = new Promise((resolve) => {
      resolveOffline = resolve;
    });
    const onlinePromise = new Promise((resolve) => {
      resolveOnline = resolve;
    });
    const p1 = offlinePromise.then((sig) => coordinator.setOffline(sig));
    const p2 = onlinePromise.then((sum) => coordinator.setOnline(sum));

    const offlinePayload = {
      degraded: true,
      signalDigest: "aaaa1111bbbb2222",
      reasons:
        firstToResolve === "offline"
          ? ["hostPanic", "previousMainError"]
          : ["previousMainError", "hostPanic"],
    };
    const onlinePayload = {
      shouldPromptRecall: true,
      signalDigest: "cccc3333dddd4444",
      degradedReasons:
        firstToResolve === "offline"
          ? ["updateStateUnknown", "hostPanic"]
          : ["hostPanic", "updateStateUnknown"],
    };
    if (firstToResolve === "offline") {
      resolveOffline(offlinePayload);
      await p1;
      resolveOnline(onlinePayload);
      await p2;
    } else {
      resolveOnline(onlinePayload);
      await p2;
      resolveOffline(offlinePayload);
      await p1;
    }
    return published;
  };
  const pubOfflineFirst = await runAsyncOrder("offline");
  const pubOnlineFirst = await runAsyncOrder("online");
  assert.equal(pubOfflineFirst.length, 2);
  assert.equal(pubOnlineFirst.length, 2);
  assert.deepEqual(pubOfflineFirst[0].reasons, ["hostPanic", "previousMainError"]);
  assert.deepEqual(pubOnlineFirst[0].reasons, ["hostPanic", "updateStateUnknown"]);
  assert.deepEqual(pubOfflineFirst[1], pubOnlineFirst[1]);
  assert.deepEqual(pubOfflineFirst[1].reasons, [
    "hostPanic",
    "previousMainError",
    "updateStateUnknown",
  ]);
  assert.equal(pubOfflineFirst[1].signalDigest.length, 16);
});

test("diagnostics offline collector isHostUuid matches shared Rust contract vectors", async () => {
  const vectorsPath = path.resolve(
    __dirname,
    "..",
    "..",
    "..",
    "schemas",
    "host-uuid-contract-vectors.json",
  );
  const { vectors } = JSON.parse(await fs.readFile(vectorsPath, "utf8"));
  assert.ok(Array.isArray(vectors) && vectors.length > 0);
  for (const vector of vectors) {
    assert.equal(
      diagnostics.isHostUuid(vector.input),
      vector.valid,
      `diagnostics.isHostUuid mismatch for ${vector.name} (${vector.input})`,
    );
  }
});

test("Main samples lag only for visible workbenches or active diagnostics collections", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "diagnostics-lag-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const monitors = () =>
    process.report
      .getReport()
      .libuv.filter((handle) => handle.type === "timer" && handle.is_active && handle.repeat === 10)
      .length;
  diagnostics.start({ role: "main", root, version: "1.2.3" });
  assert.equal(monitors(), 0);
  diagnostics.setWorkbenchVisible(true);
  diagnostics.setWorkbenchVisible(true);
  assert.equal(monitors(), 1);
  diagnostics.setWorkbenchVisible(false);
  assert.equal(monitors(), 0);
  const pending = diagnostics.collect({ mainRoot: root });
  const other = diagnostics.collect({ mainRoot: root });
  assert.equal(monitors(), 1);
  diagnostics.setWorkbenchVisible(true);
  await Promise.all([pending, other]);
  assert.equal(monitors(), 1);
  diagnostics.setWorkbenchVisible(false);
  assert.equal(monitors(), 0);
  await assert.rejects(diagnostics.collect(null));
  assert.equal(monitors(), 0);
});

function freshRecorder() {
  // 录制器只初始化一次，单独加载以隔离每个测试的输出目录。
  const id = require.resolve("@areal/workbench/node/diagnostics");
  const cached = require.cache[id];
  delete require.cache[id];
  const recorder = require(id);
  require.cache[id] = cached;
  return recorder;
}

test("blocked updater and quit events fit the NDJSON line limit with full-width IDs", async (t) => {
  const mainRoot = await fs.mkdtemp(path.join(os.tmpdir(), "diagnostics-blockers-"));
  t.after(() => fs.rm(mainRoot, { recursive: true, force: true }));
  const recorder = freshRecorder();
  recorder.start({ role: "main", root: mainRoot, version: "1.2.3" });
  const blockers = Array.from({ length: 10 }, (_, i) => ({
    pid: 0x7fffffff - i,
    parent: 0x7fffffff - 10,
    uid: 0xffffffff,
    name: "AReaL Harness GUI",
  }));
  const failure = { code: "LIFECYCLE_BLOCKED", blockers };
  await recorder.withOperation("updater", {}, async () => {
    recorder.record({ type: "operation", name: "updater", outcome: "failed", ...failure });
    recorder.record({
      type: "quit-stage",
      stage: "failed",
      attempt: Number.MAX_SAFE_INTEGER,
      elapsedMs: Number.MAX_SAFE_INTEGER,
      ...failure,
    });
  });
  const [run] = (await recorder.collect({ mainRoot })).runs;
  assert.equal(run.health.invalidEvents, 0);
  const log = await fs.readFile(path.join(mainRoot, run.header.runId, "events-0.ndjson"), "utf8");
  const types = [];
  for (const line of log.match(/.+\n/g)) {
    const event = JSON.parse(line);
    if (event.code !== failure.code) continue;
    types.push(event.type);
    assert.ok(Buffer.byteLength(line) <= 1024);
    assert.ok(event.operationId && event.incidentId);
    assert.deepEqual(event.blockers, blockers.slice(0, 6));
  }
  assert.deepEqual(types, ["operation", "quit-stage"]);
});

test("Main lag samples exclude the hidden interval after resuming", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "diagnostics-resume-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const recorder = freshRecorder();
  // 仅推进分钟采样器，保留原生直方图的真实时钟。
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { setTimeout: delay } = require("node:timers/promises");
  recorder.start({ role: "main", root, version: "1.2.3" });
  recorder.setWorkbenchVisible(true);
  await delay(45);
  recorder.setWorkbenchVisible(false);
  await delay(200);
  recorder.setWorkbenchVisible(true);
  await delay(45);
  // 已启用时开始采集不应清空已获得的样本。
  const capture = recorder.collect({ mainRoot: root });
  t.mock.timers.tick(60000);
  await capture;
  recorder.setWorkbenchVisible(false);
  const report = await recorder.collect({ mainRoot: root });
  const sample = report.runs[0].events.findLast((event) => event.type === "resource-sample");
  assert.ok(sample.eventLoopSamples > 0);
  assert.ok(sample.eventLoopMaxMs < 150, `max delay was ${sample.eventLoopMaxMs} ms`);
  assert.ok(sample.eventLoopP99Ms < 150, `p99 delay was ${sample.eventLoopP99Ms} ms`);
});
