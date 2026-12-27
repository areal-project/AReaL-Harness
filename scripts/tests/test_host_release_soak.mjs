import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import test from "node:test";
import { inventory, checkSeries, lockFree } from "../host-release-soak.mjs";

const rows = [
  { pid: 10, parent: 1, role: "Host", fd: 9, rss: 1024 },
  { pid: 11, parent: 10, role: "Core", fd: 8, rss: 1024 },
  { pid: 12, parent: 10, role: "Runtime", fd: 7, rss: 1024 },
];
const limits = { warmup: 1, growth: 10, ceiling: 10 };

test("inventory rejects absent roles, zombies and reparented children", () => {
  assert.deepEqual(inventory(rows, 10, []), rows);
  assert.throws(() => inventory(rows.slice(0, 2), 10, []), /Runtime/);
  const replacement = rows.with(2, { ...rows[2], pid: 15 });
  assert.throws(() => inventory(replacement, 10, rows), /missing Runtime sample/);
  for (const patch of [{ state: "Z+" }, { parent: 1 }]) {
    const changed = rows.with(2, { ...rows[2], ...patch });
    assert.throws(() => inventory(changed, 10, rows), /zombie|orphan/);
  }
});

test("missing and nonfinite metrics fail even in warmup, budgets apply after it", () => {
  const check = (patch, round = 3) => {
    const baseline = new Map();
    checkSeries(rows, baseline, 2, limits);
    checkSeries(rows.with(1, { ...rows[1], ...patch }), baseline, round, limits);
  };
  check({ fd: 10, rss: 1034 });
  for (const key of ["rss", "fd"]) {
    for (const value of [undefined, NaN, 0, Infinity]) {
      assert.throws(() => check({ [key]: value }, 1), /sample/);
    }
  }
  assert.throws(() => check({ fd: 11 }), /FD/);
  assert.throws(() => check({ rss: 1035 }), /RSS/);
});

test("a real held host.lock prevents release proof", async () => {
  const dir = mkdtempSync("/tmp/lock-");
  const path = dir + "/host.lock";
  const child = spawn("python3", [
    "-c",
    `
import fcntl, sys
f = open(sys.argv[1], "w")
fcntl.flock(f, fcntl.LOCK_EX)
print("held", flush=True)
sys.stdin.read()`,
    path,
  ]);
  const done = once(child, "exit");
  try {
    await Promise.race([once(child.stdout, "data"), done]);
    assert.equal(lockFree(path), false);
  } finally {
    child.stdin.end();
    await done;
    assert.equal(lockFree(path), true);
    rmSync(dir, { recursive: true });
  }
});
