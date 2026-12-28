import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storedThreadReader } from "./support/smoke-projects.mts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  migrationSelection,
  runMigration,
  migrationRequest,
  migrationToolState,
  migrationPreviewMode,
} from "./migration-scenarios.mjs";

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

const guidance = "AReaL runtime context (not a user request):\nbrowser_v1";

test("migration matches the second user turn before browser guidance and keeps tool boundaries", () => {
  const msgs = [
    { role: "user", content: "检查当前项目" },
    { role: "tool", content: "previous result" },
    { role: "user", content: [{ type: "text", text: "启动子任务" }, { type: "image_url" }] },
    { role: "user", content: guidance },
  ];
  const request = { last: 2, text: "启动子任务" };
  assert.deepEqual(migrationRequest(msgs), request);
  assert.equal(migrationToolState(msgs, request.last), "none");
  msgs.push({ role: "tool", content: "spawned" }, { role: "user", content: guidance });
  assert.deepEqual(migrationRequest(msgs), request);
  assert.equal(migrationToolState(msgs, request.last), "pending");
  msgs.push(
    { role: "assistant", content: "父任务已完成。" },
    {
      role: "user",
      content: "AReaL runtime context (not a user request):\nSettled child Agent results",
    },
  );
  assert.deepEqual(migrationRequest(msgs), request);
  assert.equal(migrationToolState(msgs, request.last), "answered");
});

test("migration ignores multipart guidance but preserves quoted context in user text", () => {
  const context = { role: "user", content: [{ type: "text", text: guidance }] };
  assert.deepEqual(migrationRequest([context]), { last: -1, text: "" });
  const text = "Explain " + guidance;
  assert.deepEqual(migrationRequest([{ role: "user", content: text }, context]), { last: 0, text });
});

async function previewFixture(t, bundled = false) {
  const root = await mkdtemp(join(tmpdir(), "migration-preview-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "areal-core"));
  if (bundled) await mkdir(join(root, "areal-browser"));
  return async (build, core) => {
    await writeFile(join(root, "desktop-build.json"), JSON.stringify(build));
    await writeFile(join(root, "areal-core/manifest.json"), JSON.stringify(core));
    return migrationPreviewMode(root);
  };
}

const external = { browserRuntimeMode: "external" };
const local = { profile: "release-local" };
const digest = "a".repeat(64);
const pinned = { ...external, browserRuntime: { descriptorSha256: digest } };

test("slim local apps without signed media expect the unsupported preview", async (t) => {
  const preview = await previewFixture(t);
  assert.equal(await preview(external, local), "unavailable");
  assert.equal(await preview(external, { profile: "debug" }), "unavailable");
});

test("migration rejects missing release pins, partial contracts and mismatched browser resources", async (t) => {
  const preview = await previewFixture(t);
  const core = { profile: "release", browserRuntimeDescriptorSha256: digest };
  assert.equal(await preview(pinned, core), "external");
  await assert.rejects(preview(external, { profile: "release" }), assert.AssertionError);
  await assert.rejects(
    preview(external, { ...local, browserRuntimeDescriptorSha256: digest }),
    assert.AssertionError,
  );
  await assert.rejects(preview({ ...external, browserRuntime: {} }, local), assert.AssertionError);
  await assert.rejects(
    preview(
      { ...external, browserRuntime: { descriptorSha256: "bad" } },
      { ...local, browserRuntimeDescriptorSha256: "bad" },
    ),
    assert.AssertionError,
  );
  await assert.rejects(preview(pinned, local), assert.AssertionError);
  await assert.rejects(
    preview(pinned, { ...core, browserRuntimeDescriptorSha256: "b".repeat(64) }),
    assert.AssertionError,
  );
  await assert.rejects(preview({ browserRuntimeMode: "bundled" }, local), assert.AssertionError);
});

test("bundled preview needs the matching mode and no external runtime", async (t) => {
  const preview = await previewFixture(t, true);
  assert.equal(await preview({ browserRuntimeMode: "bundled" }, local), "bundled");
  await assert.rejects(preview(external, local), assert.AssertionError);
  await assert.rejects(
    preview({ ...pinned, browserRuntimeMode: "bundled" }, local),
    assert.AssertionError,
  );
});
