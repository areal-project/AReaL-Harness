import { build } from "vite";
import tailwind from "@tailwindcss/vite";
import { transform } from "lightningcss";
import postcss from "postcss";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyStandaloneCss } from "./verify-standalone-css.mts";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

function compareAscii(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** 固定顺序无关的顶层 @property / @keyframes 声明，防止跨平台或重复构建出现字节漂移。 */
export function canonicalizeStandaloneCss(css: string): string {
  const tree = postcss.parse(css);
  const properties = [];
  const keyframes = [];
  const others = [];
  for (const node of tree.nodes) {
    if (node.type === "atrule" && node.name === "property") {
      properties.push(node);
    } else if (node.type === "atrule" && node.name === "keyframes") {
      keyframes.push(node);
    } else {
      others.push(node);
    }
  }
  properties.sort((a, b) => compareAscii(a.params, b.params));
  keyframes.sort((a, b) => compareAscii(a.params, b.params));
  tree.nodes = [...others, ...keyframes, ...properties];
  return tree.toString();
}

/** 仅在字节实际变化时通过同目录临时文件原子替换目标，避免未变更产物被截断或改写 mtime。 */
export async function writeIfChangedAtomic(
  targetPath: string,
  content: Uint8Array,
): Promise<{ written: boolean; sha256: string }> {
  const buffer = Buffer.from(content);
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  try {
    const existing = await readFile(targetPath);
    if (Buffer.compare(existing, buffer) === 0) {
      return { written: false, sha256 };
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, buffer);
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
  return { written: true, sha256 };
}

export async function buildStandaloneCss(
  options: { rootDir?: string; outputPath?: string } = {},
): Promise<{ code: Uint8Array; written: boolean; sha256: string; outputPath: string }> {
  const rootDir = resolve(options.rootDir ?? packageRoot);
  const outputPath = resolve(options.outputPath ?? join(rootDir, "dist/styles.css"));
  const result = await build({
    root: rootDir,
    configFile: false,
    logLevel: "silent",
    plugins: [tailwind()],
    build: {
      write: false,
      minify: false,
      cssMinify: false,
      rolldownOptions: { input: join(rootDir, "src/styles.css") },
    },
  });
  const output = [result]
    .flat()
    .flatMap((bundle) => ("output" in bundle ? bundle.output : []))
    .find((file) => file.fileName.endsWith(".css") && "source" in file);
  if (!output || !("source" in output)) {
    throw new Error("build-css: Vite build did not emit a CSS asset");
  }
  const css = canonicalizeStandaloneCss(
    String(output.source)
      .replace(
        "*, :before, :after, ::backdrop",
        ":where([data-aui-slot], .aui-root), [data-aui-slot]::before, [data-aui-slot]::after",
      )
      .replaceAll(/\.group\\\/([\w-]+)/g, '[data-aui-group="$1"]')
      .replaceAll("--animate-pulse, pulse", "--aui-animate-pulse, aui-pulse")
      .replaceAll("--tw-", "--aui-tw-")
      .replaceAll(/(@keyframes\s+|animation(?:-name)?:\s*)(?!aui-)([\w-]+)/g, (full, start, name) =>
        start.endsWith(" ") && /^(pulse|spin|ping|bounce|areal-.*)$/.test(name)
          ? start + "aui-" + name
          : full,
      ),
  );
  verifyStandaloneCss(css);
  const { code } = transform({ filename: "styles.css", code: Buffer.from(css), minify: true });
  verifyStandaloneCss(code.toString());
  const { written, sha256 } = await writeIfChangedAtomic(outputPath, code);
  return { code, written, sha256, outputPath };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildStandaloneCss();
}
