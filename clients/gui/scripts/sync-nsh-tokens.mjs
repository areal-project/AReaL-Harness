// Thin forwarding shim: canonical implementation lives in scripts/sync-nsh-tokens.mjs.
import { exportNshTokens } from "@areal/ui-tokens/nsh-export";
import { syncNshTokens } from "../../../scripts/sync-nsh-tokens.mjs";

await syncNshTokens({ check: process.argv.includes("--check"), exportNshTokens });
