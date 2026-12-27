import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storedThreadReader } from "./support/smoke-projects.mts";
import assert from "node:assert/strict";
import test from "node:test";
import { migrationSelection, runMigration } from "./migration-scenarios.mjs";

const plans = {
  resources: ["resources", "background", "restoreChildren"],
  turns: ["turns"],
  workspace: ["workspace"],
  recovery: ["background", "recovery"],
};
const aggregate = ["resources", "turns", "workspace", "background", "restoreChildren", "recovery"];

async function exercise(selection, expected) {
  const calls = [];
  const timed = [];
  const children = {},
    background = {};
  await runMigration(
    selection,
    Object.fromEntries(
      aggregate.map((name) => [
        name,
        async (...args) => {
          calls.push(name);
          if (name === "resources") return children;
          if (name === "background") return background;
          if (name === "restoreChildren") {
            assert.equal(args[0], children);
            assert.equal(args[1], background);
          }
          if (name === "recovery") assert.equal(args[0], background);
        },
      ]),
    ),
    (name, started) => {
      assert.ok(started <= performance.now());
      timed.push(name);
    },
  );
  assert.deepEqual(timed, expected);
  assert.deepEqual(calls, expected);
}

test("aggregate keeps the original shared session order and resource-only boundary", async () => {
  await exercise(migrationSelection([]), aggregate);
  await exercise(migrationSelection([], true), ["resources"]);
  assert.deepEqual(new Set(Object.values(plans).flat()), new Set(aggregate));
});

for (const [name, expected] of Object.entries(plans)) {
  test(`isolated migration scenario ${name}`, async () => {
    assert.equal(migrationSelection(["--scenario=" + name]), name);
    await exercise(migrationSelection(["--scenario", name]), expected);
  });
}

test("invalid or mixed selections fail before startup", () => {
  for (const args of [
    ["--scenario"],
    ["--scenario=unknown"],
    ["--scenario=turns", "--terminal-rust"],
    ["--scenario=turns", "--scenario=recovery"],
  ])
    assert.throws(() => migrationSelection(args), /--scenario|--terminal-rust/);
  assert.throws(
    () => migrationSelection(["--scenario=workspace"], true),
    /--scenario|--terminal-rust/,
  );
});

test("an aggregate failure prevents later stages from passing", async () => {
  await assert.rejects(
    runMigration("all", {
      resources: async () => {
        throw new Error("child failed");
      },
    }),
    /child failed/,
  );
});

test("migration reads the original thread only from its Host registration", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "migration-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const dataDir = join(root, "services/projects", "a".repeat(64), "state");
  await mkdir(dataDir, { recursive: true });
  const project = { projectId: "p", workspace, dataDir };
  const registrations = [{ ...project, projectId: "other", dataDir: root }, project];
  const read = storedThreadReader(registrations, "p", workspace, "t");
  const path = join(dataDir, "t.json");
  await writeFile(path, JSON.stringify({ thread: { id: "t" } }));
  assert.equal((await read()).thread.id, "t");
  await writeFile(path, JSON.stringify({ thread: { id: "other" } }));
  await assert.rejects(read, /thread ID/);
  for (const rows of [[], [project, project], [{ ...project, workspace: root }]])
    assert.throws(() => storedThreadReader(rows, "p", workspace, "t"));
});
