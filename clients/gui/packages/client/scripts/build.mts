import { build } from "esbuild";
import { fileURLToPath } from "node:url";

await build({
  absWorkingDir: fileURLToPath(new URL("../", import.meta.url)),
  entryPoints: ["src/node/host-client.ts", "src/node/desktop-source.ts"],
  outdir: "dist/node",
  outExtension: { ".js": ".cjs" },
  bundle: true,
  packages: "external",
  platform: "node",
  target: "node22",
  format: "cjs",
  // 原 CommonJS 入口导出可写的普通对象，桌面调用方可替换其中的方法。
  footer: { js: "module.exports = { ...module.exports };" },
});
