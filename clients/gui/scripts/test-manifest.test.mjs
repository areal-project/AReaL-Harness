import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./test-manifest.mjs", import.meta.url));
async function fixture(t, entries) {
  const root = await mkdtemp(join(tmpdir(), "areal-manifest-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scripts"));
  await writeFile(join(root, "scripts/one.mjs"), "export {};\n");
  await writeFile(join(root, "scripts/two.mjs"), 'export const driver = require("electron");\n');
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      scripts: {
        "test:one": "node scripts/one.mjs",
        "test:two": "node scripts/two.mjs",
        build: "build",
      },
    }),
  );
  await writeFile(join(root, "scripts/test-manifest.json"), JSON.stringify(entries));
  const run = (...args) =>
    spawnSync(process.execPath, [cli, "--root", root, ...args], { encoding: "utf8" });
  run.root = root;
  return run;
}
const one = {
  script: "test:one",
  layer: "contract",
  platforms: ["darwin", "linux"],
  areas: ["lifecycle"],
  requires: [],
};
const two = {
  script: "test:two",
  layer: "e2e",
  platforms: ["darwin"],
  platformReason: "Fixture requires macOS Electron.",
  areas: ["composer"],
  requires: ["electron"],
};

test("every package test script must have exactly one registration", async (t) => {
  assert.equal((await fixture(t, [one, two]))().status, 0);
  const missing = (await fixture(t, [one]))();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /test:two/);
  const duplicate = (await fixture(t, [one, two, one]))();
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /duplicate.*test:one/i);
  assert.notEqual((await fixture(t, [one, two, { ...one, script: "test:old" }]))().status, 0);
});

test("invalid metadata cannot enter the selector", async (t) => {
  for (const patch of [
    { layer: "fast" },
    { platforms: ["unknown"] },
    { areas: [] },
    { requires: "electron" },
    { platforms: ["darwin"] },
  ]) {
    assert.notEqual((await fixture(t, [{ ...one, ...patch }, two]))().status, 0);
  }
});

test("selection intersects layer, platform, area, and available requirements", async (t) => {
  const run = await fixture(t, [one, two]);
  const selected = run("--list", "--platform=linux", "--layer=contract", "--area=lifecycle");
  assert.equal(selected.status, 0, selected.stderr);
  assert.deepEqual(JSON.parse(selected.stdout).scripts, ["test:one"]);
  assert.deepEqual(
    JSON.parse(run("--list", "--platform=darwin", "--layer=e2e").stdout).scripts,
    [],
  );
  assert.deepEqual(
    JSON.parse(run("--list", "--platform=darwin", "--layer=e2e", "--available=electron").stdout)
      .scripts,
    ["test:two"],
  );
});

test("temporary directory helper resolves platform aliases", async (t) => {
  const { makeTempDir } = await import("./support/temp.mjs");
  const { realpath } = await import("node:fs/promises");
  const dir = await makeTempDir("areal-temp-test-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(dir, await realpath(dir));
  assert.equal(dir.startsWith(await realpath(tmpdir())), true);
});

test("registered tests reject macOS temporary literals in source and imported helpers", async (t) => {
  const run = await fixture(t, [one, two]);
  await writeFile(
    join(run.root, "scripts/one.mjs"),
    'export const location = "/private/tmp/case";\n',
  );
  const direct = run();
  assert.notEqual(direct.status, 0);
  assert.match(direct.stderr, /one\.mjs.*platform-specific temporary path/);
  await writeFile(join(run.root, "scripts/one.mjs"), 'import "./helper.mjs";\n');
  await writeFile(
    join(run.root, "scripts/helper.mjs"),
    "export const location = `/var/folders/case`;\n",
  );
  const imported = run();
  assert.notEqual(imported.status, 0);
  assert.match(imported.stderr, /helper\.mjs.*platform-specific temporary path/);
  await writeFile(
    join(run.root, "scripts/helper.mjs"),
    'export const text = "a diagnostic mentioning /private/tmp";\n',
  );
  assert.equal(run().status, 0);
});

test("source audit patterns do not exempt actual temporary path literals", async (t) => {
  const run = await fixture(t, [one, two]);
  const pattern = String.raw`export const audit = (source) => /\/private\/tmp/.test(source);`;
  await writeFile(join(run.root, "scripts/one.mjs"), 'import "./helper.mjs";\n');
  await writeFile(join(run.root, "scripts/helper.mjs"), pattern);
  assert.equal(run().status, 0);
  await writeFile(
    join(run.root, "scripts/helper.mjs"),
    `${pattern}\nexport const location = "/private/tmp/case";\n`,
  );
  const actualPath = run();
  assert.notEqual(actualPath.status, 0);
  assert.match(actualPath.stderr, /helper\.mjs.*platform-specific temporary path/);
});

test("manifest requirement audit rejects missing or unused electron requirements", async (t) => {
  const runMissing = await fixture(t, [one, two]);
  await writeFile(
    join(runMissing.root, "scripts/one.mjs"),
    'const { _electron: electron } = require("playwright-core");\nvoid electron.launch;\n',
  );
  const missingResult = runMissing();
  assert.notEqual(missingResult.status, 0);
  assert.match(missingResult.stderr, /test:one.*omits "electron"/);

  const runUnused = await fixture(t, [one, two]);
  await writeFile(join(runUnused.root, "scripts/two.mjs"), "export const webOnly = true;\n");
  const unusedResult = runUnused();
  assert.notEqual(unusedResult.status, 0);
  assert.match(unusedResult.stderr, /test:two.*declares "electron"/);

  // require.resolve("electron") 仅用于单测 stub require.cache，不应误判为启动 Electron。
  const runResolveOnly = await fixture(t, [one, two]);
  await writeFile(
    join(runResolveOnly.root, "scripts/one.mjs"),
    'export const id = require.resolve("electron");\n',
  );
  await writeFile(
    join(runResolveOnly.root, "scripts/two.mjs"),
    'export const electron = require("electron");\n',
  );
  assert.equal(runResolveOnly().status, 0);
});

test("the setup command requires Electron through a dynamic support import", async (t) => {
  const helper = "scripts/support/provider-setup.mjs";
  const run = await fixture(t, [{ ...one, testFiles: [helper] }, two]);
  await mkdir(join(run.root, "scripts/support"));
  await writeFile(
    join(run.root, helper),
    'const { _electron: driver } = require("playwright-core");',
  );
  await writeFile(
    join(run.root, "scripts/one.mjs"),
    'await import("./support/provider-setup.mjs");',
  );
  const missing = run();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /test:one.*provider-setup.*omits "electron"/);
  await writeFile(join(run.root, "scripts/test-manifest.json"), JSON.stringify([one, two]));
  assert.match(run().stderr, /test:one.*provider-setup.*omits "electron"/);
});

