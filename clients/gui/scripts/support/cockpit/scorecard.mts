import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Failure } from "./plan.mts";

export type Sample = {
  durationMs: number;
  failure: Failure | null;
  mutation: "caught" | "missed" | "absent";
  cleanupFailures: number;
  releaseExclusionClean: boolean;
};

export function mutationOutcome(facts: { id: string; status: string }[]): Sample["mutation"] {
  const mutation = facts.find((fact) => fact.id === "mutation");
  if (!mutation || mutation.status === "pending") return "absent";
  return mutation.status === "passed" ? "caught" : "missed";
}

function distribution(values: number[]) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
  return { n: sorted.length, p50: percentile(0.5), p95: percentile(0.95) };
}

// 同一命令的首次完整执行为冷样本，后续执行复用构建与磁盘缓存，每次单独启动浏览器。
export function summarize(samples: Sample[]) {
  assert(samples.length > 0 && samples.length <= 10);
  const signatures = samples.map(({ failure }) =>
    failure ? JSON.stringify([failure.kind, failure.action, failure.assertionId]) : null,
  );
  const first = signatures.findIndex(Boolean);
  const repeats = first < 0 ? [] : signatures.slice(first + 1);
  return {
    durationsMs: samples.map((s) => s.durationMs),
    coldMs: distribution([samples[0].durationMs]),
    warmMs: distribution(samples.slice(1).map((s) => s.durationMs)),
    mutationCatchRate: {
      caught: samples.filter((s) => s.mutation === "caught").length,
      total: samples.filter((s) => s.mutation !== "absent").length,
    },
    firstFailureRepro: repeats.length ? repeats.every((s) => s === signatures[first]) : null,
    flakeCount: signatures.filter((s) => s !== signatures[0]).length,
    cleanupFailures: samples.reduce((sum, s) => sum + s.cleanupFailures, 0),
    releaseExclusionClean: samples.every((s) => s.releaseExclusionClean),
  };
}

export type Series = { samples: Sample[]; reportPath?: string };

export async function measure(
  runs: string | undefined,
  execute: (series: Series) => Promise<number>,
  path = process.env.AREAL_JOURNEY_REPORT,
) {
  assert(runs === undefined || /^([1-9]|10)$/.test(runs));
  const samples: Sample[] = [];
  let status = 0;
  const count = Number(runs ?? 1);
  const aggregate = path && count > 1 ? resolve(path) : undefined;
  let selected = 1;
  for (let i = 1; i <= count; i++) {
    const reportPath = aggregate ? join(dirname(aggregate), "run-" + i, "report.json") : path;
    const result = await execute({ samples, reportPath });
    if (!status) selected = i;
    status = Math.max(status, result);
    if (status === 2 || samples.at(-1)?.cleanupFailures) break;
  }
  // 多轮显式报告保留首败及其证据；全部通过时展示最后一轮。各轮报告独立留存。
  if (aggregate) {
    const directory = "run-" + selected;
    const report = JSON.parse(
      await readFile(join(dirname(aggregate), directory, "report.json"), "utf8"),
    );
    for (const row of [...report.facts, report.cleanup])
      row.evidence = row.evidence.map((name: string) => join(directory, name));
    report.scorecard = summarize(samples);
    await writeFile(aggregate, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  }
  return status;
}
