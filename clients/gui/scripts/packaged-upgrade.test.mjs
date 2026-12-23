import assert from "node:assert/strict";
import test from "node:test";
import {
  proveUpgradeStop,
  requestUpgradeStop,
  installCandidate,
  checkUpgrade,
  checkPair,
} from "./packaged-upgrade-smoke.mjs";

const a = {
  bundleId: "org.areal.harness.gui",
  artifactSha: "a".repeat(64),
  candidateRevision: "c".repeat(40),
  executable: "/A.app/Contents/MacOS/gui",
  version: "1.0.0",
  signatureVerified: true,
  signing: "ad-hoc",
  buildVersion: 1,
};
const b = { ...a, executable: "/B.app/Contents/MacOS/gui", artifactSha: "b".repeat(64) };
test("rejects incompatible or identical input before mutation", () => {
  for (const old of [
    { ...a, buildVersion: 0 },
    { ...a, signatureVerified: false },
    { ...a, candidateRevision: "abc" },
    b,
  ])
    assert.throws(() => checkPair(old, b));
  checkPair(a, b);
});
test("only an idle, observed original generation can swap, with rollback before B starts", async () => {
  const moves = [];
  const exchange = async (from, to) => {
    moves.push([from, to]);
  };
  const args = {
    slot: "slot",
    next: "next",
    exchange,
    verify: async () => {
      throw Error("wrong bytes");
    },
    original: { generation: "g", pid: 10 },
    current: { generation: "g", pid: 10 },
    activity: {
      complete: true,
      projects: [{ state: "observed", idleAllowed: true, activeTurns: 0 }],
      totalActiveTasks: 0,
    },
  };
  for (const patch of [
    { current: { pid: 11, generation: "g" } },
    { activity: { ...args.activity, complete: false } },
    { activity: { ...args.activity, totalActiveTasks: 1 } },
    {
      activity: {
        ...args.activity,
        projects: [{ state: "observed", activeTurns: 1, idleAllowed: true }],
      },
    },
  ])
    await assert.rejects(installCandidate({ ...args, ...patch }));
  assert.deepEqual(moves, []);
  await assert.rejects(installCandidate(args), /wrong bytes/);
  assert.deepEqual(moves, [
    ["slot", "next"],
    ["slot", "next"],
  ]);
  moves.length = 0;
  await installCandidate({ ...args, verify: async (path) => assert.equal(path, "slot") });
  assert.deepEqual(moves, [["slot", "next"]]);
});
test("rejects single-instance forwarding, absent frames, late monitoring and cleanup-only success", () => {
  const events = [
    "oldBusy",
    "oldIdle",
    "replaced",
    "newReady",
    "newLazy",
    "reconnected",
    "restart",
  ];
  const report = {
    schemaVersion: 1,
    item: "upgrade-and-recovery",
    artifactSha: b.artifactSha,
    candidateRevision: b.candidateRevision,
    original: {
      turnId: "one",
      threadId: "two",
      taskId: "three",
      paused: true,
      modelRequests: 1,
      taskNotifications: false,
    },
    identity: b,
    oldIdentity: a,
    timeline: events.map((event, ms) => ({ event, ms })),
    frames: Object.fromEntries(
      events.map((x) => [x, { path: x + ".png", sha256: "a".repeat(64) }]),
    ),
    checks: {
      originalTurn: true,
      settings: true,
      pausedTask: true,
      samePath: true,
      sameHostOnReopen: true,
      reconnected: true,
    },
    stops: [1, 2, 3].map((i) => ({
      pid: i + 10,
      hostPid: i + 100,
      generation: String(i),
      stopRequestId: String(i),
      lockReleased: true,
      receipt: { requestId: String(i), generation: String(i), state: "completed" },
    })),
    documents: [1, 2, 3, 4].map(() => ({
      main: true,
      chunks: 2,
      frames: 3,
      errors: [],
      blankFrames: 0,
    })),
    terminal: { state: "completed", survivors: [] },
  };
  report.launches = report.stops.map(({ pid, hostPid, generation }, i) => ({
    pid,
    hostPid,
    generation,
    path: "/slot.app/Contents/MacOS/gui",
    artifactSha: (i ? b : a).artifactSha,
  }));
  report.replacement = {
    appPid: 11,
    hostPid: 101,
    generation: "1",
    originalStopHeld: true,
    oldScripts: 1,
    oldStyles: 1,
  };
  checkUpgrade(report);
  for (const patch of [
    { original: {} },
    { replacement: {} },
    { artifactSha: a.artifactSha },
    { launches: [] },
    { launches: report.launches.map((l) => ({ ...l, artifactSha: a.artifactSha })) },
    { frames: {} },
    { documents: [] },
    { timeline: [] },
    { checks: {} },
    { stops: [report.stops[0], ...report.stops.slice(0, 2)] },
    { terminal: { state: "completed", survivors: [19] } },
  ])
    assert.throws(() => checkUpgrade({ ...report, ...patch }));
});

test("upgrade explicitly confirms Host stop instead of releasing only the desktop", async () => {
  const dialog = { showMessageBox: async () => ({ response: 0 }) };
  let confirmation;
  const stop = {
    enabled: true,
    click() {
      confirmation = dialog.showMessageBox();
    },
  };
  requestUpgradeStop({
    app: { quit: () => assert.fail("ordinary quit cannot prove an explicit Host stop") },
    Menu: {
      getApplicationMenu: () => ({
        getMenuItemById: (id) => (id === "host-stop-and-quit" ? stop : null),
      }),
    },
    dialog,
  });
  assert.equal((await confirmation)?.response, 1);
});

test("only a completed original stop can proceed to clean exit and lease proof", async () => {
  const reference = { hostId: "host", generation: "old", requestId: "req", strategy: "cancel" };
  const receipt = { ...reference, state: "completed" };
  const events = [];
  const prove = (result) =>
    proveUpgradeStop("binary", reference, {
      async readOfflineHostReceipt(binary, target) {
        assert.equal(target, reference);
        events.push("receipt");
        return result;
      },
      async waitReleased(binary, target) {
        assert.equal(target, reference);
        events.push("released");
      },
    });
  for (const invalid of [
    undefined,
    ...Object.keys(receipt).map((key) => ({ ...receipt, [key]: "other" })),
  ]) {
    await assert.rejects(prove(invalid), assert.AssertionError);
    assert.deepEqual(events.splice(0), ["receipt"]);
  }
  assert.equal(await prove(receipt), receipt);
  assert.deepEqual(events, ["receipt", "released"]);
});
