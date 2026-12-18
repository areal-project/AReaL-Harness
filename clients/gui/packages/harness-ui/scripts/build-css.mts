import { access, cp, readFile } from "node:fs/promises";

await cp("src", "dist", {
  recursive: true,
  filter: (path) => !path.includes(".") || path.endsWith(".css"),
});

// 按需加载的业务样式不经过组合入口，构建时逐个核对导出目标。
const manifest = JSON.parse(await readFile("package.json", "utf8"));
for (const [entry, target] of Object.entries(manifest.exports)) {
  if (!entry.endsWith(".css")) continue;
  if (typeof target !== "string") throw new Error(`Missing CSS export: ${entry}`);
  await access(target);
}
