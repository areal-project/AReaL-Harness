import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  assertApplicationStopped,
  closeRecordedSmokeApplication,
  closeSmokeApplication,
  makeFixtureDirectoriesWritable,
  readHostOperations,
  stopAndAssertFixtureHost,
} from "./application-cleanup.mjs";

function createHostDb(serviceHome, rows) {
  const dbPath = join(serviceHome, "host", "host.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE host_journal(
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        payload BLOB NOT NULL,
        modified INTEGER NOT NULL,
        principal_id TEXT,
        command_id TEXT,
        payload_digest TEXT,
        PRIMARY KEY(kind, name),
        UNIQUE(principal_id, command_id)
      ) STRICT;
    `);
    const insert = db.prepare(
      "INSERT INTO host_journal(kind, name, payload, modified) VALUES(?, ?, ?, ?)",
    );
    for (const [index, row] of rows.entries()) {
      const bytes = Buffer.isBuffer(row.payload)
        ? row.payload
        : Buffer.from(
            typeof row.payload === "string" ? row.payload : JSON.stringify(row.payload),
            "utf8",
          );
      insert.run(row.kind, row.name, bytes, row.modified ?? index + 1);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

test("readHostOperations reads kind='operations' records from SQLite host/host.db sorted by name", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "areal-host-ops-db-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "host", "operations"), { recursive: true });
  // Legacy on-disk files are ignored once host.db exists (matching core/host/src/records.rs).
  await writeFile(
    join(home, "host", "operations", "legacy.json"),
    JSON.stringify({ receipt: { requestId: "legacy-ignored" } }),
  );
  createHostDb(home, [
    {
      kind: "operations",
      name: "b-stop.json",
      payload: {
        digest: "d2",
        receipt: {
          requestId: "22222222-2222-4222-8222-222222222222",
          hostId: "host-1",
          generation: "gen-1",
          state: "completed",
          strategy: "ifIdle",
          projects: [],
        },
        evidence: {
          cleanExit: {
            hostId: "host-1",
            generation: "gen-1",
            requestId: "22222222-2222-4222-8222-222222222222",
          },
        },
      },
    },
    {
      kind: "operations",
      name: "a-release.json",
      payload: {
        digest: "d1",
        receipt: {
          requestId: "11111111-1111-4111-8111-111111111111",
          hostId: "host-1",
          generation: "gen-1",
          method: "host.release",
          state: "completed",
        },
      },
    },
    {
      kind: "journals/records",
      name: "project.json",
      payload: { projectId: "workbench-1", snapshot: {} },
    },
    {
      kind: "command",
      name: "workbench-1/cmd-1",
      payload: Buffer.alloc(0),
    },
  ]);

  const records = await readHostOperations(home);
  assert.deepEqual(
    records.map((entry) => entry.name),
    ["a-release.json", "b-stop.json"],
  );
  assert.equal(records[0].receipt.method, "host.release");
  assert.equal(records[0].receipt.requestId, "11111111-1111-4111-8111-111111111111");
  assert.equal(records[1].receipt.strategy, "ifIdle");
  assert.deepEqual(records[1].evidence.cleanExit, {
    hostId: "host-1",
    generation: "gen-1",
    requestId: "22222222-2222-4222-8222-222222222222",
  });
});

test("readHostOperations falls back to legacy host/operations/*.json when host.db is absent", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "areal-host-ops-legacy-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, "host", "operations");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "02-stop.json"),
    JSON.stringify({ receipt: { requestId: "req-2", state: "completed" } }),
  );
  await writeFile(
    join(dir, "01-pending.json"),
    JSON.stringify({ receipt: { requestId: "req-1", state: "acceptedPending" } }),
  );
  await writeFile(join(dir, "ignore.tmp"), "not json");

  const records = await readHostOperations(home);
  assert.deepEqual(
    records.map((entry) => [entry.name, entry.receipt.requestId, entry.receipt.state]),
    [
      ["01-pending.json", "req-1", "acceptedPending"],
      ["02-stop.json", "req-2", "completed"],
    ],
  );
});

test("readHostOperations returns [] cleanly when neither host.db nor host/operations exists", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "areal-host-ops-empty-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  assert.deepEqual(await readHostOperations(home), []);
  assert.deepEqual(await readHostOperations(join(home, "nonexistent")), []);
});

test("readHostOperations reports corrupt JSON or non-object payloads from host.db and legacy files", async (t) => {
  const dbCorruptHome = await mkdtemp(join(tmpdir(), "areal-host-ops-corrupt-db-"));
  t.after(() => rm(dbCorruptHome, { recursive: true, force: true }));
  await mkdir(join(dbCorruptHome, "host"), { recursive: true });
  createHostDb(dbCorruptHome, [
    { kind: "operations", name: "corrupt-db.json", payload: "{broken-json" },
  ]);
  await assert.rejects(
    () => readHostOperations(dbCorruptHome),
    /Invalid Host operation record corrupt-db\.json:/,
  );

  const dbArrayHome = await mkdtemp(join(tmpdir(), "areal-host-ops-array-db-"));
  t.after(() => rm(dbArrayHome, { recursive: true, force: true }));
  await mkdir(join(dbArrayHome, "host"), { recursive: true });
  createHostDb(dbArrayHome, [{ kind: "operations", name: "array-db.json", payload: "[]" }]);
  await assert.rejects(
    () => readHostOperations(dbArrayHome),
    /Invalid Host operation record array-db\.json: expected JSON object/,
  );

  const legacyCorruptHome = await mkdtemp(join(tmpdir(), "areal-host-ops-corrupt-legacy-"));
  t.after(() => rm(legacyCorruptHome, { recursive: true, force: true }));
  const dir = join(legacyCorruptHome, "host", "operations");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "corrupt-legacy.json"), "{not-valid");
  await assert.rejects(
    () => readHostOperations(legacyCorruptHome),
    /Invalid Host operation record corrupt-legacy\.json:/,
  );
});

test("cleanup removes immutable fixture directories without traversing symlinks", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "areal-fixture-permissions-"));
  const fixture = join(home, "fixture");
  const skills = join(fixture, "builtin-skills");
  const sibling = join(home, "sibling");
  await mkdir(skills, { recursive: true });
  await mkdir(sibling, { mode: 0o500 });
  t.after(async () => {
    await makeFixtureDirectoriesWritable(home);
    await rm(home, { recursive: true, force: true });
  });
  await writeFile(join(skills, "fixture.txt"), "fixture");
  await chmod(skills, 0o500);
  await symlink(sibling, join(fixture, "link"));
  await makeFixtureDirectoriesWritable(fixture);
  await rm(fixture, { recursive: true });
  assert.equal((await stat(sibling)).mode & 0o777, 0o500);
});

test("cleanup tolerates EPERM when chmod is unnecessary or blocked, while preserving traversal failures", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "areal-fixture-chmod-"));
  const fixture = join(home, "fixture");
  await mkdir(fixture);
  t.after(() => rm(home, { recursive: true, force: true }));

  let chmodCalls = 0;
  await makeFixtureDirectoriesWritable(home, {
    chmodDirectory: async () => {
      chmodCalls++;
      const error = new Error("macOS denied redundant chmod");
      error.code = "EPERM";
      throw error;
    },
  });
  assert.equal(chmodCalls, 0, "already-0700 directories avoid redundant chmod");

  await chmod(fixture, 0o500);
  await makeFixtureDirectoriesWritable(home, {
    chmodDirectory: async () => {
      chmodCalls++;
      const error = new Error("macOS denied chmod");
      error.code = "EPERM";
      throw error;
    },
  });
  assert.equal(chmodCalls, 1, "blocked chmod is tolerated for best-effort cleanup");

  const missing = join(home, "missing");
  await assert.rejects(makeFixtureDirectoriesWritable(missing), /ENOENT/);
});

test("GUI exit without a Host receipt cannot prove fixture cleanup", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "areal-no-host-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(
    stopAndAssertFixtureHost("unused", { AREAL_HARNESS_SERVICE_HOME: home }, home, null),
    /original fixture Host stop is confirmed/,
  );
});

test("cleanup observes the owned child exit while Playwright close is pending", async (t) => {
  const child = spawn(process.execPath, ["-e", "process.on('message', () => process.exit(0))"], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  await closeSmokeApplication(
    {
      process: () => child,
      close: () => {
        child.send("quit");
        return new Promise(() => {});
      },
    },
    2000,
  );
  assert.equal(child.exitCode, 0);
  assert.equal(child.signalCode, null);
});

for (const exit of ["nonzero", "signal"]) {
  test(`cleanup rejects an owned child exit by ${exit}`, async (t) => {
    const child = spawn(process.execPath, ["-e", "process.on('message', () => process.exit(7))"], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });
    await assert.rejects(
      closeSmokeApplication(
        {
          process: () => child,
          close: () => {
            if (exit === "signal") child.kill("SIGTERM");
            else child.send("quit");
            return new Promise(() => {});
          },
        },
        2000,
      ),
      /Electron.*exit/,
    );
  });
}

test("recorded cleanup starts native quit before a blocked recorder drain", async () => {
  const child = new EventEmitter();
  child.exitCode = child.signalCode = null;
  child.kill = (signal) => {
    child.signalCode = signal;
    queueMicrotask(() => child.emit("exit", null, signal));
  };
  const events = [];
  let releaseDrain;
  const nativeQuitStarted = new Promise((resolve) => {
    releaseDrain = resolve;
  });
  await closeRecordedSmokeApplication(
    {
      process: () => child,
      evaluate: (callback) =>
        callback({
          app: {
            quit() {
              events.push("native-quit");
              releaseDrain();
            },
          },
        }),
      close: async () => {
        events.push("recorder-drain");
        // 录像前置等待只有收到 native quit 后才释放，确定性地暴露串行关闭死锁。
        await nativeQuitStarted;
        events.push("recorder-finished");
        child.exitCode = 0;
        child.emit("exit", 0, null);
      },
    },
    250,
    async () => {
      events.push("prepare");
    },
  );
  assert.deepEqual(events, ["prepare", "native-quit", "recorder-drain", "recorder-finished"]);
  assert.equal(child.signalCode, null);
});

test("recorded cleanup preserves its deadline when native quit never completes", async () => {
  const child = new EventEmitter();
  child.exitCode = child.signalCode = null;
  let killed = 0;
  child.kill = (signal) => {
    killed++;
    child.signalCode = signal;
    queueMicrotask(() => child.emit("exit", null, signal));
  };
  await assert.rejects(
    closeRecordedSmokeApplication(
      {
        process: () => child,
        evaluate: (callback) => callback({ app: { quit() {} } }),
        close: () => new Promise(() => {}),
      },
      250,
    ),
    /Electron cleanup timed out after 250ms/,
  );
  assert.equal(killed, 1);
  assert.equal(child.signalCode, "SIGKILL");
});

test("failed native cleanup reaps its owned Electron child and preserves the failure", async () => {
  const child = new EventEmitter();
  child.exitCode = child.signalCode = null;
  const signals = [];
  child.kill = (signal) => {
    signals.push(signal);
    child.signalCode = signal;
    queueMicrotask(() => child.emit("exit", null, signal));
  };
  const original = Error("owned Electron process exits");
  await assert.rejects(
    closeSmokeApplication({
      process: () => child,
      close: async () => {
        throw original;
      },
    }),
    (error) => error === original,
  );
  assert.deepEqual(signals, ["SIGKILL"]);
});

test(
  "cleanup inventory uses the native launcher without blocking the fixture server",
  { skip: process.platform === "win32", timeout: 5000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "areal-cleanup-test-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const host = spawn(process.execPath, ["-e", "process.on('message', () => process.exit(0))"], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    t.after(() => {
      if (host.exitCode === null && host.signalCode === null) host.kill("SIGKILL");
    });
    let calls = 0;
    const server = createServer((_request, response) => {
      calls++;
      if (calls === 2) host.send("exit");
      response.end(JSON.stringify([{ state: "stopped", hostPid: null, corePid: null }]));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const binary = join(root, "inventory");
    await writeFile(
      binary,
      `#!/usr/bin/python3
import os,sys,urllib.request
assert sys.argv[1:]==['service','list','--json']
with urllib.request.urlopen(os.environ['AREAL_CLEANUP_TEST_URL'],timeout=2) as response:
    print(response.read().decode())
`,
    );
    await chmod(binary, 0o700);
    await assertApplicationStopped(
      binary,
      {
        ...process.env,
        AREAL_CLEANUP_TEST_URL: `http://127.0.0.1:${server.address().port}/inventory`,
        NO_PROXY: [process.env.NO_PROXY, "127.0.0.1"].filter(Boolean).join(","),
        no_proxy: [process.env.no_proxy, "127.0.0.1"].filter(Boolean).join(","),
      },
      { hostPid: host.pid },
    );
    assert.ok(calls > 1, "cleanup waits for the original Host process to exit");
  },
);