test("an inline environment assignment enables the optional Electron branch without --setup", async (t) => {
  const run = await fixture(t, [one, two]);
  await writeFile(
    join(run.root, "scripts/one.mjs"),
    'if (process.argv.includes("--setup") || process.env.AREAL_SETUP_TEST_HOST) await import("./two.mjs");',
  );
  const file = join(run.root, "package.json");
  const pkg = JSON.parse(await readFile(file, "utf8"));
  pkg.scripts["test:one"] = "AREAL_SETUP_TEST_HOST_OTHER=1 node scripts/one.mjs";
  await writeFile(file, JSON.stringify(pkg));
  assert.equal(run().status, 0);
  pkg.scripts["test:one"] = "AREAL_SETUP_TEST_HOST=1 node scripts/one.mjs";
  await writeFile(file, JSON.stringify(pkg));
  const missing = run();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /test:one.*two\.mjs.*omits "electron"/);
});

test("only --setup reaches the real provider setup Electron driver", async () => {
  const { auditManifestRequirements } = await import("./support/manifest-requirements.mts");
  const entries = JSON.parse(await readFile(new URL("./test-manifest.json", import.meta.url)));
  const setup = entries.find((entry) => entry.script === "test:host-setup-coexistence");
  const scheduled = entries.find((entry) => entry.script === "test:host-scheduled-hibernation");
  assert.ok(setup.requires.includes("electron"));
  const failures = await auditManifestRequirements(dirname(dirname(cli)), [
    { ...setup, requires: setup.requires.filter((name) => name !== "electron") },
    scheduled,
  ]);
  assert.deepEqual(
    failures.map(({ script, type }) => [script, type]),
    [[setup.script, "missing-electron"]],
  );
  assert.match(failures[0].evidence, /provider-setup/);
});

test("a file name in metadata or a string cannot stand in for a runnable test", async (t) => {
  const run = await fixture(t, [{ ...one, testFiles: ["scripts/hooks.mjs"] }, two]);
  await writeFile(join(run.root, "scripts/hooks.mjs"), "export {};");
  await writeFile(
    join(run.root, "scripts/one.mjs"),
    'console.log("./hooks.mjs", new URL("./hooks.mjs", import.meta.url));',
  );
  const unreachable = run();
  assert.notEqual(unreachable.status, 0);
  assert.match(unreachable.stderr, /test:one.*unreachable.*hooks.mjs/);
  await writeFile(join(run.root, "scripts/one.mjs"), 'import "./hooks.mjs";');
  assert.equal(run().status, 0);
});

