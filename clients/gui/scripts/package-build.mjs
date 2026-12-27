import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createDeflateRaw } from "node:zlib";
import { DMG_MAX_BYTES } from "./dmg-size.mjs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  lstat,
  readFile,
  readdir,
  readlink,
  mkdir,
  writeFile,
  rm,
  mkdtemp,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

export async function installedGuiRevision(app, evidencePath) {
  const readBuild = async (bundle) =>
    JSON.parse(await readFile(join(bundle, "Contents/Resources/desktop-build.json"), "utf8"));
  const build = await readBuild(app);
  let source = build.source;
  if (!source && evidencePath) {
    const receipt = JSON.parse(await readFile(evidencePath, "utf8"));
    if (receipt.executableSha256) {
      const bytes = await readFile(join(app, "Contents/MacOS/AReaL Harness GUI"));
      if (createHash("sha256").update(bytes).digest("hex") !== receipt.executableSha256)
        throw Error("Installed GUI executable differs from the recorded installation receipt");
      execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
    } else {
      // 旧构建回执指向签名前的产物，桌面内容身份在签名时保持稳定。
      const original = await readBuild(receipt.app);
      if (!/^[0-9a-f]{64}$/.test(build.identity) || original.identity !== build.identity)
        throw Error("Installed GUI identity differs from the package evidence");
    }
    source = receipt.source;
  }
  if (!source)
    throw Error(
      "Installed GUI has no embedded source. Supply its original --installed-evidence package-evidence.json",
    );
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(source.revision) || source.dirty !== false)
    throw Error("Installed GUI has no clean, identifiable source commit");
  return source.revision;
}

