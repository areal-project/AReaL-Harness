import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
const args = process.argv.slice(2);
const index = args.lastIndexOf("--output");
const output = resolve(index < 0 ? ".scratch/browser-navigation-benchmark" : args[index + 1]);
mkdirSync(output, { recursive: true });
const totals = [];
let passed = false;
try {
  for (const path of ["navigation-recovery.cjs", "wrapped-inline.cjs"]) {
    const start = performance.now();
    execFileSync(process.execPath, [fileURLToPath(new URL(path, import.meta.url))], {
      stdio: "inherit",
    });
    totals.push({ path, elapsedMs: performance.now() - start });
  }
  passed = true;
} finally {
  writeFileSync(
    resolve(output, "RESULT.json"),
    JSON.stringify(
      {
        benchmarkVersion: "browser-navigation-host-v1",
        measurementKind: "worker-journey",
        passed,
        totals,
      },
      null,
      2,
    ),
  );
}
