import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Media } from "./video-qa-bridge.mts";

type Pair = { before: string; after: string; sideBySide: string };

export function writeVideoManifest(
  dir: string,
  input: { recordings: string[] } | { comparisons: Pair[] },
  runId: string = randomUUID(),
) {
  const media: Media[] = [];
  function add(path: string, role: Media["role"] = "implementation") {
    const mediaId = `video-${media.length + 1}`;
    media.push({ mediaId, runId, kind: "video", role, path: resolve(path) });
    return mediaId;
  }
  const compare = "comparisons" in input;
  if (!compare) for (const path of input.recordings) add(path);
  const pairs = compare
    ? input.comparisons.map((file) => ({
        before: add(file.before, "reference"),
        after: add(file.after),
        sideBySide: add(file.sideBySide),
      }))
    : undefined;
  const manifest = { runId, createdAt: new Date().toISOString(), media, pairs };
  writeFileSync(
    join(dir, compare ? "compare-manifest.json" : "media-manifest.json"),
    JSON.stringify(manifest, null, 2),
  );
  return manifest;
}

type FlagValue = (name: string) => string | null;
export async function analyzeComparison(dir: string, flagValue: FlagValue) {
  if (process.argv.includes("--analyze-video"))
    await analyzeVideo(
      JSON.parse(readFileSync(join(dir, "compare-manifest.json"), "utf8")),
      dir,
      flagValue,
    );
}

export async function analyzeVideo(
  manifest: ReturnType<typeof writeVideoManifest>,
  dir: string,
  flagValue: FlagValue,
) {
  if (!process.argv.includes("--analyze-video") || !manifest.media.length) return;
  const { runQA } = await import("../video-qa-runner.mts");
  await runQA({
    runId: manifest.runId,
    media: manifest.media,
    questionId: flagValue("--question-id") ?? "R-FLOW-015",
    task: "Describe visible UI changes over time using only the supplied recordings.",
    backend: flagValue("--backend") ?? "auto",
    exportAuthFile: flagValue("--export-auth-file") ?? undefined,
    out: flagValue("--out-dir") ?? join(dir, "video-qa", randomUUID()),
  });
}