export async function checkPackageSources({
  root,
  candidate,
  installedApp,
  installedEvidence,
  requiredRefs = [],
}) {
  if (installedApp === "") throw Error("--replace-installed requires an application path");
  if (installedEvidence !== undefined && !installedApp)
    throw Error("--installed-evidence requires --replace-installed");
  if (requiredRefs.includes("")) throw Error("--require-ref requires a branch or commit");
  const refs = installedApp
    ? [await installedGuiRevision(installedApp, installedEvidence), ...requiredRefs]
    : requiredRefs;
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const revisions = [
    ...new Set(
      refs.map((ref) => git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`)),
    ),
  ];
  const missing = new Set();
  for (const revision of revisions) {
    // 右侧独有提交按补丁等价去重；未合入的合并提交也保留，避免吞掉手工冲突解法。
    const commits = git("rev-list", "--right-only", "--cherry-pick", `${candidate}...${revision}`);
    if (commits) for (const sha of commits.split("\n")) missing.add(sha);
  }
  if (missing.size)
    throw Error(`Candidate ${candidate} is missing required commits:\n${[...missing].join("\n")}`);
  return revisions;
}

export function createTimings(onUpdate = () => {}) {
  const stages = [];
  function begin(name) {
    const start = performance.now();
    const stage = { name, startedAt: new Date().toISOString(), status: "running", durationMs: 0 };
    stages.push(stage);
    onUpdate(stage);
    return (status, value) => {
      stage.status = status;
      stage.completedAt = new Date().toISOString();
      stage.durationMs = Math.round(performance.now() - start);
      if (typeof value === "boolean") stage.result = value;
      if (typeof value?.reused === "boolean") stage.reused = value.reused;
      onUpdate(stage);
      console.log(
        `[package] ${name}: ${stage.status}, ${stage.durationMs} ms${stage.reused ? " (reused)" : ""}`,
      );
    };
  }
  return {
    stages,
    async measure(name, action) {
      const finish = begin(name);
      try {
        const value = await action();
        finish("ok", value);
        return value;
      } catch (error) {
        finish("failed");
        throw error;
      }
    },
    measureSync(name, action) {
      const finish = begin(name);
      try {
        const value = action();
        finish("ok", value);
        return value;
      } catch (error) {
        finish("failed");
        throw error;
      }
    },
  };
}

export async function withStaging(action, onCleaned = () => {}) {
  const directory = await mkdtemp(join(tmpdir(), "areal-stage-"));
  try {
    return await action(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
    onCleaned();
  }
}

// 校验完整输出树，缺失、新增和字节变化都会使缓存失效；不以时间戳判定一致。
export async function treeHash(paths) {
  const hash = createHash("sha256");
  async function visit(path) {
    const info = await lstat(path);
    hash.update(`${path}\0${info.mode}\0`);
    if (info.isSymbolicLink()) hash.update(`link:${await readlink(path)}`);
    else if (info.isDirectory()) {
      for (const name of (await readdir(path)).sort()) await visit(join(path, name));
    } else hash.update(await readFile(path));
    hash.update("\0");
  }
  for (const path of [...paths].sort()) await visit(path);
  return hash.digest("hex");
}

export async function cachedBuild({ receipt, input, outputs, build }) {
  const before = await input();
  try {
    const saved = JSON.parse(await readFile(receipt, "utf8"));
    if (saved.inputHash === before && saved.outputHash === (await treeHash(outputs)))
      return { ...saved, reused: true };
  } catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== "ENOENT") throw error;
  }
  await rm(receipt, { force: true });
  await build();
  if ((await input()) !== before)
    throw Error("Build inputs changed during GUI build; retry after edits settle");
  const saved = { inputHash: before, outputHash: await treeHash(outputs) };
  await mkdir(dirname(receipt), { recursive: true });
  await writeFile(receipt, JSON.stringify(saved) + "\n");
  return { ...saved, reused: false };
}

export async function guiBuildInput(root) {
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "clients/gui",
      "packages/browser-automation",
      "packages/ui-tokens",
      "services/remote-relay",
      "core/sdk-typescript",
      "core/host/src/page_proxy.html",
      "runtime/sdk-typescript",
      "schemas",
      "Makefile",
    ],
    { cwd: root },
  )
    .toString()
    .split("\0");
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify({
      node: process.version,
      executable: process.execPath,
      platform: process.platform,
      arch: process.arch,
      swift: execFileSync("xcrun", ["swiftc", "--version"]).toString(),
      sdk: execFileSync("xcrun", ["--show-sdk-path"]).toString(),
      env: Object.fromEntries(
        Object.entries(process.env)
          .filter(([key]) =>
            /^(VITE_|NODE_ENV$|MACOSX_DEPLOYMENT_TARGET$|SDKROOT$|DEVELOPER_DIR$)/.test(key),
          )
          .sort(),
      ),
    }),
  );
  for (const path of [...new Set(files)].filter(Boolean).sort()) {
    if (path.endsWith(".md")) continue;
    hash.update(path + "\0");
    try {
      hash.update(await readFile(join(root, path)));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      hash.update("deleted");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * 确保 services/remote-relay 的锁定依赖已安装：
 * 已安装且版本与 package-lock.json / package.json 一致时直接复用（离线安全）；
 * 在干净 worktree 缺失 node_modules 或版本漂移时自动执行 npm ci --ignore-scripts。
 */
export async function ensureRelayDependencies(
  relayDir,
  install = (dir) =>
    execFileSync("npm", ["ci", "--ignore-scripts", "--prefix", dir], {
      cwd: dir,
      stdio: "inherit",
    }),
) {
  const pkg = JSON.parse(await readFile(join(relayDir, "package.json"), "utf8"));
  const deps = Object.entries(pkg.dependencies ?? {});
  let lockPackages = null;
  try {
    const lock = JSON.parse(await readFile(join(relayDir, "package-lock.json"), "utf8"));
    lockPackages = lock.packages ?? null;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  let ready = true;
  for (const [name, declared] of deps) {
    const expected = lockPackages?.[`node_modules/${name}`]?.version ?? declared;
    try {
      const installed = JSON.parse(
        await readFile(join(relayDir, "node_modules", name, "package.json"), "utf8"),
      );
      if (installed.version !== expected) {
        ready = false;
        break;
      }
    } catch {
      ready = false;
      break;
    }
  }
  if (ready) return { reused: true };
  await install(relayDir);
  return { reused: false };
}

// 按文件独立压缩，只对普通文件计数，不沿 Framework 别名重复读取。代理值不代替最终 ULFO 上限。
export async function componentSizes(app) {
  const components = {};
  async function visit(path, name) {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const entry of await readdir(path)) {
        const key = [app, join(app, "Contents"), join(app, "Contents/Resources")].includes(path)
          ? entry
          : name;
        await visit(join(path, entry), key);
      }
      return;
    }
    if (!stat.isFile()) return;
    const component = (components[name] ??= {
      logicalBytes: 0,
      allocatedBytes: 0,
      deflateBytes: 0,
    });
    component.logicalBytes += stat.size;
    component.allocatedBytes += stat.blocks * 512;
    await pipeline(createReadStream(path), createDeflateRaw({ level: 6 }), async (compressed) => {
      for await (const chunk of compressed) component.deflateBytes += chunk.length;
    });
  }
  await visit(app, "app");
  const sum = (key) => Object.values(components).reduce((total, item) => total + item[key], 0);
  const deflateBytes = sum("deflateBytes");
  return {
    components,
    logicalBytes: sum("logicalBytes"),
    deflateBytes,
    diskKiB: Number.parseInt(execFileSync("/usr/bin/du", ["-sk", app], { encoding: "utf8" }), 10),
    dmgMaxBytes: DMG_MAX_BYTES,
    exceedsDmgBudget: deflateBytes > DMG_MAX_BYTES,
  };
}
