"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { finished } = require("node:stream/promises");
const {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  cp,
  realpath,
  readdir,
} = require("node:fs/promises");
const { execFileSync } = require("node:child_process");
const { existsSync, readFileSync } = require("node:fs");
const { builtinModules } = require("node:module");
const { tmpdir } = require("node:os");
const { stat } = require("node:fs/promises");
const { dirname, join, relative, resolve, sep } = require("node:path");

// 从实际打包消费者解析依赖，防止根目录提升掩盖旧版调用接口。
const guiRoot = resolve(__dirname, "..");
const guiRequire = createRequire(resolve(guiRoot, "package.json"));
const ts = guiRequire("typescript");
const appRequire = createRequire(resolve(__dirname, "../app/package.json"));
const electronBuilderRequire = createRequire(appRequire.resolve("electron-builder"));
const builderRequire = createRequire(electronBuilderRequire.resolve("app-builder-lib"));
const asar = builderRequire("@electron/asar");
const asarRequire = createRequire(builderRequire.resolve("@electron/asar"));
const universalRequire = createRequire(builderRequire.resolve("@electron/universal"));
const dirCompare = universalRequire("dir-compare");
const ejsRequire = createRequire(builderRequire.resolve("ejs"));
const jakeRequire = createRequire(ejsRequire.resolve("jake"));
const { FileList } = jakeRequire("filelist");

