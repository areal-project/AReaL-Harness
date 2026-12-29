import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import ledger from "./escape-ledger.json" with { type: "json" };

const { values } = parseArgs({
  options: {
    out: { type: "string", default: resolve(import.meta.dirname, "../.nsh/mutations") },
    "check-open-baselines": { type: "boolean" },
  },
});
const out = resolve(values.out),
  repo = resolve(import.meta.dirname, "../../..");
const exec = promisify(execFile);
const git = async (...args) => (await exec("git", args, { cwd: repo })).stdout.trim();
const patches = [
  [
    "M1",
    "features/settings/controls/editors.ts",
    `const active = await host.activateProject(target.projectId, current);
        requireValue(current() && active.connectionId === target.connectionId && active.serviceGeneration);
        return host.settingsRequest({ ...target, serviceGeneration: active.serviceGeneration }, call);`,
    "return p.request(call);",
    "J4.session",
  ],
  [
    "M2",
    "features/settings/pages/CloudAndTrajectoryPages.tsx",
    "title={/^[a-f0-9-]{9,}$/i.test(row.id) ? row.id.slice(0, 8) : row.id}",
    "title={statusText(row.id)}",
    "J4.trajectory",
  ],
  [
    "M3",
    "transports/localHostTransport.ts",
    `if (!closed && socket === active.ws && settledReceiptError(error, commandId))
          return { status: "rejected", code: error.code, message: error.rpcMessage ?? error.code };`,
    "",
    "J4.receipt",
  ],
  [
    "M4",
    "features/settings/pages/MobileAndLabsPages.tsx",
    `controller().control({
                          operation: "approve", id, projects: [projectId], preset: "Observer",
                        })`,
    `controller().approve({ requestId: id, scopes: ["observe"] })`,
    "J4.mobile",
  ],
  [
    "M5",
    "features/settings/pages/CloudAndTrajectoryPages.tsx",
    "checked={feedbackObj().opted_in === true}",
    "checked={(feedbackObj() as { enabled?: boolean }).enabled === true}",
    "J4.feedback",
  ],
  [
    "M6",
    "features/chat/ChatFeature.tsx",
    "if (!await workflow.ensureLive(syncSnapshot) || disposed || !stageAComposer ||",
    "if (disposed || !stageAComposer ||",
    "J2.wake",
  ],
  [
    "M8",
    "features/settings/NativeSettingsWindow.tsx",
    'class="flex-1 flex-row bg-background"',
    'class="flex-1 flex-row bg-muted"',
    "G7.childTheme",
  ],
  [
    "M9",
    "features/chat/ChatFeature.tsx",
    'class="w-[62px] flex-row items-center justify-end gap-1.5"',
    'class="flex-row items-center justify-end gap-1.5"',
    "G3.shift",
  ],
  [
    "M10",
    "features/chat/ChatFeature.tsx",
    "{turn && props.capabilities.canInterrupt ? (",
    "{turn && composerState().draft.length > 0 && props.capabilities.canInterrupt ? (",
    "G4.interrupt",
  ],
  [
    "M11",
    "features/chat/ChatFeature.tsx",
    "equals: props.demo ? undefined : onlyReplyText",
    "equals: false",
    "G4.mounts",
  ],
  [
    "M12",
    "features/chat/ChatFeature.tsx",
    '<View class="absolute h-0 w-0">',
    '<View class={openOverlay() === "none" ? "absolute h-0 w-0" : "h-[1px]"}>',
    "G5.popovers",
  ],
].map(([id, file, target, replacement, killer]) => ({ id, file, target, replacement, killer }));
const opens = ledger.filter((row) => row.status === "baseline_open");
assert.deepEqual(
  opens.map((row) => row.mutationId),
  ["M7", "M13"],
);
assert.equal(ledger.length, 13);
for (const [idx, row] of ledger.entries()) {
  assert.equal(row.id, "ESC-2026-" + String(idx + 1).padStart(3, "0"));
  assert.equal(row.mutationId, "M" + (idx + 1));
  assert.match(row.date, /^\d{4}-\d\d-\d\d$/);
  assert(["dogfooding", "pr-review", "twin-app-l2", "user-report"].includes(row.source));
  assert(row.pr === null || Number.isInteger(row.pr));
  for (const field of ["summary", "whyEscaped", "rootCause", "regressionGate", "defectClass"])
    assert(row[field]?.trim());
  if (opens.includes(row)) continue;
  assert.equal(row.status, "ratcheted");
  const patch = patches.find((p) => p.id === row.mutationId);
  assert(row.regressionGate.endsWith("#" + patch.killer));
  assert(row.rootCause.startsWith("clients/nsh/" + patch.file + ":"));
}
const head = await git("rev-parse", "HEAD");
const temp = await realpath(await mkdtemp("/tmp/nsh-mut-")),
  tree = join(temp, "tree");
