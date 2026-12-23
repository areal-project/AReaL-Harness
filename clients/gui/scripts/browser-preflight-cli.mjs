import { checkBrowserPreflight, formatBrowserPreflight } from "./browser-preflight.mjs";

const result = await checkBrowserPreflight({ mode: "browser" });
console.log(formatBrowserPreflight(result));
if (!result.passed) process.exitCode = 1;
