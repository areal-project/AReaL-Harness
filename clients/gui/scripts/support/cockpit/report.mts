import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile, appendFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { coreBin, gui } from "../journey-fixture.mjs";
import { attempt, preflight, environment, type Result } from "./live.mts";
import { hash, validatePlan, type Plan, type Failure } from "./plan.mts";
import { duplicateDetected, minimizePlan } from "./minimize.mts";
import { cleanScenario } from "./cleanup.mts";
import { checkRelease } from "./release.mts";

function identity() {
  const data = JSON.parse(process.env.AREAL_VERIFICATION_IDENTITY ?? "{}");
  assert(data && typeof data === "object" && !Array.isArray(data));
  assert(JSON.stringify(data).length < 8192);
  function safe(record: object) {
    for (const [key, value] of Object.entries(record)) {
      assert(
        /^[a-zA-Z][a-zA-Z0-9]*$/.test(key) && !/secret|password|token|ticket|prompt/i.test(key),
      );
      if (value && typeof value === "object") safe(value);
      else assert(value === null || /^[a-zA-Z0-9_.:-]{1,160}$/.test(String(value)));
    }
  }
  safe(data);
  return data;
}

async function builds() {
  await preflight();
  const root = await mkdtemp("/tmp/ck-check-");
  try {
    const receipt = join(root, "build.json");
    const env = environment(root);
    await mkdir(env.HOME, { recursive: true });
    await mkdir(env.TMPDIR);
    try {
      execFileSync(
        "python3",
        [
          join(gui, "../../scripts/verification.py"),
          "doctor",
          "--core",
          resolve(coreBin),
          "--report",
          receipt,
        ],
        { env, stdio: "ignore", timeout: 60000 },
      );
    } catch {
      throw Error("missing-matching-build");
    }
    const { passed, build } = JSON.parse(await readFile(receipt, "utf8"));
    assert(passed, "missing-matching-build");
    return {
      core: build.core.inputHash,
      renderer: build.renderer.inputHash,
      binary: build.core.files.areal,
      outputs: hash(JSON.stringify(build.renderer.files)),
      release: await checkRelease(),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export function verdict(result: Result): Failure | null {
  const stats = result.stats;
  const clean = cleanScenario(result.cleanup);
  if (!clean || !stats || stats.invalid || stats.hits !== 1)
    return {
      kind: "infrastructure",
      assertionId: !clean ? "cleanup" : "fault",
      action: result.stage,
    };
  if (result.failure) return result.failure;
  if (!result.passed || result.stage !== "done")
    return { kind: "infrastructure", action: result.stage, assertionId: "incomplete" };
  if (stats.dispatches !== 1)
    return { kind: "business", action: "V", assertionId: "singleDispatch" };
  return null;
}

export async function execute(plans: Plan[], signal: AbortSignal, shrink = false) {
  const runId = randomUUID();
  const reportPath = resolve(
    process.env.AREAL_JOURNEY_REPORT ?? join(gui, "../../target/cockpit", runId, "report.json"),
  );
  const out = dirname(reportPath);
  await mkdir(out, { recursive: true, mode: 0o700 });
  const write = (name: string, value: unknown) =>
    writeFile(join(out, name), JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  const inputs = plans.map(validatePlan);
  const terminalFacts = inputs.map((p) => p.variant);
  const facts = terminalFacts.map((id) => ({ id, status: "pending", evidence: [] as string[] }));
  const attempts: {
    browserVersion?: string;
    ordinal: number;
    variant: string;
    steps: number;
    planHash: string;
    stage: string;
    failure: Failure | null;
    stats: Result["stats"];
    requests: Result["requests"];
    durationMs: number;
  }[] = [];
  const report = {
    schemaVersion: 1,
    locale: "zh-CN",
    viewport: { width: 1440, height: 900 },
    journeyId: "lost-send-stream",
    mode: "live",
    runId,
    identity: identity(),
    facts,
    terminalFacts,
    firstFailure: null as Failure | null,
    reached: [] as string[],
    unreached: [...terminalFacts] as string[],
    cleanup: { status: "pending", evidence: [] as string[] },
    status: "blocked",
    attempts,
    build: undefined as Awaited<ReturnType<typeof builds>> | undefined,
  };
  const cleanups: Result["cleanup"][] = [];
  const roots = new Set<string>();
  const events = join(out, "events.ndjson");
  let stage = "preflight";
  let sequence = 0;
  async function run(plan: Plan) {
    signal.throwIfAborted();
    const ordinal = cleanups.length + 1;
    const start = performance.now();
    const result = await attempt(plan, signal, ordinal);
    cleanups.push(result.cleanup);
    assert(!roots.has(result.root));
    roots.add(result.root);
    const failure = verdict(result);
    report.attempts.push({
      browserVersion: result.browserVersion,
      ordinal,
      variant: plan.variant,
      steps: plan.steps.length,
      planHash: hash(JSON.stringify(plan)),
      stage: result.stage,
      failure,
      stats: result.stats,
      requests: result.requests,
      durationMs: Math.round(performance.now() - start),
    });
    const counters = new Map<string, number>();
    let connection = 0;
    let active = false;
    for (const event of result.events ?? []) {
      const sourceSequence = (counters.get(event.source) ?? 0) + 1;
      counters.set(event.source, sourceSequence);
      if (event.event === "hello") connection++;
      if (event.event === "active") active = true;
      assert(sequence < 1024);
      await appendFile(
        events,
        JSON.stringify({
          runId,
          ordinal,
          sequence: ++sequence,
          sourceSequence,
          connection,
          hostGeneration: "H1",
          ...(active ? { turn: "U" } : {}),
          ...(event.step !== "T"
            ? { operation: "S", project: "P", serviceGeneration: "G1", workspace: "W", thread: "T" }
            : {}),
          ...event,
        }) + "\n",
      );
    }
    return result;
  }
  try {
    await write("plan.json", inputs[0]);
    await writeFile(events, "", { flag: "wx", mode: 0o600 });
    report.build = await builds();
    for (const [index, plan] of inputs.entries()) {
      stage = plan.variant;
      const name = index === 0 ? "plan.json" : stage + "-plan.json";
      if (index !== 0) await write(name, plan);
      report.reached.push(stage);
      report.unreached.shift();
      const fact = facts[index];
      fact.evidence = [name, "events.ndjson"];
      fact.status = "failed";
      const result = await run(plan);
      if (shrink && plan.variant === "mutation" && duplicateDetected(result)) {
        stage = "minimize";
        const minimum = await minimizePlan(plan, result, run);
        assert(minimum.steps.length < plan.steps.length);
        stage = "confirm";
        assert(duplicateDetected(await run(minimum)));
        await write("smallest-plan.json", minimum);
        fact.evidence.push("smallest-plan.json");
      } else {
        report.firstFailure = verdict(result);
        if (report.firstFailure) break;
        assert(!shrink || plan.variant !== "mutation");
      }
      fact.status = "passed";
    }
    signal.throwIfAborted();
  } catch (error) {
    const id =
      error instanceof Error &&
      /^(missing-[a-z-]+|production-cockpit-exposure|unprivileged-user-required)$/.test(
        error.message,
      )
        ? error.message
        : "incomplete";
    report.firstFailure ??= { kind: "infrastructure", action: stage, assertionId: id };
  }
  await write("cleanup.json", cleanups);
  const clean = cleanups.length > 0 && cleanups.every(cleanScenario);
  report.cleanup = { status: clean ? "passed" : "failed", evidence: ["cleanup.json"] };
  report.status =
    report.firstFailure?.kind === "infrastructure"
      ? "blocked"
      : report.firstFailure || !clean
        ? "failed"
        : "passed";
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  console.log(
    JSON.stringify({
      runId,
      mode: report.mode,
      status: report.status,
      firstFailure: report.firstFailure,
      cleanup: report.cleanup.status,
      attempts: report.attempts.map(({ variant, steps, stats, failure }) => ({
        variant,
        steps,
        stats,
        failure,
      })),
    }),
  );
  return report.status === "passed" ? 0 : report.status === "blocked" ? 2 : 1;
}
