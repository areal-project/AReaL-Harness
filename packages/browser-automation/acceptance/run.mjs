import { fileURLToPath } from "node:url";

(await import("node:child_process")).execFileSync(
  process.execPath,
  [
    fileURLToPath(
      new URL("../../../clients/gui/scripts/automation-core-smoke.mjs", import.meta.url),
    ),
    "--suite",
    "browser",
  ],
  { stdio: "inherit" },
);
