import { defineConfig, type Plugin, type UserConfig } from "vite-plus";
import { remoteStaticAssets } from "../scripts/remote-static-assets.mjs";
import { bundleAnalysis } from "../scripts/bundle-analysis.mjs";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFile, readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const pdfRoot = new URL(
  "./",
  pathToFileURL(createRequire(import.meta.url).resolve("pdfjs-dist/package.json")),
);
const pdfFiles = Promise.all(
  ["cmaps", "standard_fonts", "wasm", "iccs"].map(async (directory) =>
    (await readdir(new URL(directory + "/", pdfRoot))).map(
      (name) =>
        [`pdf-assets/${directory}/${name}`, new URL(`${directory}/${name}`, pdfRoot)] as const,
    ),
  ),
).then((groups) => new Map<string, URL>(groups.flat()));
const pdfDocumentAssets: Plugin = {
  name: "pdf-document-assets",
  configureServer(server) {
    server.middlewares.use(async (request, response, next) => {
      const file = (await pdfFiles).get(
        new URL(request.url ?? "/", "http://pdf.invalid").pathname.slice(1),
      );
      if (!file) return next();
      response.setHeader(
        "Content-Type",
        file.pathname.endsWith(".wasm") ? "application/wasm" : "application/octet-stream",
      );
      response.end(await readFile(file));
    });
  },
  async generateBundle() {
    for (const [fileName, file] of await pdfFiles)
      this.emitFile({ type: "asset", fileName, source: await readFile(file) });
  },
};

const libraryAsset = (file: string) =>
  new URL(`../packages/harness-ui/dist/${file}`, import.meta.url);
async function libraryFiles() {
  const manifest: { components: { id: string }[] } = JSON.parse(
    await readFile(libraryAsset("components.json"), "utf8"),
  );
  return new Map([
    ["components.json", "components.json"],
    ["llms.txt", "llms.txt"],
    ...[
      "agent-guide.md",
      "README.md",
      "README.en.md",
      "token-reference.md",
      "tokens.md",
      "tokens.json",
      "experimental-allowlist.json",
    ].map((file) => [`docs/ui/${file}`, `docs/${file}`] as const),
    ...manifest.components.map(({ id }) => [`docs/ui/${id}.md`, `docs/${id}.md`] as const),
  ]);
}
const designLibraryAssets: Plugin = {
  name: "design-library-assets",
  configureServer(server) {
    server.middlewares.use(async (request, response, next) => {
      const path = new URL(request.url ?? "/", "http://design.invalid").pathname.slice(1);
      try {
        const file = (await libraryFiles()).get(path);
        if (!file) return next();
        response.setHeader(
          "Content-Type",
          path.endsWith(".json") ? "application/json" : "text/plain; charset=utf-8",
        );
        response.end(await readFile(libraryAsset(file)));
      } catch (error) {
        next(error);
      }
    });
  },
  async generateBundle() {
    for (const [fileName, source] of await libraryFiles())
      this.emitFile({
        type: "asset",
        fileName,
        source: await readFile(libraryAsset(source), "utf8"),
      });
  },
};

const remoteShell: Plugin = {
  name: "remote-static-shell",
  apply: "build",
  enforce: "post",
  generateBundle: {
    order: "post",
    handler(_options, bundle) {
      const { files } = remoteStaticAssets(bundle);
      for (const [fileName, source] of files) {
        if (fileName === "remote.html" && bundle[fileName].type === "asset")
          bundle[fileName].source = source;
        else if (!bundle[fileName]) this.emitFile({ type: "asset", fileName, source });
      }
    },
  },
};

const packages = ["ui-web", "ui-tokens", "ui-contracts", "harness-ui"];
const packageRoot = new URL("../packages/", import.meta.url);
// 开发态只把 JS 导出指向源文件。样式和生产构建一样消费编译结果，避免宿主扫描组件源码。
function sourceAliases() {
  return packages.flatMap((name) => {
    const dir = new URL(name + "/", packageRoot);
    const manifest = JSON.parse(readFileSync(new URL("package.json", dir), "utf8")) as {
      exports: Record<string, string | { default: string }>;
    };
    return Object.entries(manifest.exports).flatMap(([entry, target]) => {
      if (typeof target === "string" || entry === "./nsh-export") return [];
      const specifier = "@areal/" + name + entry.slice(1);
      return [
        {
          find: new RegExp("^" + specifier + "$"),
          replacement: fileURLToPath(
            new URL(target.default.replace("./dist/", "./src/").replace(/\.js$/, ""), dir),
          ),
        },
      ];
    });
  });
}
const uiWatch: Plugin = {
  name: "areal-ui-watch",
  apply: "serve",
  configureServer(server) {
    const gui = fileURLToPath(new URL("../", import.meta.url));
    const run = promisify(execFile);
    let queue = Promise.resolve();
    server.watcher.add(packages.map((name) => fileURLToPath(new URL(name + "/src/", packageRoot))));
    server.watcher.on("change", (path) => {
      if (
        !path.startsWith(fileURLToPath(packageRoot)) ||
        !/(?:ui-web\/src\/.*\.css|ui-tokens\/src\/generated\/.*\.css|harness-ui\/src\/.*\.(?:css|tsx?))$/.test(
          path,
        )
      )
        return;
      // 串行写入 dist，业务组合中的工具类同时交给宿主 Tailwind 发现。
      queue = queue
        .then(async () => {
          await run("pnpm", ["exec", "vp", "run", "ui-build"], { cwd: gui });
          server.ws.send({ type: "full-reload" });
        })
        .catch((error) => server.config.logger.error(String(error)));
    });
  },
};
export default defineConfig(({ mode, command }): UserConfig => ({
  base: "./",
  plugins: [
    uiWatch,
    react(),
    tailwindcss(),
    bundleAnalysis(),
    pdfDocumentAssets,
    ...(mode === "design-system" ? [designLibraryAssets] : [remoteShell]),
  ],
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: [
      { find: "@", replacement: fileURLToPath(new URL("./src", import.meta.url)) },
      ...(command === "serve" ? sourceAliases() : []),
    ],
  },
  optimizeDeps: {
    exclude: packages.map((name) => "@areal/" + name),
    // 先发现工作区源码的嵌套依赖，避免首次打开消息时二次预打包换掉 React 实例。
    entries: [
      "*.html",
      "../packages/ui-web/src/{index,command}.ts",
      "../packages/harness-ui/src/{index,compositions}.ts",
    ],
  },
  build: {
    outDir: mode === "design-system" ? "../dist/design-system" : "dist",
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "mermaid-renderer",
              test: (id) =>
                id.includes("/@streamdown/mermaid/") || id.endsWith("/mermaid.core.mjs"),
              includeDependenciesRecursively: false,
            },
          ],
        },
      },
      input:
        mode === "design-system"
          ? {
              design: fileURLToPath(new URL("./design-system.html", import.meta.url)),
              libraryExample: fileURLToPath(new URL("./ui-library.html", import.meta.url)),
            }
          : {
              main: fileURLToPath(new URL("./index.html", import.meta.url)),
              remote: fileURLToPath(new URL("./remote.html", import.meta.url)),
            },
    },
  },
}));
