import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const app = fileURLToPath(new URL("../app", import.meta.url));
const rendererIndex = fileURLToPath(new URL("../renderer/dist/index.html", import.meta.url));
const require = createRequire(new URL("../app/package.json", import.meta.url));
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
// 缺少 renderer 静态产物时立刻提示完整构建命令，避免 Electron 空等后落入 STARTUP_PRESENT_TIMEOUT 离线恢复页。
if (!env.AREAL_GUI_DEV_URL?.trim() && !existsSync(rendererIndex)) {
  console.error(
    `Missing built renderer at ${rendererIndex}.\n` +
      `Run \`pnpm --dir clients/gui run build\` (build:desktop alone does not build renderer/dist), ` +
      `or set AREAL_GUI_DEV_URL when using \`pnpm --dir clients/gui run dev:renderer\`.`,
  );
  process.exit(1);
}
const child = spawn(require("electron"), [app, ...process.argv.slice(2)], {
  stdio: "inherit",
  env,
});
child.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
