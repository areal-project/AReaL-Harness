// 外站页面无法独立证明站点计数和草稿归属。合成搜索必须显式选择，避免误报外站通过。
if (process.env.AREAL_BROWSER_LOCAL_SEARCH !== "1")
  throw Error(
    "Live Google acceptance requires an attended browser. For local native GET checks set AREAL_BROWSER_LOCAL_SEARCH=1.",
  );
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
execFileSync(
  process.execPath,
  ["--test", fileURLToPath(new URL("browser-observation-privacy.test.cjs", import.meta.url))],
  { stdio: "inherit" },
);
