import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { gui } from "../journey-fixture.mjs";

const markers = /cockpit|lost-send-stream|AREAL_SYNTHETIC_DELTA|AREAL_SYNTHETIC_ANSWER/i;

export function exclude(value: string) {
  assert(!markers.test(value), "production-cockpit-exposure");
}

async function inspectFile(path: string) {
  const hash = createHash("sha256");
  if (path.endsWith("/bundle-analysis.json")) {
    const bytes = await readFile(path);
    exclude(bytes.toString().replaceAll(join(gui, "../..") + "/", ""));
    return hash.update(bytes).digest("hex");
  }
  let tail = "";
  for await (const data of createReadStream(path)) {
    hash.update(data);
    // asar 的目录与未压缩文件都在归档字节内，保留跨块匹配所需的尾部。
    const chunk = tail + data.toString("latin1");
    exclude(chunk);
    tail = chunk.slice(-64);
  }
  return hash.digest("hex");
}

async function inspectTree(directory: string, expected?: Map<string, string>, prefix = "") {
  let files = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = join(prefix, entry.name);
    const path = join(directory, entry.name);
    exclude(name);
    if (entry.isDirectory()) files += await inspectTree(path, expected, name);
    else {
      assert(entry.isFile(), "unexpected-release-link");
      const digest = await inspectFile(path);
      if (expected?.has(name)) {
        assert.equal(digest, expected.get(name), "release-hash");
        expected.delete(name);
      }
      files++;
    }
  }
  return files;
}

export async function inspectPackages(directory: string): Promise<number> {
  const entries = await readdir(directory, { withFileTypes: true });
  if (
    entries.some((entry) => entry.name === "app.asar") ||
    (basename(directory) === "Resources" && directory.endsWith(".app/Contents/Resources"))
  )
    return inspectTree(directory);
  let files = 0;
  for (const entry of entries) {
    if (entry.isDirectory()) files += await inspectPackages(join(directory, entry.name));
  }
  return files;
}

export async function checkRelease() {
  const dist = join(gui, "renderer/dist");
  const graph = JSON.parse(await readFile(join(dist, "bundle-analysis.json"), "utf8"));
  // 构建目录本身可能含有测试名，只剥离仓库根路径。
  const manifest = JSON.parse(await readFile(join(dist, "verification-build.json"), "utf8"));
  const expected = new Map<string, string>(Object.entries(manifest.files));
  assert(expected.has("bundle-analysis.json") && expected.has("index.html"));
  let modules = 0;
  for (const [name, chunk] of Object.entries<{ modules: string[] }>(graph.chunks)) {
    assert(expected.has(name));
    for (const id of chunk.modules) {
      exclude(id.replace(join(gui, "../..") + "/", ""));
      modules++;
    }
  }
  assert(modules > 0);
  const files = await inspectTree(dist, expected);
  assert.equal(expected.size, 0, "missing-release-output");
  const root = process.env.AREAL_GUI_PACKAGE_DIR || join(gui, "dist");
  const resources = await inspectPackages(root).catch((error) => {
    if (error.code === "ENOENT" && error.path === root && !process.env.AREAL_GUI_PACKAGE_DIR)
      return 0;
    throw error;
  });
  if (process.env.AREAL_GUI_PACKAGE_DIR) assert(resources > 0, "missing-desktop-resources");
  return { modules, files, resources };
}

export async function negativeLaunch(
  page: import("../../../app/node_modules/playwright-core/index.js").Page,
) {
  const exposed = await page.evaluate(() => {
    const names = (value: object) => Reflect.ownKeys(value).map(String);
    return [
      ...names(globalThis),
      ...names(globalThis.navigator),
      ...names(document),
      ...performance.getEntriesByType("resource").map((entry) => new URL(entry.name).pathname),
    ];
  });
  for (const name of exposed) exclude(name);
  assert.equal(await page.locator('[data-testid*="cockpit" i]').count(), 0);
}
