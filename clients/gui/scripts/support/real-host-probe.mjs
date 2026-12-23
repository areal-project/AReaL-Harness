import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  makeFixtureDirectoriesWritable,
  readFixtureHost,
  settleFixtureHostAfterQuit,
} from "../application-cleanup.mjs";
import { until } from "./desktop-fixture.mjs";
import { coreBin, createScene } from "./journey-fixture.mjs";
import { trackedMkdtemp } from "./host-cleanup.cjs";

const execute = promisify(execFile);
export const elapsed = (start) => Math.round(performance.now() - start);

// 两种客户端都检查完整会话，错误只记种类和文件名，不把票据或原始消息写入报告。
export function observePageErrors(page, errors) {
  page.on("pageerror", (error) => errors.push(error.name));
  page.on("console", (message) => {
    if (message.type() === "error")
      errors.push(
        "console.error at " +
          (message.location().url?.split("?")[0].split("/").at(-1) || "workbench"),
      );
  });
}

export async function services(env) {
  return JSON.parse(
    (await execute(coreBin, ["service", "list", "--json"], { env, timeout: 20000 })).stdout,
  );
}

// Host 会脱离测试进程组。退出前同时记录本次浏览器、Host、项目服务和它们的子进程。
async function ownedProcesses(roots, scratch) {
  const { stdout } = await execute("ps", ["-ww", "-axo", "pid=,ppid=,command="], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const rows = stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/, 2).map(Number));
  const pids = new Set(roots.filter((pid) => Number.isSafeInteger(pid) && pid > 1));
  for (const line of stdout.split("\n"))
    if (line.includes(scratch + "/")) pids.add(Number.parseInt(line, 10));
  let size;
  do {
    size = pids.size;
    for (const [pid, parent] of rows) if (pids.has(parent)) pids.add(pid);
  } while (size !== pids.size);
  return [...pids].filter(
    (pid) => pid !== process.pid && rows.some(([current]) => current === pid),
  );
}

export async function runProbe(name, startModel, work) {
  const start = performance.now();
  const report = { name, generations: [], results: [] };
  const scratch = await realpath(await trackedMkdtemp("/tmp/areal-probe-"));
  const errors = [];
  let model;
  const attempt = async (action) => {
    try {
      return await action();
    } catch (error) {
      errors.push(error);
    }
  };
  await attempt(async () => {
    if (process.platform === "darwin") assert.equal(process.env.AREAL_TEST_HOST_KEYCHAIN, "1");
    const baseEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^(AREAL_|OPENAI_|ANTHROPIC_)/.test(key)),
    );
    baseEnv.XDG_CONFIG_HOME = join(scratch, "config");
    baseEnv.XDG_DATA_HOME = join(scratch, "data");
    baseEnv.XDG_CACHE_HOME = join(scratch, "cache");
    model = await startModel();
    const scene = await createScene(name, { scratch, baseEnv });
    const env = await scene.environment("probe", model.port, { extraModels: ["fixture-alt"] });
    if (process.env.AREAL_WEB_UI_ROOT) env.AREAL_WEB_UI_ROOT = process.env.AREAL_WEB_UI_ROOT;
    env.AREAL_TEST_HOST_KEYCHAIN = "1";
    env.OTEL_SDK_DISABLED = "true";
    env.NO_PROXY = env.no_proxy = "localhost,127.0.0.1,::1";
    const generation = async (drive) => {
      const started = performance.now();
      const index = report.generations.length;
      const evidence = join(scratch, "stop-" + index);
      await mkdir(evidence);
      const run = { index };
      report.generations.push(run);
      const teardown = [];
      let original;
      const ready = async () => {
        original = await readFixtureHost(env);
        assert.ok(original?.pid && original.generation);
        Object.assign(run, {
          hostPid: original.pid,
          generation: original.generation,
          startupMs: elapsed(started),
        });
        if (index) assert.notEqual(run.generation, report.generations[index - 1].generation);
      };
      await attempt(() => drive({ ready, onClose: (action) => teardown.unshift(action) }));
      const closing = performance.now();
      const roots = [original?.pid];
      await attempt(async () => {
        const records = await services(env);
        for (const service of records) roots.push(service.hostPid, service.corePid);
        run.cores = records
          .filter((s) => s.state === "ready")
          .map((s) => ({ pid: s.corePid, generation: s.generation }));
        if (!errors.length) {
          assert.ok(run.cores.length, "expected a live Core before teardown");
          const prior = report.generations[index - 1];
          if (prior) {
            assert.notEqual(run.hostPid, prior.hostPid);
            for (const core of run.cores)
              assert.ok(
                !prior.cores.some((old) => old.generation === core.generation),
                "old Core reused",
              );
          }
        }
      });
      // 只在关窗前从本进程找浏览器子进程。失败时回退到服务 PID，避免把轮询的 ps 自身算作残留。
      const pids = await attempt(() => ownedProcesses([process.pid, ...roots], scratch));
      for (const close of teardown) await attempt(close);
      await attempt(async () => {
        const stop = await settleFixtureHostAfterQuit(coreBin, env, evidence, { host: original });
        assert.equal(stop?.state, "completed");
        run.stop = stop.state;
      });
      await attempt(async () => {
        run.recordedPids = pids;
        run.orphans = await until(
          () => ownedProcesses(pids ?? roots, scratch),
          "all recorded processes exited",
          {
            accept: (remaining) => remaining.length === 0,
          },
        );
      });
      run.cleanupMs = elapsed(closing);
      if (errors.length) throw new AggregateError(errors.splice(0), "generation " + index);
    };
    await work({ env, scene, generation, report, model });
  });
  if (model) await attempt(() => model.close());
  if (!errors.length) {
    await attempt(() => makeFixtureDirectoriesWritable(scratch));
    await attempt(() => rm(scratch, { recursive: true }));
  }
  report.wallMs = elapsed(start);
  report.passed = errors.length === 0;
  if (errors.length) report.retainedFixture = scratch;
  console.log(JSON.stringify(report));
  if (process.env.AREAL_PROBE_REPORT)
    await writeFile(process.env.AREAL_PROBE_REPORT, JSON.stringify(report, null, 2), {
      mode: 0o600,
    });
  if (errors.length) throw new AggregateError(errors, name);
}