test("desktop resolves client Node entrypoints to built CommonJS", () => {
  for (const [entry, file, symbol] of [
    ["node", "host-client", "HostClient"],
    ["desktop-source", "desktop-source", "GuiSourceSession"],
  ]) {
    assert.equal(
      appRequire.resolve(`@areal/client/${entry}`),
      resolve(__dirname, `../packages/client/dist/node/${file}.cjs`),
    );
    assert.equal(typeof appRequire(`@areal/client/${entry}`)[symbol], "function");
  }
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "areal-packaging-deps-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  for (const [name, content] of Object.entries({
    "index.js": "module.exports = 42;\n",
    ".settings.json": "{}\n",
    "assets/image.txt": "image\n",
    "native/addon.node": "native fixture\n",
    "cache/ignored.txt": "cache\n",
  })) {
    const path = join(source, name);
    await mkdir(require("node:path").dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  return { root, source };
}

test(
  "asar preserves archive contents and unpack file/directory matching",
  { timeout: 15000 },
  async (t) => {
    const { root, source } = await fixture(t);
    for (const options of [{}, { unpack: "*.node" }, { unpackDir: "**/assets" }]) {
      const archive = join(root, `fixture-${Object.keys(options).join() || "packed"}.asar`);
      // ASAR 返回尚未完成写入的流；读取内容前必须等待完成，避免读到尚未落盘的正文。
      await finished(await asar.createPackageWithOptions(source, archive, options));
      for (const name of ["index.js", ".settings.json", "assets/image.txt", "native/addon.node"]) {
        assert.deepEqual(asar.extractFile(archive, name), await readFile(join(source, name)));
      }
      assert.equal(
        Boolean(asar.statFile(archive, "native/addon.node").unpacked),
        Boolean(options.unpack),
      );
      assert.equal(
        Boolean(asar.statFile(archive, "assets/image.txt").unpacked),
        Boolean(options.unpackDir),
      );
      const destination = join(root, `extract-${Object.keys(options).join() || "packed"}`);
      asar.extractAll(archive, destination);
      const result = await dirCompare.compare(source, destination, { compareContent: true });
      assert.equal(result.same, true);
    }
  },
);

test("dir-compare keeps include/exclude, comma patterns and dotfile matching", async (t) => {
  const { root, source } = await fixture(t);
  const copy = join(root, "copy");
  await require("node:fs/promises").cp(source, copy, { recursive: true });
  await writeFile(join(copy, "cache/ignored.txt"), "different");
  const compare = (options) =>
    dirCompare.compare(source, copy, { compareContent: true, ...options });
  assert.equal((await compare({})).same, false);
  assert.equal((await compare({ excludeFilter: "ignored.txt" })).same, true);
  assert.equal((await compare({ includeFilter: "*.js,*.json" })).same, true);
  await writeFile(join(copy, ".settings.json"), "changed");
  assert.equal((await compare({ includeFilter: "*.json" })).same, false);
});

test("builder, universal and filelist retain their minimatch APIs", async (t) => {
  const { source } = await fixture(t);
  const { FileMatcher } = builderRequire("./fileMatcher");
  const filter = new FileMatcher(source, source, (value) => value, [
    "**/*",
    "!cache/**",
  ]).createFilter();
  assert.equal(
    filter(join(source, ".settings.json"), await stat(join(source, ".settings.json"))),
    true,
  );
  assert.equal(
    filter(join(source, "cache/ignored.txt"), await stat(join(source, "cache/ignored.txt"))),
    false,
  );
  const { Minimatch } = builderRequire("minimatch");
  assert.equal(new Minimatch("**/*.node", { dot: true }).match("native/addon.node"), true);
  assert.equal(
    universalRequire("minimatch").minimatch("native/addon.node", "*.node", { matchBase: true }),
    true,
  );
  const list = new FileList(join(source, "**/*.txt"));
  assert.deepEqual(
    list.toArray().sort(),
    [join(source, "assets/image.txt"), join(source, "cache/ignored.txt")].sort(),
  );
  assert.deepEqual((await asarRequire("glob").glob("**/*.node", { cwd: source })).sort(), [
    "native/addon.node",
  ]);
});

test("package build receipts reject changed inputs, corrupted outputs and failed builds", async (t) => {
  const { root } = await fixture(t);
  const { cachedBuild, withStaging, createTimings } = await import("./package-build.mjs");
  const output = join(root, "built");
  const receipt = join(root, "receipt.json");
  const timings = createTimings();
  let runs = 0;
  let input = "first";
  const build = () =>
    cachedBuild({
      receipt,
      input: async () => input,
      outputs: [output],
      build: async () => {
        runs++;
        await mkdir(output, { recursive: true });
        await writeFile(join(output, "app.js"), input);
      },
    });
  assert.equal((await timings.measure("cold", build)).reused, false);
  assert.equal((await build()).reused, true);
  await writeFile(join(output, "app.js"), "corrupt");
  assert.equal((await build()).reused, false);
  input = "second";
  assert.equal((await build()).reused, false);
  assert.equal(runs, 3);
  await assert.rejects(
    cachedBuild({
      receipt,
      input: async () => "third",
      outputs: [output],
      build: async () => {
        throw Error("failed build");
      },
    }),
    /failed build/,
  );
  input = "third";
  assert.equal((await build()).reused, false);
  let staging;
  await assert.rejects(
    withStaging(async (path) => {
      staging = path;
      throw Error("package failed");
    }),
    /package failed/,
  );
  await assert.rejects(stat(staging), { code: "ENOENT" });
  assert.ok(timings.stages[0].durationMs >= 0);
  assert.equal(timings.stages[0].status, "ok");
});

test("package timing records failed and successful intervals before and after execution", async () => {
  const { createTimings } = await import("./package-build.mjs");
  const events = [];
  const timings = createTimings((stage) => events.push({ ...stage }));
  assert.equal(
    timings.measureSync("copy", () => 7),
    7,
  );
  const failure = new Error("sign failed");
  await assert.rejects(
    timings.measure("sign", async () => {
      throw failure;
    }),
    (error) => error === failure,
  );
  assert.throws(
    () =>
      timings.measureSync("verify", () => {
        throw failure;
      }),
    (error) => error === failure,
  );
  assert.deepEqual(
    events.map(({ name, status }) => [name, status]),
    [
      ["copy", "running"],
      ["copy", "ok"],
      ["sign", "running"],
      ["sign", "failed"],
      ["verify", "running"],
      ["verify", "failed"],
    ],
  );
  for (const stage of timings.stages) {
    assert.ok(Number.isFinite(Date.parse(stage.startedAt)));
    assert.ok(Date.parse(stage.completedAt) >= Date.parse(stage.startedAt));
    assert.ok(stage.durationMs >= 0);
  }
});

test("ensureRelayDependencies installs missing or mismatched deps in clean worktrees and reuses matching installs", async (t) => {
  const { root } = await fixture(t);
  const { ensureRelayDependencies } = await import("./package-build.mjs");
  const relayDir = join(root, "remote-relay");
  await mkdir(relayDir, { recursive: true });
  await writeFile(
    join(relayDir, "package.json"),
    JSON.stringify({ name: "relay", dependencies: { ws: "8.21.3" } }),
  );
  await writeFile(
    join(relayDir, "package-lock.json"),
    JSON.stringify({ packages: { "node_modules/ws": { version: "8.21.3" } } }),
  );

  let installCalls = 0;
  const fakeInstall = async (dir) => {
    installCalls++;
    await mkdir(join(dir, "node_modules/ws"), { recursive: true });
    await writeFile(
      join(dir, "node_modules/ws/package.json"),
      JSON.stringify({ name: "ws", version: "8.21.3" }),
    );
  };

  // 1. 干净 worktree 缺失 node_modules -> 触发安装
  assert.deepEqual(await ensureRelayDependencies(relayDir, fakeInstall), { reused: false });
  assert.equal(installCalls, 1);

  // 2. 版本一致 -> 直接复用（不重复安装）
  assert.deepEqual(await ensureRelayDependencies(relayDir, fakeInstall), { reused: true });
  assert.equal(installCalls, 1);

  // 3. 已安装版本漂移 -> 重新安装
  await writeFile(
    join(relayDir, "node_modules/ws/package.json"),
    JSON.stringify({ name: "ws", version: "8.0.0" }),
  );
  assert.deepEqual(await ensureRelayDependencies(relayDir, fakeInstall), { reused: false });
  assert.equal(installCalls, 2);
});

const NODE_BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

function packageNameFromSpecifier(specifier) {
  if (specifier.startsWith("@")) {
    const [scope, name] = specifier.split("/");
    return name ? `${scope}/${name}` : specifier;
  }
  return specifier.split("/")[0];
}

function resolvePackageManifest(name, parentDir) {
  const req = createRequire(join(parentDir, "package.json"));
  const file = req.resolve
    .paths(name)
    ?.map((entry) => join(entry, name, "package.json"))
    .find(existsSync);
  if (!file) throw new Error(`Missing runtime dependency ${name} from ${parentDir}`);
  return file;
}

function declaredRuntimeDeps(pkg) {
  if (pkg.name === "@areal/browser-automation" && pkg.desktopValidation?.dependencies) {
    return [...pkg.desktopValidation.dependencies];
  }
  const deps = new Set(Object.keys(pkg.dependencies ?? {}));
  for (const name of Object.keys(pkg.peerDependencies ?? {})) {
    if (!pkg.peerDependenciesMeta?.[name]?.optional) deps.add(name);
  }
  for (const name of Object.keys(pkg.optionalDependencies ?? {})) deps.delete(name);
  return [...deps];
}

function collectRuntimeSpecifiers(filePath) {
  const source = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, false);
  const specifiers = [];
  const visit = (node) => {
    if (
      ts.isImportDeclaration(node) &&
      !node.importClause?.isTypeOnly &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const first = node.arguments[0];
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if ((isRequire || isDynamicImport) && ts.isStringLiteralLike(first)) {
        specifiers.push(first.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specifiers;
}

async function collectRuntimeFiles(dir, result = []) {
  if (!existsSync(dir)) return result;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", ".git", "test", "tests", "__tests__", "examples"].includes(entry.name)) {
        continue;
      }
      await collectRuntimeFiles(full, result);
    } else if (/\.(?:[cm]?js)$/.test(entry.name) && !/\.test\.[cm]?js$/.test(entry.name)) {
      result.push(full);
    }
  }
  return result;
}

test("staged desktop runtime closure declares every @areal/* and bare import without package escapes", async () => {
  const appDir = await realpath(join(guiRoot, "app"));
  const appPkg = JSON.parse(await readFile(join(appDir, "package.json"), "utf8"));

  // 遍历 app 声明的 @areal/* 运行时闭包，验证每个包只引用自身声明的依赖且不越出包根目录。
  const workspacePackages = new Map([[appPkg.name, { dir: appDir, pkg: appPkg }]]);
  const queue = [{ dir: appDir, pkg: appPkg }];
  while (queue.length) {
    const current = queue.shift();
    for (const dep of declaredRuntimeDeps(current.pkg)) {
      if (!dep.startsWith("@areal/")) continue;
      if (workspacePackages.has(dep)) continue;
      const depDir = dirname(await realpath(resolvePackageManifest(dep, current.dir)));
      const depPkg = JSON.parse(await readFile(join(depDir, "package.json"), "utf8"));
      workspacePackages.set(dep, { dir: depDir, pkg: depPkg });
      queue.push({ dir: depDir, pkg: depPkg });
    }
  }

  // 断言关键构建产物已就位，防止在空目录上误绿。
  for (const requiredArtifact of [
    "packages/workbench/dist/desktop-contract.js",
    "packages/workbench/dist/desktop-contract/shared.js",
    "packages/client/dist/node/host-client.cjs",
    "packages/client/dist/node/desktop-source.cjs",
  ]) {
    assert.ok(
      existsSync(join(guiRoot, requiredArtifact)),
      `Missing built artifact: ${requiredArtifact}`,
    );
  }

  const violations = [];
  for (const { dir, pkg } of workspacePackages.values()) {
    const allowedBare = new Set([
      pkg.name,
      ...declaredRuntimeDeps(pkg),
      ...Object.keys(pkg.optionalDependencies ?? {}),
      ...(pkg.name === "@areal/gui-desktop" ? ["electron"] : []),
    ]);
    let files = [];
    if (pkg.name === "@areal/gui-desktop") {
      files = await collectRuntimeFiles(join(dir, "src"));
    } else if (pkg.name === "@areal/browser-automation" && pkg.desktopValidation?.files) {
      files = pkg.desktopValidation.files
        .map((rel) => join(dir, rel))
        .filter((full) => existsSync(full) && /\.(?:[cm]?js)$/.test(full));
    } else {
      for (const sub of ["dist", "node", "client", "src"]) {
        await collectRuntimeFiles(join(dir, sub), files);
      }
    }

    for (const file of files) {
      const fileAllowedBare =
        pkg.name === "@areal/browser-automation" && relative(dir, file) !== "dist/host-tool.cjs"
          ? new Set([...allowedBare, ...Object.keys(pkg.dependencies ?? {})])
          : allowedBare;
      for (const specifier of collectRuntimeSpecifiers(file)) {
        if (NODE_BUILTINS.has(specifier)) continue;
        if (specifier.startsWith(".") || specifier.startsWith("/")) {
          const target = resolve(dirname(file), specifier);
          if (target !== dir && !target.startsWith(dir + sep)) {
            violations.push(
              `${relative(guiRoot, file)}: relative import "${specifier}" escapes package ${pkg.name} -> ${relative(guiRoot, target)}`,
            );
          }
          continue;
        }
        const barePkg = packageNameFromSpecifier(specifier);
        if (!fileAllowedBare.has(barePkg)) {
          violations.push(
            `${relative(guiRoot, file)}: undeclared import "${specifier}" (${barePkg}) in ${pkg.name}`,
          );
        }
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Desktop staged dependency violations:\n${violations.join("\n")}`,
  );
});

test("isolated staged desktop workspace resolves every @areal/* runtime export without hoisting", async (t) => {
  const stagingRoot = await mkdtemp(join(tmpdir(), "areal-staged-closure-"));
  t.after(() => rm(stagingRoot, { recursive: true, force: true }));
  const stagedApp = join(stagingRoot, "app");
  await mkdir(stagedApp, { recursive: true });

  const appDir = await realpath(join(guiRoot, "app"));
  const sourcePkg = JSON.parse(await readFile(join(appDir, "package.json"), "utf8"));
  const stagedAppPkg = {
    name: sourcePkg.name,
    version: sourcePkg.version,
    main: "src/main.cjs",
    dependencies: {},
  };

  // 复制与 stage-app.mjs 相同的声明依赖闭包（跨平台跳过 macOS 专属原生插件），彻底隔离仓库提升。
  const placed = new Map();
  async function stageDep(name, sourceParent, targetParent) {
    if (name === "@crowecawcaw/xa11y") return sourcePkg.dependencies[name] ?? "0.0.0";
    const source = dirname(await realpath(resolvePackageManifest(name, sourceParent)));
    const pkg = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
    const top = join(stagedApp, "node_modules", name);
    const target =
      !placed.has(top) || placed.get(top) === source
        ? top
        : join(targetParent, "node_modules", name);
    if (placed.has(target)) return pkg.version;
    placed.set(target, source);
    await mkdir(target, { recursive: true });
    const validation = name === "@areal/browser-automation" ? pkg.desktopValidation : undefined;
    await cp(source, target, {
      recursive: true,
      dereference: true,
      filter: (entry) => {
        const rel = relative(source, entry);
        if (validation && rel) return validation.files.includes(rel) || rel === "dist";
        return !rel
          .split(sep)
          .some((part) => ["node_modules", ".git", "test", "tests", "__tests__"].includes(part));
      },
    });
    const deps = declaredRuntimeDeps(pkg);
    const staged = { ...pkg };
    delete staged.devDependencies;
    delete staged.peerDependencies;
    delete staged.peerDependenciesMeta;
    delete staged.optionalDependencies;
    delete staged.scripts;
    if (validation) {
      delete staged.desktopValidation;
      delete staged.files;
      staged.exports = {
        ".": pkg.exports["."].default,
        "./host-tool": pkg.exports["./host-tool"].default,
      };
    }
    staged.dependencies = {};
    for (const dep of deps) {
      staged.dependencies[dep] = await stageDep(dep, source, target);
    }
    await writeFile(join(target, "package.json"), JSON.stringify(staged, null, 2) + "\n");
    return pkg.version;
  }

  for (const name of Object.keys(sourcePkg.dependencies)) {
    stagedAppPkg.dependencies[name] = await stageDep(name, appDir, stagedApp);
  }
  await writeFile(join(stagedApp, "package.json"), JSON.stringify(stagedAppPkg, null, 2) + "\n");

  const workbenchPkg = JSON.parse(
    await readFile(join(stagedApp, "node_modules/@areal/workbench/package.json"), "utf8"),
  );
  const workbenchExports = Object.entries(workbenchPkg.exports ?? {})
    .filter(([subpath, target]) => {
      if (subpath.includes("*")) return false;
      const entry = typeof target === "string" ? target : target?.default;
      return typeof entry === "string" && /\.(?:[cm]?js)$/.test(entry);
    })
    .map(([subpath]) =>
      subpath === "." ? "@areal/workbench" : `@areal/workbench/${subpath.slice(2)}`,
    );
  assert.ok(workbenchExports.includes("@areal/workbench/desktop-contract"));
  assert.ok(workbenchExports.includes("@areal/workbench/desktop-contract/shared"));

  const hasBrowserHostTool = existsSync(
    join(stagedApp, "node_modules/@areal/browser-automation/dist/host-tool.cjs"),
  );
  // 确认未声明的 sibling workspace 包（例如 @areal/runtime-client）未被意外带入暂存目录。
  const stagedArealDir = join(stagedApp, "node_modules/@areal");
  const stagedArealNames = (await readdir(stagedArealDir)).sort();
  assert.ok(
    !stagedArealNames.includes("runtime-client"),
    `Unexpected undeclared @areal/runtime-client staged: ${stagedArealNames.join(", ")}`,
  );

  // 在隔离暂存目录内实际加载所有 @areal/workbench 运行时导出与 @areal/client 入口。
  execFileSync(
    process.execPath,
    [
      "--input-type=commonjs",
      "-e",
      `const { createRequire } = require("node:module");
const assert = require("node:assert/strict");
const stagedRequire = createRequire(process.argv[1]);
const exportsList = JSON.parse(process.argv[2]);
const hasBrowserHostTool = process.argv[3] === "1";
for (const specifier of exportsList) {
  const mod = stagedRequire(specifier);
  assert.ok(mod && typeof mod === "object", "Failed to load " + specifier);
}
assert.equal(typeof stagedRequire("@areal/workbench/desktop-contract").desktopError, "function");
assert.equal(typeof stagedRequire("@areal/client/node").HostClient, "function");
assert.equal(typeof stagedRequire("@areal/client/node").DesktopHostOwner, "function");
assert.equal(typeof stagedRequire("@areal/client/desktop-source").GuiSourceSession, "function");
if (hasBrowserHostTool) {
  assert.equal(typeof stagedRequire("@areal/browser-automation/host-tool").validToolInput, "function");
}`,
      join(stagedApp, "package.json"),
      JSON.stringify(workbenchExports),
      hasBrowserHostTool ? "1" : "0",
    ],
    { stdio: "pipe", timeout: 30000 },
  );
});
