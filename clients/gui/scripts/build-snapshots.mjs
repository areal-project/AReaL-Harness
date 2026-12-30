import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(new URL("../packages/browser-data/package.json", import.meta.url));
const { build, transformSync } = require("esbuild");
const gui = fileURLToPath(new URL("..", import.meta.url));
// Main 的 TypeScript 都从这里构建成 CommonJS，产物进 src 内已忽略的 build/ 或 generated/，
// 原 .cjs 照常 require 产物。新 TS 文件必须从下面某个入口可达，否则构建失败。
const results = [];
results.push(
  await build({
    metafile: true,
    absWorkingDir: gui,
    entryPoints: ["app/src/core/snapshots/DesktopSnapShots.ts"],
    outdir: "app/src/core/snapshots/build",
    outExtension: { ".js": ".cjs" },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron", "@areal/workbench/desktop-contract/snapshots"],
  }),
);
// SnapShotAccessibilityWorker 会经 asarUnpack 解包到 app.asar.unpacked 并以 ELECTRON_RUN_AS_NODE 独立拉起，
// 运行时只能解析 node 内置模块与同在 app.asar.unpacked 中的原生依赖 @crowecawcaw/xa11y；
// 纯 JS 契约 @areal/workbench/desktop-contract/snapshots 必须内联进 worker 产物，避免启动时报 MODULE_NOT_FOUND。
results.push(
  await build({
    metafile: true,
    absWorkingDir: gui,
    entryPoints: ["app/src/core/snapshots/SnapShotAccessibilityWorker.ts"],
    outdir: "app/src/core/snapshots/build",
    outExtension: { ".js": ".cjs" },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["@crowecawcaw/xa11y"],
  }),
);
results.push(
  await build({
    metafile: true,
    absWorkingDir: gui,
    entryPoints: [
      "app/src/ipc/host-ticket.ts",
      "app/src/ipc/window-close.ts",
      "app/src/ipc/provider-key.ts",
    ],
    outdir: "app/src/ipc/generated",
    outExtension: { ".js": ".cjs" },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron", "@areal/client/node"],
    loader: { ".html": "text" },
  }),
);
results.push(
  await build({
    metafile: true,
    absWorkingDir: gui,
    entryPoints: [
      "app/src/core/native-parent.ts",
      "app/src/core/shell-prefs.ts",
      { in: "app/src/update/install-fence.ts", out: "install-fence" },
    ],
    outdir: "app/src/core/generated",
    outExtension: { ".js": ".cjs" },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["@areal/client/node", "@areal/workbench/desktop-contract/library-media"],
  }),
);
results.push(
  await build({
    metafile: true,
    absWorkingDir: gui,
    entryPoints: [
      "app/src/core/bundle-guard.ts",
      "app/src/core/window-controller.ts",
      "app/src/core/quit-coordinator.ts",
      "app/src/core/repair-mode.ts",
      "app/src/core/desktop-ipc-handlers.ts",
    ],
    outdir: "app/src/core/generated",
    outExtension: { ".js": ".cjs" },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: [
      "electron",
      "@areal/*",
      "../*.cjs",
      "../../*.cjs",
      "../../ipc/generated/*.cjs",
      "../../update/*.cjs",
    ],
  }),
);
const built = new Set(results.flatMap((result) => Object.keys(result.metafile.inputs)));
const { readdirSync, readFileSync } = await import("node:fs");
const orphans = readdirSync(`${gui}/app/src`, { recursive: true })
  .map((path) => `app/src/${path}`)
  .filter((path) => path.endsWith(".ts") && !path.endsWith(".d.ts") && !built.has(path))
  // 只有类型的文件（供 JSDoc import() 引用）没有运行时产物，不需要入口。
  .filter(
    (path) =>
      transformSync(readFileSync(`${gui}/${path}`, "utf8"), { loader: "ts" }).code.trim() !== "",
  );
if (orphans.length)
  throw new Error(`Main TypeScript not reachable from a build entry: ${orphans.join(", ")}`);