test("runner reports preserve failed attempts and separate Core from portable evidence", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "areal-runner-report-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gui = join(root, "clients/gui");
  const scripts = join(gui, "scripts");
  const bin = join(root, "bin");
  await mkdir(scripts, { recursive: true });
  await mkdir(bin);
  for (const name of ["run-portable-tests.mjs", "test-manifest.mjs", "agent-capabilities.mjs"])
    await copyFile(new URL(name, import.meta.url), join(scripts, name));
  await writeFile(
    join(gui, "package.json"),
    JSON.stringify({ scripts: { "test:one": "one", "test:core": "core" } }),
  );
  await writeFile(
    join(scripts, "test-manifest.json"),
    JSON.stringify([
      { ...one, requires: [] },
      { ...one, script: "test:core", requires: ["core-binary"] },
    ]),
  );
  await writeFile(
    join(bin, "pnpm"),
    `#!${process.execPath}\nprocess.exit(process.env.FAIL_RUNNER === '1' ? 23 : 0);\n`,
    { mode: 0o755 },
  );
  const core = join(bin, "core");
  await writeFile(core, `#!${process.execPath}\nconsole.log('{}');\n`, { mode: 0o755 });
  for (const args of [
    ["init", "-q"],
    [
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "user.name=fixture",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    ],
  ])
    assert.equal(spawnSync("git", args, { cwd: root }).status, 0);
  const execute = (args, fail = false) => {
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      AREAL_CORE_BIN: args.length ? core : "",
      FAIL_RUNNER: fail ? "1" : "0",
    };
    delete env.AREAL_PORTABLE_TEST_REPORT;
    return spawnSync(process.execPath, [join(scripts, "run-portable-tests.mjs"), ...args], {
      cwd: gui,
      env,
      encoding: "utf8",
    });
  };
  const failed = execute([], true);
  assert.notEqual(failed.status, 0, failed.stderr);
  const portableRoot = join(root, "target/ci/gui/portable");
  const [first] = await readdir(portableRoot);
  const original = await readFile(join(portableRoot, first, "report.json"), "utf8");
  const report = JSON.parse(original);
  assert.equal(report.status, "failed");
  assert.equal(report.results[0].exitCode, 23);
  assert.equal(report.sourceRevision.length, 40);
  assert.equal(report.trackedDiffSha256.length, 64);
  assert.equal(report.coreSha256, null);
  assert.equal(execute([]).status, 0);
  assert.equal((await readdir(portableRoot)).length, 2);
  assert.equal(await readFile(join(portableRoot, first, "report.json"), "utf8"), original);
  assert.equal(execute(["--core-contracts"]).status, 0);
  const coreRoot = join(root, "target/ci/gui/core-contracts");
  const [coreRun] = await readdir(coreRoot);
  const coreReport = JSON.parse(await readFile(join(coreRoot, coreRun, "report.json"), "utf8"));
  assert.equal(coreReport.status, "passed");
  assert.deepEqual(coreReport.scripts, ["test:core"]);
  assert.equal(coreReport.coreSha256.length, 64);
});

