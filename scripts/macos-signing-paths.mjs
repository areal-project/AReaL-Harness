import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  realpathSync,
  readFileSync,
  statSync,
  openSync,
  readSync,
  closeSync,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve, relative } from "node:path";

// 后台服务的 Resources 链接回主应用；跳过物理文件的全部别名，避免二次签名使清单失效。
export function preserveSignedPaths(paths) {
  const protectedPaths = new Set(paths.map((path) => realpathSync(path)));
  return (path) => {
    try {
      return protectedPaths.has(realpathSync(path));
    } catch {
      return false;
    }
  };
}

// 只对原生代码与 bundle 单独签名；普通资源由外层资源封印覆盖。
// osx-sign 的扫描会跟随软链接并把所有二进制资源当代码，必须在这里过滤别名与资源。
export function createSigningFilter({ app, protectedPaths }) {
  const root = realpathSync(app);
  const protectedFile = preserveSignedPaths(protectedPaths);
  return (path) => {
    const physical = realpathSync(path);
    if (physical !== resolve(root, relative(app, path)) || protectedFile(path)) return true;
    if (statSync(path).isDirectory()) return false;
    const fd = openSync(path, "r");
    const magic = Buffer.alloc(4);
    try {
      readSync(fd, magic, 0, 4, 0);
    } finally {
      closeSync(fd);
    }
    return ![
      "feedface",
      "cefaedfe",
      "feedfacf",
      "cffaedfe",
      "cafebabe",
      "bebafeca",
      "cafebabf",
      "bfbafeca",
    ].includes(magic.toString("hex"));
  };
}

export async function signLocalMacOSApp(app, run) {
  async function signLibraries(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const path = join(directory, entry.name);
      // 不沿 Service/Resources 等别名重复签名，Core 清单中的原生字节保持不变。
      if (entry.isDirectory()) await signLibraries(path);
      else if (entry.isFile() && /\.(?:dylib|node)$/.test(entry.name)) {
        // codesign --deep 会保留部分 linker-signed 动态库；严格验证仍可能通过，
        // 但新 SDK 的库在受限子进程加载时会被 AMFI 拒绝，必须先显式签名。
        run("/usr/bin/codesign", ["--force", "--sign", "-", path]);
        run("/usr/bin/codesign", ["--verify", "--strict", path]);
      }
    }
  }
  await signLibraries(join(app, "Contents", "Frameworks"));
  const unpacked = join(app, "Contents", "Resources", "app.asar.unpacked");
  if (existsSync(unpacked)) await signLibraries(unpacked);
  run("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", app]);
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
}

const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
// Core 的摘要校验要求签名后更新清单，并排除后续 Electron 重签。
export async function signCoreTools({ directory, manifest, identity, run, timestamp = true }) {
  const identifiers = {
    "bin/areal": "org.areal.harness.core",
    "libexec/areal/areal-runtime": "org.areal.harness.runtime",
    "libexec/areal/areal-runtime-fs": "org.areal.harness.runtime-fs",
    "libexec/areal/shells/bash": "org.areal.harness.shell.bash",
    "libexec/areal/shells/sh": "org.areal.harness.shell.sh",
  };
  const signed = [];
  for (const relative of [
    "bin/areal",
    "libexec/areal/areal-runtime",
    "libexec/areal/areal-runtime-fs",
    ...["libexec/areal/shells/bash", "libexec/areal/shells/sh"].filter(
      (relative) => relative in manifest.files,
    ),
  ]) {
    const binary = join(directory, relative);
    assert.equal(hash(binary), manifest.files[relative], "Input Core digest differs: " + relative);
    run("/usr/bin/codesign", [
      "--force",
      "--sign",
      identity,
      // 发行标识是钥匙串访问契约；不可随版本或构建改变，改名须先验收旧条目的访问。
      "--identifier",
      identifiers[relative],
      "--options",
      "runtime",
      timestamp ? "--timestamp" : "--timestamp=none",
      binary,
    ]);
    run("/usr/bin/codesign", ["--verify", "--strict", binary]);
    manifest.files[relative] = hash(binary);
    signed.push(binary);
  }
  manifest.signing = "Developer ID; verify enclosing app notarization";
  return signed;
}

// 浏览器包位于 Resources，不能依靠 Electron 扫描或外层深签覆盖。先签叶子，再封内层 bundle。
export async function signNativeBrowser({ directory, identity, run, timestamp = true }, initial) {
  const targets = [];
  const sign = (path, identifier, jit = false) => {
    run("/usr/bin/codesign", [
      "--force",
      "--sign",
      identity,
      ...(identifier ? ["--identifier", identifier] : []),
      ...(identity === "-"
        ? []
        : [
            "--options",
            "runtime",
            timestamp ? "--timestamp" : "--timestamp=none",
            ...(jit ? ["--entitlements", join(import.meta.dirname, "browser-jit.plist")] : []),
          ]),
      path,
    ]);
    run("/usr/bin/codesign", ["--verify", "--strict", path]);
    targets.push(path);
  };
  sign(join(directory, initial.runtime.path), "org.areal.harness.browser.worker");
  sign(join(directory, initial.node.path), "org.areal.harness.browser.node", true);
  const browser = join(directory, "Browser.app");
  const ignore = createSigningFilter({ app: browser, protectedPaths: [] });
  async function visit(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && !ignore(path)) sign(path);
    }
    if (/\.(app|framework|xpc)$/.test(dir)) sign(dir, undefined, dir.endsWith(" (Renderer).app"));
  }
  await visit(browser);
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", browser]);
  return targets;
}
