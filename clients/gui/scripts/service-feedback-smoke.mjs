import { fork } from "node:child_process";
import { once } from "node:events";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withSmokeDeadline } from "./smoke-deadline.mjs";
import { makeTempDir } from "./support/temp.mjs";

// Electron 先提供空文档供 Playwright 连接。真实导航等 Host 拦截器装好后再放行。
export const feedbackWindowBootstrap = `
const { app } = require('electron');
const gate = new Promise(resolve => { globalThis.startFeedbackWindow = resolve; });
app.once('browser-window-created', (_event, win) => {
  const load = win.loadURL.bind(win);
  const initial = load('about:blank');
  win.loadURL = async (...args) => { await initial; await gate; return load(...args); };
});
`;

export async function runFeedbackJourney(entry, scratch, timeoutMs = 300000, graceMs = 5000) {
  const child = fork(entry, [scratch], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    execArgv: [],
  });
  const exited = once(child, "exit");
  let stage = "starting smoke worker";
  child.on("message", (message) => {
    if (typeof message === "string") stage = message;
  });
  let cancel;
  const interrupted = new Promise((_, reject) => {
    cancel = (signal) => reject(new Error(`interrupted by ${signal}`));
  });
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.once(signal, cancel);
  try {
    const [code, signal] = await withSmokeDeadline(
      "service feedback",
      () => Promise.race([exited, interrupted]),
      timeoutMs,
    );
    if (code !== 0) throw Error(`worker exited with ${signal ?? code}`);
    await rename(join(scratch, "journey.json"), join(scratch, "manifest.json"));
  } catch (error) {
    // Playwright 和夹具先按所有者信号清理；即使子进程事件循环卡死，父进程仍可回收它。
    if (child.exitCode === null && child.signalCode === null && child.kill("SIGTERM")) {
      try {
        await withSmokeDeadline("worker shutdown", () => exited, graceMs);
      } catch {
        child.kill("SIGKILL");
        await exited;
      }
    }
    const reason = `${error.message} (stage: ${stage})`;
    const journey = await readFile(join(scratch, "journey.json"), "utf8")
      .then(JSON.parse)
      .catch((readError) => ({ errors: readError.code === "ENOENT" ? [] : [readError.message] }));
    const firstFailure =
      journey.firstFailure ??
      (await readFile(join(scratch, "first-failure.json"), "utf8")
        .then(JSON.parse)
        .catch(() => ({ stage, message: reason })));
    await writeFile(
      join(scratch, "manifest.json"),
      JSON.stringify(
        {
          ...journey,
          passed: false,
          stage,
          firstFailure,
          errors: [...(journey.errors ?? []), reason],
        },
        null,
        2,
      ) + "\n",
    );
    throw Error(reason, { cause: error });
  } finally {
    for (const signal of signals) process.removeListener(signal, cancel);
  }
}

if (import.meta.main) {
  // 隔离目录归父进程跟踪，子进程被强制退出后仍会清理本次启动的 Host。
  const scratch = await makeTempDir("areal-feedback-");
  console.log("Evidence: " + scratch);
  try {
    await runFeedbackJourney(new URL("./service-feedback-journey.mjs", import.meta.url), scratch);
    console.log("PASS service feedback");
    console.log(JSON.stringify({ passed: true, evidence: scratch, errors: [] }));
  } catch {
    const report = JSON.parse(await readFile(join(scratch, "manifest.json"), "utf8"));
    console.error("FAIL service feedback");
    console.error(JSON.stringify({ passed: false, evidence: scratch, errors: report.errors }));
    process.exitCode = 1;
  }
}
