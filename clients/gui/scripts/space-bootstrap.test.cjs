const { test } = require("node:test");
const assert = require("node:assert/strict");
const { symlinkSync } = require("node:fs");
const { mkdir, writeFile, chmod, readFile, realpath, rm } = require("node:fs/promises");
const { trackedMkdtemp } = require("./support/host-cleanup.cjs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { prepareUpgrade, selectActiveSpace } = require("../app/src/core/space-bootstrap.cjs");

test("upgrade choice reuses the same space request and never starts the old Host", async (t) => {
  const root = await trackedMkdtemp(join(tmpdir(), "areal-bootstrap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = join(root, "areal");
  const log = join(root, "calls");
  await writeFile(
    binary,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.AREAL_TEST_CALLS, JSON.stringify(args) + '\\n');
console.log(JSON.stringify(args[1] === 'preflight' ? {kind:'upgradeRequired'} : {state:'prepared'}));
`,
  );
  await chmod(binary, 0o700);
  const previous = process.env.AREAL_TEST_CALLS;
  process.env.AREAL_TEST_CALLS = log;
  t.after(() => {
    if (previous === undefined) delete process.env.AREAL_TEST_CALLS;
    else process.env.AREAL_TEST_CALLS = previous;
  });
  const app = { isPackaged: true, getLocale: () => "zh-CN", relaunch() {}, exit() {} };
  const dialog = { showMessageBox: async () => ({ response: 0 }) };
  const input = {
    app,
    dialog,
    binary,
    profile: join(root, "old"),
    coreHome: join(root, "core"),
    hostHome: join(root, "host"),
    startupError: undefined,
  };
  assert.equal(await prepareUpgrade(input), true);
  assert.equal(await prepareUpgrade(input), true);
  const calls = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(
    calls.map((args) => args[1]),
    ["preflight", "prepare", "activate", "preflight", "prepare", "activate"],
  );
  assert.equal(calls[1][3], calls[4][3]);
  assert.equal(calls[2][3], calls[1][3]);
});

test("preflight directory conflicts stop startup, but blocked Hosts still offer upgrade", async (t) => {
  const root = await trackedMkdtemp(join(tmpdir(), "areal-preflight-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = join(root, "areal");
  await writeFile(
    binary,
    `#!/usr/bin/env node
if (process.argv.includes(process.argv[1] + "-conflict")) {
  console.log(JSON.stringify({error:{code:"SPACE_IDENTITY_CONFLICT"}}));
  process.exitCode = 1;
} else console.log(JSON.stringify({kind:"blocked", reason:"identityChanged"}));
`,
    { mode: 0o700 },
  );
  const prompts = [];
  const input = {
    app: { isPackaged: true, getLocale: () => "en" },
    dialog: {
      showMessageBox: async ({ buttons }) => {
        prompts.push(buttons);
        return { response: 1 };
      },
    },
    binary,
    profile: join(root, "profile"),
    coreHome: join(root, "core"),
    hostHome: join(root, "host"),
  };
  await assert.rejects(
    prepareUpgrade({ ...input, hostHome: binary + "-conflict" }),
    /data director/,
  );
  assert.deepEqual(prompts, []);
  assert.equal(await prepareUpgrade(input), false);
  assert.deepEqual(prompts, [["Create separate space", "Not now"]]);
});

test("explicit isolated profile bypasses active-space selection", () => {
  const env = { AREAL_GUI_USER_DATA: "/tmp/explicit" };
  assert.equal(
    selectActiveSpace({ isPackaged: true }, env, () => {
      throw Error("unexpected CLI");
    }),
    undefined,
  );
  assert.deepEqual(env, { AREAL_GUI_USER_DATA: "/tmp/explicit" });
});

test("unconfirmed activation never continues into the old backend", async (t) => {
  const root = await trackedMkdtemp(join(tmpdir(), "areal-bootstrap-failed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = join(root, "areal");
  await writeFile(
    binary,
    `#!/usr/bin/env node
if (process.argv[3] === 'activate') process.exit(1);
console.log(JSON.stringify(process.argv[3] === 'preflight' ? {kind:'upgradeRequired'} : {state:'prepared'}));
`,
  );
  await chmod(binary, 0o700);
  let exited = false;
  let count = 0;
  const app = {
    isPackaged: true,
    getLocale: () => "en",
    relaunch() {
      throw Error("unexpected relaunch");
    },
    exit() {
      exited = true;
    },
  };
  const dialog = { showMessageBox: async () => ({ response: count++ === 0 ? 0 : 1 }) };
  const handled = await prepareUpgrade({
    app,
    dialog,
    binary,
    profile: join(root, "old"),
    coreHome: join(root, "core"),
    hostHome: join(root, "host"),
    startupError: undefined,
  });
  assert.equal(handled, true);
  assert.equal(exited, true);
});

test("unreadable active space prevents fallback to the old backend", () => {
  const env = {};
  assert.equal(
    selectActiveSpace({ isPackaged: true }, env, () => "/missing-binary"),
    undefined,
  );
  assert.equal(env.AREAL_SPACE_BOOTSTRAP_ERROR, "1");
});

test("selected space clears inherited old configuration and workspace", async (t) => {
  const root = await trackedMkdtemp(join(tmpdir(), "areal-bootstrap-active-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = join(root, "areal");
  await writeFile(
    binary,
    `#!/usr/bin/env node
const path = require('node:path');
const root = process.env.AREAL_TEST_ROOT;
const active = {spaceId:'11111111-1111-4111-8111-111111111111',manifestDigest:'digest'};
console.log(JSON.stringify(process.argv[3] === 'active' ? active : {...active, profile:path.join(root,'profile'),coreHome:path.join(root,'core'),hostHome:path.join(root,'host'),configHome:path.join(root,'host')}));
`,
  );
  await chmod(binary, 0o700);
  const env = {
    PATH: process.env.PATH,
    AREAL_TEST_ROOT: root,
    AREAL_CORE_CONFIG: "/old/config",
    AREAL_HARNESS_CONFIG: "/old/other",
    AREAL_CORE_WORKSPACE: "/old/project",
  };
  assert.equal(
    selectActiveSpace({ isPackaged: true }, env, () => binary),
    join(root, "profile"),
  );
  assert.equal(env.AREAL_HARNESS_HOME, join(root, "host"));
  assert.equal(env.AREAL_CORE_CONFIG, undefined);
  assert.equal(env.AREAL_HARNESS_CONFIG, undefined);
  assert.equal(env.AREAL_CORE_WORKSPACE, undefined);
});

test("marked test roots cannot redirect preflight to a real user profile", async (t) => {
  const root = await realpath(await trackedMkdtemp(join(tmpdir(), "areal-bootstrap-isolated-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "profile"));
  await mkdir(join(root, "core"));
  await mkdir(join(root, "host"));
  await writeFile(
    join(root, ".areal-test-space-root.json"),
    JSON.stringify({ version: 1, testOnly: true }),
    { mode: 0o600 },
  );
  const prior = process.env.AREAL_SPACES_TEST_ROOT;
  process.env.AREAL_SPACES_TEST_ROOT = root;
  t.after(() => {
    if (prior === undefined) delete process.env.AREAL_SPACES_TEST_ROOT;
    else process.env.AREAL_SPACES_TEST_ROOT = prior;
  });
  const app = { isPackaged: true, getLocale: () => "en", relaunch() {}, exit() {} };
  await assert.rejects(
    prepareUpgrade({
      app,
      dialog: {},
      binary: "/not-used",
      profile: "/",
      coreHome: join(root, "core"),
      hostHome: join(root, "host"),
      startupError: undefined,
    }),
    /Invalid isolated upgrade test root/,
  );
});

function useDefaultHomes(t) {
  const variables = [
    "AREAL_HARNESS_SERVICE_HOME",
    "AREAL_HARNESS_HOME",
    "AREAL_CORE_USER_HOME",
    "AREAL_CORE_BIN",
    "HOME",
  ];
  const previous = Object.fromEntries(variables.map((key) => [key, process.env[key]]));
  for (const key of variables) {
    if (key !== "HOME") delete process.env[key];
  }
  t.after(() => {
    for (const key of variables) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  process.env.AREAL_CORE_BIN = "/tmp/areal-fixture";
}

test("packaged Host home is canonical before and after first launch through a symlink", async (t) => {
  const { serviceOptions } = require("../app/src/core/service-config.cjs");
  const root = await realpath(await trackedMkdtemp(join(tmpdir(), "areal-home-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  useDefaultHomes(t);
  const home = join(root, "user");
  await mkdir(home);
  process.env.HOME = join(root, "alias");
  symlinkSync(home, process.env.HOME, "dir");
  const app = { isPackaged: true, getPath: () => home };
  const first = serviceOptions(app).hostHome;
  await mkdir(join(home, ".areal"));
  const second = serviceOptions(app).hostHome;
  assert.deepEqual([first, second], [join(home, ".areal"), join(home, ".areal")]);
});

test("development defaults never share installed Host or configuration homes", (t) => {
  const { serviceOptions } = require("../app/src/core/service-config.cjs");
  useDefaultHomes(t);
  const app = (profile, isPackaged) => ({
    isPackaged,
    getPath: (name) => (name === "userData" ? profile : "/tmp/areal-user"),
  });
  const installed = serviceOptions(app("/tmp/installed-profile", true));
  const first = serviceOptions(app("/tmp/dev-profile-one", false));
  const second = serviceOptions(app("/tmp/dev-profile-two", false));
  assert.notEqual(first.hostHome, installed.hostHome);
  assert.notEqual(first.configHome, installed.configHome);
  assert.notEqual(first.hostHome, second.hostHome);
  assert.equal(first.harnessHome, first.hostHome);
  assert.equal(first.configHome, first.hostHome);
  assert.equal(serviceOptions(app("/tmp/dev-profile-one", false)).hostHome, first.hostHome);
  process.env.AREAL_HARNESS_HOME = "/tmp/explicit-isolated-host";
  assert.equal(
    serviceOptions(app("/tmp/dev-profile-one", false)).hostHome,
    "/tmp/explicit-isolated-host",
  );
});

test("bundle resolution failure is caught before Electron readiness", () => {
  const env = {};
  assert.equal(
    selectActiveSpace({ isPackaged: true }, env, () => {
      throw new Error("bundle corrupt");
    }),
    undefined,
  );
  assert.equal(env.AREAL_SPACE_BOOTSTRAP_ERROR, "1");
});

for (const scenario of ["missing", "crash", "normal", "blocked", "upgradeRequired"]) {
  test("startup gate handles preflight " + scenario, async (t) => {
    const { prepareStartup } = require("../app/src/core/generated/repair-mode.cjs");
    const root = await realpath(await trackedMkdtemp(join(tmpdir(), "areal-startup-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const binary = join(root, "areal");
    if (scenario !== "missing")
      await writeFile(
        binary,
        scenario === "crash"
          ? "#!/bin/sh\nexit 1\n"
          : `#!/bin/sh\n[ "$2" = preflight ] || exit 1\necho '{"kind":"${scenario}"}'\n`,
        { mode: 0o700 },
      );
    const options = { binary, home: root, guiProfile: root, hostHome: root };
    const events = [];
    const repair = scenario === "missing" || scenario === "crash";
    const result = await prepareStartup({
      app: {
        isPackaged: true,
        getLocale: () => "en",
        relaunch: () => events.push("retry"),
        exit: (code) => events.push(code),
        quit: () => events.push("quit"),
      },
      cfg: { serviceOptions: () => options, prepareUpgrade },
      dialog: {
        showMessageBox: async ({ message }) => {
          events.push(message);
          return { response: scenario === "missing" ? 2 : 1 };
        },
      },
      retryNetworkPolicy: async () => {
        events.push("network");
        return { ok: true };
      },
      setupUpdater: () => {
        events.push("updater");
        return { state: () => ({ enabled: true }) };
      },
    });
    assert.equal(result, repair ? undefined : options);
    assert.deepEqual(
      events,
      repair
        ? [
            "network",
            "updater",
            "Repair Mode",
            ...(scenario === "missing" ? ["quit"] : ["retry", 0]),
          ]
        : scenario === "normal"
          ? []
          : ["Start using the new version"],
    );
  });
}
