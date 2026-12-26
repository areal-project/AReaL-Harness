const { test } = require("node:test");
const assert = require("node:assert/strict");
const { symlinkSync } = require("node:fs");
const { mkdir, writeFile, readFile, realpath, rm, readdir } = require("node:fs/promises");
const { trackedMkdtemp } = require("./support/host-cleanup.cjs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { needsRepair } = require("../app/src/core/space-bootstrap.cjs");

test("fresh installed profile uses default paths without invoking the CLI or creating spaces", async (t) => {
  const root = await realpath(await trackedMkdtemp(join(tmpdir(), "fresh-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = { isPackaged: true, getPath: () => root };
  assert.equal(needsRepair(app, {}, assert.fail), false);
  const { configureUserData } = require("../app/src/core/service-config.cjs");
  let profile;
  configureUserData(
    {
      ...app,
      setPath: (_, value) => {
        profile = value;
      },
    },
    {},
  );
  assert.equal(profile, join(root, "AReaL Harness GUI"));
  assert.deepEqual(await readdir(root), []);
});

test("damaged pointer or orphan short home blocks before owner, settings and single-instance lock", async (t) => {
  const root = await realpath(await trackedMkdtemp(join(tmpdir(), "repair-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = { isPackaged: true, getPath: () => root };
  const long = join(
    root,
    process.platform === "darwin"
      ? "Library/Application Support/AReaL Harness Spaces"
      : ".local/share/areal-spaces",
  );
  await mkdir(long, { recursive: true });
  await writeFile(join(long, "active.json"), "{broken");
  const binary = join(root, "check");
  await writeFile(
    binary,
    `#!/bin/sh
[ "$#" = 2 ] && [ "$1" = host ] && [ "$2" = converge-spaces ] || exit 1
echo '{"status":"repairRequired"}'
`,
    { mode: 0o700 },
  );
  assert.equal(
    needsRepair(app, {}, () => binary),
    true,
  );
  assert.equal(
    needsRepair(app, {}, () => {
      throw new Error("missing CLI");
    }),
    true,
  );
  assert.equal(await readFile(join(long, "active.json"), "utf8"), "{broken");
  await rm(long, { recursive: true });
  await mkdir(join(root, ".areal/spaces/old"), { recursive: true });
  assert.equal(
    needsRepair(app, {}, () => binary),
    true,
  );
  await writeFile(
    binary,
    `#!/bin/sh
[ "$#" = 2 ] && [ "$1" = host ] && [ "$2" = converge-spaces ] || exit 1
echo '{"status":"ready"}'
`,
  );
  assert.equal(
    needsRepair(app, {}, () => binary),
    false,
  );
  const main = await readFile(join(__dirname, "../app/src/core/main.cjs"), "utf8");
  const check = main.indexOf("if (cfg.needsRepair(app))");
  assert.ok(check > 0);
  for (const call of [
    "cfg.configureUserData(app)",
    "createOwner(app.",
    'readShellPreferences(app.getPath("userData"), cfg.hostHome(app))',
    "app.requestSingleInstanceLock()",
  ])
    assert.ok(main.indexOf(call) > check);
  const { repairSpaces } = require("../app/src/core/generated/repair-mode.cjs");
  const events = [];
  await repairSpaces(
    { getLocale: () => "en", exit: () => events.push("exit"), relaunch: assert.fail },
    {
      showMessageBox: async (dialog) => {
        assert.match(dialog.detail, /host converge-spaces --confirm/);
        return { response: 0 };
      },
    },
  );
  assert.deepEqual(events, ["exit"]);
});

test("development and explicit homes never inspect the installed home", () => {
  for (const key of [
    "AREAL_HARNESS_HOME",
    "AREAL_HARNESS_SERVICE_HOME",
    "AREAL_CORE_HOME",
    "AREAL_CORE_USER_HOME",
    "AREAL_GUI_USER_DATA",
  ]) {
    const env = { [key]: "/isolated" };
    assert.equal(needsRepair({ isPackaged: true, getPath: assert.fail }, env, assert.fail), false);
    assert.deepEqual(env, { [key]: "/isolated" });
  }
  assert.equal(needsRepair({ isPackaged: false, getPath: assert.fail }, {}, assert.fail), false);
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
  process.env.HOME = "/tmp/areal-fixture-user";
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
  const { hostEnvironment } = require("@areal/client/node");
  const env = hostEnvironment(first.hostHome, {});
  assert.equal(env.AREAL_HARNESS_HOME, first.hostHome);
  assert.equal(env.AREAL_HARNESS_SERVICE_HOME, first.hostHome);
  assert.equal(first.home, join(first.hostHome, "workbench", "native"));
  assert.equal(first.configHome, first.hostHome);
  assert.equal(serviceOptions(app("/tmp/dev-profile-one", false)).hostHome, first.hostHome);
  process.env.AREAL_HARNESS_HOME = "/tmp/explicit-isolated-host";
  assert.equal(
    serviceOptions(app("/tmp/dev-profile-one", false)).hostHome,
    "/tmp/explicit-isolated-host",
  );
});

for (const scenario of ["missing", "crash", "normal"]) {
  test("startup gate handles CLI " + scenario, async (t) => {
    const { prepareStartup } = require("../app/src/core/generated/repair-mode.cjs");
    const root = await realpath(await trackedMkdtemp(join(tmpdir(), "areal-startup-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const binary = join(root, "areal");
    if (scenario !== "missing")
      await writeFile(
        binary,
        scenario === "crash"
          ? "#!/bin/sh\nexit 1\n"
          : `#!/bin/sh\n[ "$1" = --version ] || exit 1\n`,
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
      cfg: { serviceOptions: () => options },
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
        : [],
    );
  });
}
