import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
  mkdir,
  rename,
  cp,
  lstat,
  realpath,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stopAndAssertFixtureHost } from "./application-cleanup.mjs";

const require = createRequire(new URL("../app/package.json", import.meta.url));
const { HostClient } = require("@areal/client/node");

const source = await readFile(new URL("./history-copy-smoke.mjs", import.meta.url), "utf8");
const prepareHistorySource = new Function(
  "assert",
  "rename",
  "mkdir",
  "writeFile",
  "join",
  "lstat",
  "cp",
  "randomUUID",
  "execFileSync",
  "readdir",
  source.slice(
    source.indexOf("async function prepareHistorySource("),
    source.indexOf("async function call("),
  ) + "return prepareHistorySource;",
)(assert, rename, mkdir, writeFile, join, lstat, cp, randomUUID, execFileSync, readdir);

// 原迁移拒绝非空且无清理凭据的 Store；新夹具必须用全新 Host 登记来承载副本。
test("history copy publishes a fresh Host source before installing idle bytes", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "areal-history-source-test-")));
  const coreHome = join(root, "core");
  const project = { id: "a".repeat(24), root: join(root, "workspace") };
  await mkdir(project.root);
  await mkdir(join(coreHome, project.id, "state"), { recursive: true });
  const history = Buffer.from('{"fixture":"immutable idle history"}');
  const path = join(project.id, "state", randomUUID() + ".json");
  await writeFile(join(coreHome, path), history);
  await writeFile(join(coreHome, "projects.json"), JSON.stringify([project]));
  const owner = {
    client: new HostClient({ nativeDesktop: true }),
    binary: process.env.AREAL_CORE_BIN,
    home: join(root, "host"),
    source: { profile: join(root, "profile"), coreHome, legacyServiceHome: join(root, "host") },
  };
  t.after(async () => {
    try {
      if (owner.client.generation) {
        await stopAndAssertFixtureHost(
          owner.binary,
          {
            ...process.env,
            AREAL_HARNESS_HOME: owner.home,
            AREAL_HARNESS_SERVICE_HOME: owner.home,
            AREAL_CORE_HOME: coreHome,
          },
          root,
        );
      }
    } finally {
      owner.client.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  await prepareHistorySource(owner, [project]);
  assert.ok(owner.sourceId);
  assert.deepEqual(await readFile(join(coreHome, path)), history);
  assert.deepEqual(await readFile(join(coreHome + "-history-staging", path)), history);
  const matchBinding = (state) => state.projects.find((row) => row.projectId === project.id);
  const binding = matchBinding(await owner.client.listProjects());
  assert.equal(binding.workspace, project.root);
  const manifest = JSON.parse(await readFile(join(owner.home, "host/inventory-manifest.json")));
  for (const name of ["owner.lock", "service.lock"]) {
    const lock = await lstat(join(binding.dataDir, name));
    assert.ok(lock.isFile());
    assert.deepEqual(manifest.projects[binding.projectId].data.locks[name], {
      dev: lock.dev,
      ino: lock.ino,
    });
    await assert.rejects(lstat(join(coreHome + "-history-staging", project.id, "state", name)), {
      code: "ENOENT",
    });
  }
  const observer = new HostClient({ nativeDesktop: true });
  try {
    await observer.connect(owner.home);
    assert.equal(
      (
        await observer.request("host.shellSettings.read", {
          expectedGeneration: observer.generation,
        })
      ).sourceId,
      owner.sourceId,
    );
    assert.deepEqual(matchBinding(await observer.listProjects()), binding);
  } finally {
    observer.close();
  }
});
