import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { EventEmitter } from "node:events";
import test from "node:test";
import { feedbackWindowBootstrap, runFeedbackJourney } from "./service-feedback-smoke.mjs";

test("the initial document loads before the Host gate and workbench navigation waits for release", async () => {
  const app = new EventEmitter();
  const loads = [];
  const win = { loadURL: async (url) => loads.push(url) };
  const context = { require: () => ({ app }) };
  runInNewContext(feedbackWindowBootstrap, context);
  app.emit("browser-window-created", {}, win);
  const navigation = win.loadURL("areal-ui://app/");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(loads, ["about:blank"]);
  context.startFeedbackWindow();
  await navigation;
  assert.deepEqual(loads, ["about:blank", "areal-ui://app/"]);
});

test(
  "a stalled first window times out at its recorded stage and reaps its worker",
  { timeout: 10000 },
  async (t) => {
    const scratch = await mkdtemp(join(tmpdir(), "feedback-timeout-"));
    t.after(() => rm(scratch, { recursive: true, force: true }));
    const worker = join(scratch, "stalled.mjs");
    await writeFile(
      worker,
      `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    writeFileSync(join(process.argv[2], 'pid'), String(process.pid));
    writeFileSync(join(process.argv[2], 'journey.json'), JSON.stringify({passed:true, checks:["before stall"], errors:[]}));
    process.on('SIGTERM', () => {});
    process.send('opening first window', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0));
  `,
    );
    await assert.rejects(
      runFeedbackJourney(worker, scratch, 1000, 100),
      /timed out.*opening first window/,
    );
    const report = JSON.parse(await readFile(join(scratch, "manifest.json"), "utf8"));
    assert.equal(report.passed, false);
    assert.deepEqual(report.checks, ["before stall"]);
    assert.equal(report.stage, "opening first window");
    const pid = Number(await readFile(join(scratch, "pid"), "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  },
);

test("a completed worker publishes its journey evidence", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "feedback-complete-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const worker = join(scratch, "completed.mjs");
  const evidence = { passed: true, checks: ["project ready"], errors: [] };
  await writeFile(
    worker,
    `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(join(scratch, "journey.json"))}, ${JSON.stringify(JSON.stringify(evidence))});`,
  );
  await runFeedbackJourney(worker, scratch);
  assert.deepEqual(JSON.parse(await readFile(join(scratch, "manifest.json"), "utf8")), evidence);
});