const cwd = join(tree, "clients/nsh");
const runnerEnv = {
  ...process.env,
  PWD: cwd,
  NODE_PATH: join(repo, "node_modules"),
  AREAL_TEST_BIN_DIR: resolve(process.env.AREAL_TEST_BIN_DIR ?? join(repo, "target/debug")),
  AREAL_CORE_HOME: join(temp, "core"),
  AREAL_HARNESS_HOME: join(temp, "home"),
  AREAL_HARNESS_SERVICE_HOME: join(temp, "service"),
  AREAL_GUI_USER_DATA: join(temp, "gui"),
};
delete runnerEnv.AREAL_NSH_TICKET_FILE;
const score = { head, baseline: [], mutations: [], total: patches.length, killed: 0 };
const save = () =>
  writeFile(join(out, "mutation-scorecard.json"), JSON.stringify(score, null, 2) + "\n");
// 这三项的边界输入属于独立原生用例。仅在注入对应故障时筛选，避免将其他旅程的异常归给它们。
const fixtureTests = new Map([
  ["M1", "J4 stopped session activation"],
  ["M2", "J4 trajectory row labels"],
  ["M4", "J4 remote peer approval"],
]);
// 阶段名无法区分打开菜单失败和提交 Plan 后未唤醒等不同原因。必须同时命中故障特征。
const symptoms = {
  M1: "missing activate:project before inspect",
  M2: "distinct short trajectory labels missing: 2 scrubbed",
  M3: "native.receipt returned stillUnknown instead of rejected",
  M4: "id:settings.mobile.approve.req-ipad-1` gone never happened",
  M5: "settings.trajectory.feedback.switch unchecked despite opted_in=true",
  M6: "id:composer.mode.planExit` showing never happened",
  M8: "Settings child did not resolve the application background",
  M9: "G3 toolbar shift",
  M10: "composer.interrupt missing",
  M11: "G4 excess mounts",
  M12: "G5 list moved for",
};
async function fixtureProbe(dir, filter) {
  const wrapper = await mkdtemp(join(cwd, ".nsh/l1/fixture-"));
  const config = { wrapper, out: dir, cold: "", thread: "", plugin: "" };
  const env = {
    ...runnerEnv,
    AREAL_CORE_HOME: join(wrapper, "core"),
    AREAL_HARNESS_HOME: join(wrapper, "home"),
    AREAL_HARNESS_SERVICE_HOME: join(wrapper, "service"),
    AREAL_GUI_USER_DATA: join(wrapper, "gui"),
  };
  try {
    const file = join(wrapper, "fixture.test.tsx");
    await writeFile(
      file,
      `import { journeys } from "../../../verification/L1Journeys.test.tsx"; journeys(${JSON.stringify(config)});`,
    );
    const result = await exec(
      "scripts/nsh.sh",
      ["test", "--target", "macos", "--headless", "--filter", filter, file],
      { cwd, env, maxBuffer: 4 * 1024 * 1024 },
    ).catch((e) => e);
    const log = result.stdout + "\n" + result.stderr;
    await writeFile(join(dir, "probe.log"), log);
    const events = log
      .split(/\r?\n/)
      .filter((line) => line.startsWith("L1_EVENT "))
      .map((line) => JSON.parse(line.slice(9)));
    assert.equal(events.length, 1, filter + " needs exactly one result");
    assert(log.includes(filter));
    const code = result.code ?? 0;
    const report = { filter, status: code === 0 ? "PASS" : "FAIL", ...events[0] };
    await writeFile(join(dir, "fixture-report.json"), JSON.stringify(report, null, 2) + "\n");
    return { report, code };
  } finally {
    await rm(wrapper, { recursive: true, force: true });
  }
}
async function probe(name) {
  const dir = join(out, name);
  await mkdir(dir, { recursive: true });
  if (fixtureTests.has(name)) return fixtureProbe(dir, fixtureTests.get(name));
  await rm(join(dir, "run-1/l1-report.json"), { force: true });
  const result = await exec(
    process.execPath,
    ["verification/l1-real-host.mjs", "--out", dir, "--check-open-baselines"],
    {
      cwd,
      env: runnerEnv,
      maxBuffer: 4 * 1024 * 1024,
    },
  ).catch((e) => e);
  await writeFile(join(dir, "probe.log"), result.stdout + result.stderr);
  const report = JSON.parse(await readFile(join(dir, "run-1/l1-report.json"), "utf8"));
  assert.equal(report.lingering.length, 0);
  assert.equal(report.cleanup, true);
  return { report, code: result.code ?? 0 };
}
let attached = false;
try {
  await mkdir(out, { recursive: true });
  await git("worktree", "add", "--detach", tree, head);
  attached = true;
  // 新 worktree 需要先按自身绝对路径链接两个原生运行器，预热不计入旅程耗时。
  for (const flags of [[], ["--target", "macos", "--headless"]]) {
    const warm = join(cwd, "verification/l1-warm.test.tsx");
    try {
      // 空测试只做链接。离线挂载真实 Composer，让新工作树也完成首次字体、布局与窗口初始化。
      await writeFile(
        warm,
        `import { open, test } from "nsh/test";
        test("warm up", async () => {
          const app = await open("./L1Stream.tsx", { platform: "macos", width: 1280, height: 860 });
          await app.waitFor("id:chat.turn/turn-c-running/a-c-2");
        });`,
      );
      await exec("scripts/nsh.sh", ["test", ...flags, "verification/l1-warm.test.tsx"], {
        cwd,
        env: runnerEnv,
        maxBuffer: 4 * 1024 * 1024,
      });
    } finally {
      await rm(warm, { force: true });
    }
  }
  const clean = await probe("clean");
  assert.equal(clean.code, 0, "clean L1 failed");
  assert.equal(clean.report.status, "PASS");
  for (const row of opens) {
    const evidence = clean.report.baselines.find((b) => b.id === row.mutationId);
    assert(evidence?.detected && row.regressionGate.endsWith("#" + evidence.killer));
    score.baseline.push(evidence);
  }
  await save();
  if (!values["check-open-baselines"])
    for (const p of patches) {
      const file = join(cwd, p.file),
        original = await readFile(file, "utf8");
      assert.equal(original.split(p.target).length, 2, p.id + " target drift");
      try {
        await writeFile(
          file,
          original.replace(p.target, () => p.replacement),
        );
        const { code, report } = await probe(p.id);
        const killed =
          code === 1 &&
          report.status === "FAIL" &&
          report.killer === p.killer &&
          report.error?.includes(symptoms[p.id]);
        const row = {
          id: p.id,
          expected: p.killer,
          filter: report.filter ?? null,
          actual: report.killer,
          verdict: killed ? "KILLED" : code === 0 ? "SURVIVED" : "INVALID",
          evidence: report.error,
        };
        score.mutations.push(row);
        if (killed) score.killed++;
        console.log(JSON.stringify(row));
        await save();
      } finally {
        await writeFile(file, original);
      }
    }
  if (!values["check-open-baselines"]) {
    score.mutation_kill_rate = score.killed / score.total;
    await save();
    assert.equal(score.killed, score.total);
  }
} finally {
  if (attached) await git("worktree", "remove", "--force", tree);
  await rm(temp, { recursive: true, force: true });
}