async function createPortableRunnerFixture(t, { packageScripts, manifestEntries, pnpmBody }) {
  const root = await mkdtemp(join(tmpdir(), "areal-portable-runner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gui = join(root, "clients/gui");
  const scripts = join(gui, "scripts");
  const bin = join(root, "bin");
  await mkdir(scripts, { recursive: true });
  await mkdir(bin, { recursive: true });
  for (const name of ["run-portable-tests.mjs", "test-manifest.mjs", "agent-capabilities.mjs"]) {
    await copyFile(new URL(name, import.meta.url), join(scripts, name));
  }
  await writeFile(join(gui, "package.json"), JSON.stringify({ scripts: packageScripts }, null, 2));
  await writeFile(join(scripts, "test-manifest.json"), JSON.stringify(manifestEntries, null, 2));
  await writeFile(join(bin, "pnpm"), `#!${process.execPath}\n${pnpmBody}\n`, { mode: 0o755 });
  const core = join(bin, "core");
  await writeFile(core, `#!${process.execPath}\nconsole.log("{}");\n`, { mode: 0o755 });
  for (const args of [
    ["init", "-q"],
    [
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "user.name=fixture",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    ],
  ]) {
    assert.equal(spawnSync("git", args, { cwd: root }).status, 0);
  }
  const runnerPath = join(scripts, "run-portable-tests.mjs");
  const makeEnv = (extraEnv = {}) => {
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      ...extraEnv,
    };
    if (!("AREAL_PORTABLE_CONCURRENCY" in extraEnv)) {
      delete env.AREAL_PORTABLE_CONCURRENCY;
    }
    if (!("AREAL_PORTABLE_TEST_REPORT" in extraEnv)) {
      delete env.AREAL_PORTABLE_TEST_REPORT;
    }
    if (!("AREAL_CORE_BIN" in extraEnv)) {
      delete env.AREAL_CORE_BIN;
    }
    if (!("NODE_TEST_CONCURRENCY" in extraEnv)) {
      delete env.NODE_TEST_CONCURRENCY;
    }
    return env;
  };
  return {
    root,
    gui,
    core,
    runSync: (args = [], extraEnv = {}) =>
      spawnSync(process.execPath, [runnerPath, ...args], {
        cwd: gui,
        env: makeEnv(extraEnv),
        encoding: "utf8",
      }),
    runAsync: (args = [], extraEnv = {}) =>
      spawn(process.execPath, [runnerPath, ...args], {
        cwd: gui,
        env: makeEnv(extraEnv),
        stdio: ["ignore", "pipe", "pipe"],
      }),
  };
}

function makeContractEntry(script, requires = []) {
  return {
    script,
    layer: "contract",
    platforms: ["darwin", "linux"],
    areas: ["testing"],
    requires,
  };
}

test("two-phase runner enforces Phase 1 serial barrier before Phase 2 parallel pool and isolates child temp dirs", async (t) => {
  const packageScripts = {
    "test:worktree": "node scripts/worktree.mjs",
    "test:ci-budget-counterexample": "node scripts/budget.mjs",
    "test:dynamic-build": "vp run custom-build && node scripts/dynamic.mjs",
    "test:vite-build": "vite build && node scripts/vite.mjs",
    "test:read-a": "node --test scripts/read-a.test.mjs",
    "test:read-b": "node --test scripts/read-b.test.mjs",
    "test:read-c": "node --test scripts/read-c.test.mjs",
    "test:read-d": "node --test scripts/read-d.test.mjs",
  };
  const manifestEntries = Object.keys(packageScripts).map((script) => makeContractEntry(script));
  const fixtureEnv = await createPortableRunnerFixture(t, {
    packageScripts,
    manifestEntries,
    pnpmBody: `
import { appendFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const script = process.argv[3];
const traceLog = process.env.TRACE_LOG;
const barrierDir = process.env.PHASE2_BARRIER_DIR;
const isPhase2 = script.startsWith("test:read-");
const record = (event) => {
  appendFileSync(
    traceLog,
    JSON.stringify({
      event,
      script,
      ts: Date.now(),
      tmpdir: process.env.TMPDIR,
      arealTestTmpdir: process.env.AREAL_TEST_TMPDIR,
      core: process.env.AREAL_CORE_BIN,
      home: process.env.HOME,
      config: process.env.XDG_CONFIG_HOME,
      arealScratchDir: process.env.AREAL_TEST_SCRATCH_DIR,
      arealHome: process.env.AREAL_HOME,
      nodeTestConcurrency: process.env.NODE_TEST_CONCURRENCY ?? null,
    }) + "\\n",
  );
};
record("start");
writeFileSync(join(process.env.TMPDIR, "marker.txt"), script);
writeFileSync(join(process.env.AREAL_TEST_SCRATCH_DIR, "scratch.txt"), script);
process.stdout.write("BEGIN " + script + "\\n");
if (isPhase2) {
  writeFileSync(join(barrierDir, script), "ready");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && readdirSync(barrierDir).length < 2) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
} else {
  await new Promise((resolve) => setTimeout(resolve, 50));
}
process.stdout.write("END " + script + "\\n");
record("end");
`,
  });

  const traceLog = join(fixtureEnv.root, "trace.jsonl");
  const barrierDir = join(fixtureEnv.root, "phase2-barrier");
  await mkdir(barrierDir, { recursive: true });
  const reportPath = join(fixtureEnv.root, "reports/barrier/report.json");
  const run = fixtureEnv.runSync(["--concurrency=4"], {
    AREAL_CORE_BIN: fixtureEnv.core,
    TRACE_LOG: traceLog,
    PHASE2_BARRIER_DIR: barrierDir,
    AREAL_PORTABLE_TEST_REPORT: reportPath,
  });
  assert.equal(run.status, 0, run.stderr);

  const report = JSON.parse(await readFile(reportPath, "utf8"));
  assert.equal(report.status, "passed");
  assert.equal(report.passed, true);
  assert.equal(report.concurrency, 4);
  assert.deepEqual(report.phases.phase1, [
    "test:worktree",
    "test:ci-budget-counterexample",
    "test:dynamic-build",
    "test:vite-build",
  ]);
  assert.deepEqual(report.phases.phase2, [
    "test:read-a",
    "test:read-b",
    "test:read-c",
    "test:read-d",
  ]);

  const events = (await readFile(traceLog, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(events.length, 16);

  const phase1Set = new Set(report.phases.phase1);
  let activePhase1 = 0;
  let activePhase2 = 0;
  let peakPhase1 = 0;
  let peakPhase2 = 0;
  let lastPhase1EndIndex = -1;
  let firstPhase2StartIndex = Number.POSITIVE_INFINITY;
  const starts = [];

  for (let index = 0; index < events.length; index += 1) {
    const entry = events[index];
    const inPhase1 = phase1Set.has(entry.script);
    if (entry.event === "start") {
      starts.push(entry);
      if (inPhase1) {
        activePhase1 += 1;
        peakPhase1 = Math.max(peakPhase1, activePhase1);
      } else {
        firstPhase2StartIndex = Math.min(firstPhase2StartIndex, index);
        activePhase2 += 1;
        peakPhase2 = Math.max(peakPhase2, activePhase2);
      }
    } else if (entry.event === "end") {
      if (inPhase1) {
        activePhase1 -= 1;
        lastPhase1EndIndex = Math.max(lastPhase1EndIndex, index);
      } else {
        activePhase2 -= 1;
      }
    }
  }

  assert.equal(peakPhase1, 1, "Phase 1 must execute strictly serially");
  assert.ok(
    lastPhase1EndIndex < firstPhase2StartIndex,
    `Expected all Phase 1 scripts to end (index ${lastPhase1EndIndex}) before any Phase 2 script starts (index ${firstPhase2StartIndex})`,
  );
  assert.ok(peakPhase2 >= 2, `Expected Phase 2 to execute in parallel, saw peak ${peakPhase2}`);

  assert.equal(new Set(starts.map((entry) => entry.tmpdir)).size, 8);
  assert.equal(new Set(starts.map((entry) => entry.arealScratchDir)).size, 8);
  assert.equal(new Set(starts.map((entry) => entry.arealHome)).size, 8);
  for (const entry of starts) {
    assert.equal(entry.core, "/nonexistent/areal-forbidden-in-portable-suite");
    assert.equal(entry.home, join(dirname(entry.tmpdir), "home"));
    assert.equal(entry.config, join(entry.home, ".config"));
    assert.equal(entry.tmpdir, entry.arealTestTmpdir);
    assert.equal(existsSync(entry.tmpdir), false, `Expected temp dir cleaned up: ${entry.tmpdir}`);
    assert.equal(
      existsSync(dirname(entry.tmpdir)),
      false,
      `Expected worker temp root cleaned up: ${dirname(entry.tmpdir)}`,
    );
    if (phase1Set.has(entry.script)) {
      assert.equal(entry.nodeTestConcurrency, null);
    } else {
      assert.equal(entry.nodeTestConcurrency, "1");
    }
  }

  assert.equal(report.cleanup.status, "passed");
  assert.deepEqual(report.cleanup.errors, []);
  assert.equal(report.cleanup.removedDirs.length, 8);

  const lines = run.stdout.split("\n").filter((line) => /^(?:BEGIN|END) test:/.test(line));
  assert.equal(lines.length, 16);
  for (let index = 0; index < lines.length; index += 2) {
    const scriptName = lines[index].slice("BEGIN ".length);
    assert.equal(
      lines[index + 1],
      `END ${scriptName}`,
      "Buffered child stdout must not interleave",
    );
  }
});

test("two-phase runner produces exact-once deterministic results at concurrency 1 and 4 and honors defaults", async (t) => {
  const packageScripts = {
    "test:worktree": "node scripts/worktree.mjs",
    "test:read-1": "node --test scripts/read-1.test.mjs",
    "test:read-2": "node --test scripts/read-2.test.mjs",
    "test:read-3": "node --test scripts/read-3.test.mjs",
    "test:read-4": "node --test scripts/read-4.test.mjs",
    "test:core-one": "node scripts/core-one.mjs",
  };
  const manifestEntries = [
    makeContractEntry("test:worktree"),
    makeContractEntry("test:read-1"),
    makeContractEntry("test:read-2"),
    makeContractEntry("test:read-3"),
    makeContractEntry("test:read-4"),
    makeContractEntry("test:core-one", ["core-binary"]),
  ];
  const fixtureEnv = await createPortableRunnerFixture(t, {
    packageScripts,
    manifestEntries,
    pnpmBody: `
const script = process.argv[3];
const delays = {
  "test:worktree": 20,
  "test:read-1": 180,
  "test:read-2": 110,
  "test:read-3": 50,
  "test:read-4": 10,
  "test:core-one": 10,
};
await new Promise((resolve) => setTimeout(resolve, delays[script] ?? 10));
`,
  });

  const report1Path = join(fixtureEnv.root, "reports/c1/report.json");
  const run1 = fixtureEnv.runSync(["--concurrency=1"], {
    AREAL_PORTABLE_TEST_REPORT: report1Path,
  });
  assert.equal(run1.status, 0, run1.stderr);
  const report1 = JSON.parse(await readFile(report1Path, "utf8"));

  const report4Path = join(fixtureEnv.root, "reports/c4/report.json");
  const run4 = fixtureEnv.runSync(["--concurrency=4"], {
    AREAL_PORTABLE_TEST_REPORT: report4Path,
  });
  assert.equal(run4.status, 0, run4.stderr);
  const report4 = JSON.parse(await readFile(report4Path, "utf8"));

  const expectedOrder = [
    "test:worktree",
    "test:read-1",
    "test:read-2",
    "test:read-3",
    "test:read-4",
  ];
  assert.equal(report1.concurrency, 1);
  assert.equal(report4.concurrency, 4);
  assert.deepEqual(
    report1.results.map((entry) => entry.script),
    expectedOrder,
  );
  assert.deepEqual(
    report4.results.map((entry) => entry.script),
    expectedOrder,
  );
  assert.deepEqual(report1.reached, expectedOrder);
  assert.deepEqual(report4.reached, expectedOrder);
  assert.deepEqual(report1.unreached, []);
  assert.deepEqual(report4.unreached, []);
  assert.equal(report1.firstFailure, null);
  assert.equal(report4.firstFailure, null);

  const envReportPath = join(fixtureEnv.root, "reports/env/report.json");
  const envRun = fixtureEnv.runSync([], {
    AREAL_PORTABLE_CONCURRENCY: "1",
    AREAL_PORTABLE_TEST_REPORT: envReportPath,
  });
  assert.equal(envRun.status, 0, envRun.stderr);
  assert.equal(JSON.parse(await readFile(envReportPath, "utf8")).concurrency, 1);

  const coreReportPath = join(fixtureEnv.root, "reports/core/report.json");
  const coreRun = fixtureEnv.runSync(["--core-contracts"], {
    AREAL_CORE_BIN: fixtureEnv.core,
    AREAL_PORTABLE_CONCURRENCY: "4",
    AREAL_PORTABLE_TEST_REPORT: coreReportPath,
  });
  assert.equal(coreRun.status, 0, coreRun.stderr);
  const coreReport = JSON.parse(await readFile(coreReportPath, "utf8"));
  assert.equal(coreReport.concurrency, 1);
  assert.deepEqual(coreReport.phases.phase1, ["test:core-one"]);
  assert.deepEqual(coreReport.phases.phase2, []);

  assert.notEqual(fixtureEnv.runSync(["--concurrency=0"]).status, 0);
  assert.notEqual(fixtureEnv.runSync(["--concurrency=abc"]).status, 0);
});

test("two-phase runner records firstFailure, reached, unreached, and cleanup on failed and blocked runs", async (t) => {
  const packageScripts = {
    "test:worktree": "node scripts/worktree.mjs",
    "test:read-pass": "node --test scripts/pass.test.mjs",
    "test:read-fail": "node --test scripts/fail.test.mjs",
    "test:read-after": "node --test scripts/after.test.mjs",
  };
  const failFixture = await createPortableRunnerFixture(t, {
    packageScripts,
    manifestEntries: Object.keys(packageScripts).map((script) => makeContractEntry(script)),
    pnpmBody: `
const script = process.argv[3];
if (script === "test:read-fail") process.exit(17);
`,
  });

  const failReportPath = join(failFixture.root, "reports/fail/report.json");
  const failRun = failFixture.runSync(["--concurrency=2"], {
    AREAL_PORTABLE_TEST_REPORT: failReportPath,
  });
  assert.notEqual(failRun.status, 0);
  const failReport = JSON.parse(await readFile(failReportPath, "utf8"));
  assert.equal(failReport.status, "failed");
  assert.equal(failReport.passed, false);
  assert.equal(failReport.firstFailure.script, "test:read-fail");
  assert.equal(failReport.firstFailure.phase, "phase2-parallel");
  assert.equal(failReport.firstFailure.status, "failed");
  assert.equal(failReport.firstFailure.exitCode, 17);
  assert.deepEqual(failReport.reached, [
    "test:worktree",
    "test:read-pass",
    "test:read-fail",
    "test:read-after",
  ]);
  assert.deepEqual(failReport.unreached, []);
  assert.equal(failReport.cleanup.status, "passed");
  assert.deepEqual(failReport.cleanup.errors, []);
  assert.equal(failReport.cleanup.removedDirs.length, 4);
  for (const dir of failReport.cleanup.removedDirs) {
    assert.equal(existsSync(dir), false);
  }

  const blockedFixture = await createPortableRunnerFixture(t, {
    packageScripts: {
      "test:read-pass": "node --test scripts/pass.test.mjs",
      "test:read-blocked": "node --test scripts/blocked.test.mjs",
    },
    manifestEntries: [
      makeContractEntry("test:read-pass"),
      makeContractEntry("test:read-blocked", ["missing-capability"]),
    ],
    pnpmBody: `process.exit(0);`,
  });
  const blockedReportPath = join(blockedFixture.root, "reports/blocked/report.json");
  const blockedRun = blockedFixture.runSync(["--concurrency=2"], {
    AREAL_PORTABLE_TEST_REPORT: blockedReportPath,
  });
  assert.notEqual(blockedRun.status, 0);
  const blockedReport = JSON.parse(await readFile(blockedReportPath, "utf8"));
  assert.equal(blockedReport.status, "blocked");
  assert.equal(blockedReport.passed, false);
  assert.equal(blockedReport.firstFailure.script, "test:read-blocked");
  assert.equal(blockedReport.firstFailure.status, "blocked");
  assert.deepEqual(blockedReport.firstFailure.missingRequirements, ["missing-capability"]);
  assert.deepEqual(blockedReport.reached, ["test:read-pass"]);
  assert.deepEqual(blockedReport.unreached, ["test:read-blocked"]);
  assert.equal(blockedReport.cleanup.status, "passed");
  assert.equal(blockedReport.cleanup.removedDirs.length, 1);
});

test("SIGTERM cancels queued work, terminates active child process groups, and cleans up temp dirs", async (t) => {
  const packageScripts = {
    "test:worktree": "node scripts/long.mjs",
    "test:read-queued-1": "node --test scripts/q1.test.mjs",
    "test:read-queued-2": "node --test scripts/q2.test.mjs",
  };
  const fixtureEnv = await createPortableRunnerFixture(t, {
    packageScripts,
    manifestEntries: Object.keys(packageScripts).map((script) => makeContractEntry(script)),
    pnpmBody: `
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";

const script = process.argv[3];
if (script === "test:worktree") {
  const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000);"], {
    stdio: "ignore",
  });
  const tmpReady = process.env.READY_FILE + ".tmp";
  writeFileSync(
    tmpReady,
    JSON.stringify({
      childPid: process.pid,
      grandchildPid: grandchild.pid,
      tmpdir: process.env.TMPDIR,
    }),
  );
  renameSync(tmpReady, process.env.READY_FILE);
  await new Promise(() => {});
}
`,
  });

  const readyFile = join(fixtureEnv.root, "ready.json");
  const reportPath = join(fixtureEnv.root, "reports/cancel/report.json");
  const runner = fixtureEnv.runAsync(["--concurrency=2"], {
    READY_FILE: readyFile,
    AREAL_PORTABLE_TEST_REPORT: reportPath,
  });

  let ready = null;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (existsSync(readyFile)) {
      const text = await readFile(readyFile, "utf8");
      if (text.trim()) {
        ready = JSON.parse(text);
        break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(ready, "Expected active child to signal readiness before SIGTERM");
  t.after(() => {
    for (const pid of [ready.grandchildPid, ready.childPid]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  });

  const exitPromise = new Promise((resolve) => {
    runner.once("close", (code, signal) => resolve({ code, signal }));
  });

  runner.kill("SIGTERM");
  const exit = await exitPromise;
  assert.ok(exit.code !== 0, `Expected non-zero exit after SIGTERM, got ${JSON.stringify(exit)}`);

  const isAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error?.code !== "ESRCH";
    }
  };
  const waitGone = async (pid) => {
    const reapDeadline = Date.now() + 2000;
    while (Date.now() < reapDeadline && isAlive(pid)) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return isAlive(pid);
  };
  assert.equal(await waitGone(ready.childPid), false, "Active child process must be terminated");
  assert.equal(
    await waitGone(ready.grandchildPid),
    false,
    "Grandchild in process group must be terminated",
  );
  assert.equal(existsSync(ready.tmpdir), false, "Worker TMPDIR must be cleaned up after SIGTERM");
  assert.equal(
    existsSync(dirname(ready.tmpdir)),
    false,
    "Worker temp root must be cleaned up after SIGTERM",
  );

  const report = JSON.parse(await readFile(reportPath, "utf8"));
  assert.equal(report.status, "canceled");
  assert.equal(report.passed, false);
  assert.equal(report.canceledBy, "SIGTERM");
  assert.ok(report.firstFailure);
  assert.ok(report.unreached.includes("test:read-queued-1"));
  assert.ok(report.unreached.includes("test:read-queued-2"));
  assert.equal(report.cleanup.status, "passed");
  assert.deepEqual(report.cleanup.errors, []);
  assert.ok(report.cleanup.removedDirs.length >= 1);
  assert.deepEqual(await readdir(dirname(reportPath)), ["report.json"]);
});

test("serialized report writes leave valid JSON and zero .tmp leftovers under parallel completion bursts", async (t) => {
  const packageScripts = Object.fromEntries(
    Array.from({ length: 10 }, (_, index) => [
      `test:burst-${index}`,
      `node --test scripts/burst-${index}.test.mjs`,
    ]),
  );
  const fixtureEnv = await createPortableRunnerFixture(t, {
    packageScripts,
    manifestEntries: Object.keys(packageScripts).map((script) => makeContractEntry(script)),
    pnpmBody: `
const script = process.argv[3];
const index = Number(script.split("-").at(-1));
await new Promise((resolve) => setTimeout(resolve, (index % 4) * 5));
`,
  });

  const reportPath = join(fixtureEnv.root, "reports/burst/report.json");
  const run = fixtureEnv.runSync(["--concurrency=4"], {
    AREAL_PORTABLE_TEST_REPORT: reportPath,
  });
  assert.equal(run.status, 0, run.stderr);

  const report = JSON.parse(await readFile(reportPath, "utf8"));
  assert.equal(report.status, "passed");
  assert.equal(report.passed, true);
  assert.deepEqual(
    report.results.map((entry) => entry.script),
    Object.keys(packageScripts),
  );
  assert.deepEqual(await readdir(dirname(reportPath)), ["report.json"]);
});

test("production build and packaging entrypoints have registered closure checks", async () => {
  const { buildTasks, checkBuildGraph } = await import("./support/build-graph.mts");
  const { readTestManifest } = await import("./test-manifest.mjs");
  const { scripts } = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  const registered = new Set((await readTestManifest()).map(({ script }) => script));
  const cold = {
    build: "build-suite",
    "build:desktop": "desktop-build",
    "design:build": "design-build",
  };
  const desktop = [
    "scripts/package.mjs",
    "packaging-dependencies.test.cjs",
    "relay-package.test.cjs",
  ];
  const packaging = {
    package: desktop,
    dist: desktop,
    "dist:local": desktop,
    "dist:browser-runtime": ["scripts/browser-runtime.mts", "browser-runtime.test.mjs"],
    "sign:mac": ["scripts/notarize-macos.mjs", "macos-signing-paths.test.mjs"],
  };
  const entries = Object.keys(scripts).filter(
    (name) => !name.startsWith("test:") && /(^|:)(build|dist|package|sign)(:|$)/.test(name),
  );
  assert.deepEqual(
    entries.sort(),
    Object.keys({ ...cold, ...packaging }).sort(),
    "Unclassified production entrypoint",
  );

  // 从实际入口遍历，防止独立构建任务只在暖工作树中碰巧有产物。
  const reached = new Set();
  function visit(name) {
    assert.ok(buildTasks[name], "Missing build task: " + name);
    if (reached.has(name)) return;
    reached.add(name);
    for (const dep of buildTasks[name].dependsOn ?? []) visit(dep);
  }
  for (const [name, task] of Object.entries(cold)) {
    const allowed =
      name === "build" ? ["vp run " + task, "vp run --no-cache " + task] : ["vp run " + task];
    assert.ok(allowed.includes(scripts[name]), name);
    visit(task);
  }
  for (const id of Object.keys(buildTasks).filter((id) => id.endsWith("-build")))
    assert.ok(reached.has(id), "Unrouted build task: " + id);
  checkBuildGraph();

  for (const [name, [entry, ...checks]] of Object.entries(packaging)) {
    assert.deepEqual(scripts[name].split(/\s+/).slice(0, 2), ["node", entry], name);
    assert.ok(existsSync(new URL("../" + entry, import.meta.url)), entry);
    for (const file of checks) {
      assert.ok(
        [...registered].some((key) => scripts[key].split(/\s+/).includes("scripts/" + file)),
        name + " needs registered validator " + file,
      );
    }
  }
});

test("cold snapshot builds require workbench in their own dependency closure", async () => {
  const { buildTasks, checkBuildGraph } = await import("./support/build-graph.mts");
  checkBuildGraph();
  const tasks = structuredClone(buildTasks);
  const snapshots = tasks["snapshots-build"];
  snapshots.dependsOn = snapshots.dependsOn.filter((id) => id !== "workbench-build");
  assert.throws(() => checkBuildGraph(tasks), /snapshots-build needs workbench-build.*app/);
});

test("desktop-build requires the top-level browser automation package", async () => {
  const { buildTasks, checkBuildGraph } = await import("./support/build-graph.mts");
  const tasks = structuredClone(buildTasks);
  delete tasks["browser-automation-build"];
  assert.throws(() => checkBuildGraph(tasks), /Missing build task for @areal\/browser-automation/);
});

test("ui-build must build the top-level ui-tokens package", async () => {
  const { buildTasks, checkBuildGraph } = await import("./support/build-graph.mts");
  const tasks = structuredClone(buildTasks);
  const ui = tasks["ui-build"];
  ui.command = ui.command.replace("pnpm --filter @areal/ui-tokens build && ", "");
  assert.throws(() => checkBuildGraph(tasks), /Missing build task for @areal\/ui-tokens/);
});

test("ui-tokens consumers require ui-build in their dependency closure", async () => {
  const { buildTasks, checkBuildGraph } = await import("./support/build-graph.mts");
  const sync = { command: "node scripts/sync-nsh-tokens.mjs", dependsOn: ["ui-build"] };
  const tasks = { ...buildTasks, sync };
  checkBuildGraph(tasks);
  sync.dependsOn = [];
  assert.throws(() => checkBuildGraph(tasks), /sync needs ui-build.*imports @areal\/ui-tokens/);
});

test("array tasks follow workspace imports through source packages and ignore loose files", async (t) => {
  const { checkBuildGraph } = await import("./support/build-graph.mts");
  const root = await mkdtemp(join(tmpdir(), "areal-build-graph-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ["scripts", "app/src", "packages/wrapper", "packages/leaf"])
    await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, "packages/.DS_Store"), "");
  await writeFile(
    join(root, "packages/wrapper/package.json"),
    JSON.stringify({ name: "@areal/wrapper" }),
  );
  await writeFile(
    join(root, "packages/leaf/package.json"),
    JSON.stringify({ name: "@areal/leaf", scripts: { build: "build" } }),
  );
  await writeFile(join(root, "scripts/entry.mjs"), 'import "@areal/wrapper";');
  await writeFile(join(root, "packages/wrapper/index.js"), 'export * from "@areal/leaf";');
  const leaf = { command: ["pnpm --filter @areal/leaf build"] };
  const types = { command: ["pnpm typecheck", "node scripts/entry.mjs"] };
  assert.throws(
    () => checkBuildGraph({ leaf, types }, root),
    /types needs leaf.*wrapper.*imports @areal\/leaf/,
  );
  checkBuildGraph({ leaf, types: { ...types, dependsOn: ["leaf"] } }, root);
});

test("test-manifest rejects new standalone smoke scripts under clients/gui/scripts (R-SCRIPT-001)", async (t) => {
  const run = await fixture(t, [one, two]);
  await mkdir(join(run.root, "scripts/suites"), { recursive: true });
  await writeFile(join(run.root, "scripts/suites/chat.suite.mjs"), "export {};\n");
  assert.equal(run().status, 0);

  await writeFile(join(run.root, "scripts/new-feature-smoke.mjs"), "console.log('smoke');\n");
  const rejected = run();
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /new-feature-smoke\.mjs.*R-SCRIPT-001/);
});
