import { build } from "esbuild";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
await build({
  absWorkingDir: root,
  entryPoints: [
    "src/index.ts",
    "src/host-tool.ts",
    "src/modeBAx.ts",
    "src/modeBTransferState.ts",
    "src/modeBBroker.ts",
    "src/modeBProvider.ts",
    "src/modeBPages.ts",
    "src/modeBPolicy.ts",
    "src/features/annotation.ts",
    "src/features/profile.ts",
    "src/features/transfer.ts",
    "src/features/nativeSave.ts",
  ],
  outdir: "dist",
  outExtension: { ".js": ".cjs" },
  platform: "node",
  target: "node22",
  format: "cjs",
  bundle: true,
  packages: "external",
  sourcemap: true,
  legalComments: "eof",
});

await build({
  absWorkingDir: root,
  entryPoints: ["src/upstream/browserVideoRecorderPreload.ts"],
  outfile: "dist/browserVideoRecorderPreload.cjs",
  platform: "node",
  target: "node22",
  format: "cjs",
  bundle: true,
  packages: "external",
});

await build({
  absWorkingDir: root,
  entryPoints: ["src/electron.ts"],
  outfile: "dist/electron.cjs",
  platform: "node",
  target: "node22",
  format: "cjs",
  bundle: true,
  packages: "external",
  sourcemap: true,
});

// 监督进程只允许固定的 worker 和 Playwright 管道。把闭合命令校验器一并封入受摘要保护的入口。
await build({
  absWorkingDir: root,
  entryPoints: ["src/modeBWorker.ts", "src/modeBTools.ts"],
  outdir: "dist",
  outExtension: { ".js": ".cjs" },
  platform: "node",
  target: "node22",
  format: "cjs",
  bundle: true,
  external: ["playwright-core", "@areal/browser-automation"],
  sourcemap: true,
  legalComments: "eof",
});
