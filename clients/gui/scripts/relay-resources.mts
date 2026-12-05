import { readFile, realpath, readdir, mkdir, writeFile, rm, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";

const digest = (bytes: import("node:crypto").BinaryLike) =>
  createHash("sha256").update(bytes).digest("hex");

function locations() {
  if (
    "resourcesPath" in process &&
    typeof process.resourcesPath === "string" &&
    process.resourcesPath
  ) {
    const packaged = join(process.resourcesPath, "areal-relay");
    if (existsSync(join(packaged, "bundle.json")))
      return { source: packaged, site: join(process.resourcesPath, "areal-gui") };
  }
  return {
    source: resolve(import.meta.dirname, "../../../services/remote-relay"),
    site: resolve(import.meta.dirname, "../renderer/dist"),
  };
}

async function remoteAssets(source: string) {
  const root = await realpath(source);
  const descriptorBytes = await readFile(join(root, "remote-assets.json"));
  const descriptor = JSON.parse(descriptorBytes.toString());
  if (
    descriptor.schema !== 1 ||
    descriptor.entry !== "remote.html" ||
    !Array.isArray(descriptor.assets) ||
    descriptor.worker?.path !== "remote-sw.js"
  )
    throw new Error("Remote 静态清单无效");
  const files = new Map<string, Buffer>();
  for (const asset of [...descriptor.assets, descriptor.worker]) {
    if (
      !asset ||
      typeof asset.path !== "string" ||
      !/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]+$/.test(asset.path) ||
      String(asset.path)
        .split("/")
        .some((part) => part === "." || part === "..") ||
      !/^[a-f0-9]{64}$/.test(asset.sha256) ||
      files.has(asset.path) ||
      ["index.html", "remote-assets.json"].includes(asset.path)
    )
      throw new Error("Remote 静态资源无效");
    const path = await realpath(join(root, asset.path));
    if (!path.startsWith(root + sep)) throw new Error("Remote 静态资源越界");
    const bytes = await readFile(path);
    if (digest(bytes) !== asset.sha256) throw new Error("Remote 静态资源版本不一致");
    files.set(asset.path, bytes);
  }
  if (!files.has("remote.html")) throw new Error("Remote 静态入口缺失");
  files.set("remote-assets.json", descriptorBytes);
  return { files, version: descriptor.version };
}

async function writeFiles(destination: string, files: Map<string, Buffer>) {
  await mkdir(destination, { mode: 0o700 });
  try {
    for (const [path, bytes] of files) {
      const target = join(destination, path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
    }
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

async function exportRemoteAssets(source: string, destination: string) {
  const { files, version } = await remoteAssets(source);
  await writeFiles(destination, files);
  return { files: files.size, version };
}

async function relayFiles(source: string, site?: string) {
  const files = new Map<string, Buffer>();
  async function tree(
    root: string,
    prefix: string,
    filter: (name: string) => boolean = () => true,
  ) {
    for (const entry of (await readdir(root, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!filter(entry.name)) continue;
      if (entry.isDirectory())
        await tree(join(root, entry.name), `${prefix}${entry.name}/`, filter);
      else if (entry.isFile())
        files.set(`${prefix}${entry.name}`, await readFile(join(root, entry.name)));
      else throw new Error("Relay 资源不能包含符号链接");
    }
  }
  await tree(join(source, "src"), "src/", (name) => name.endsWith(".mjs"));
  await tree(
    join(source, "deploy"),
    "deploy/",
    (name) =>
      name === "licenses" ||
      name.endsWith(".sh") ||
      name.endsWith("-LICENSE") ||
      name.endsWith("-NOTICE"),
  );
  for (const name of ["package.json", "package-lock.json"])
    files.set(name, await readFile(join(source, name)));
  const requireFromSource = createRequire(join(source, "package.json"));
  const ws = dirname(await realpath(requireFromSource.resolve("ws/package.json")));
  await tree(ws, "node_modules/ws/");
  if (site) {
    const assets = await remoteAssets(site);
    for (const [name, bytes] of assets.files) files.set(`assets/${name}`, bytes);
  }
  const manifest = [...files]
    .map(([path, bytes]) => ({ path, sha256: digest(bytes) }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const version = digest(JSON.stringify(manifest));
  files.set(
    "bundle.json",
    Buffer.from(JSON.stringify({ version, files: manifest }, null, 2) + "\n"),
  );
  return { files, version };
}

async function buildRelayResources({
  source,
  site,
  destination,
  includeAssets = true,
}: {
  source: string;
  site?: string;
  destination: string;
  includeAssets?: boolean;
}) {
  const { files, version } = await relayFiles(source, includeAssets ? site : undefined);
  await writeFiles(destination, files);
  return { bundleDir: destination, version };
}

async function prepareRelayResources({ home }: { home: string }) {
  const { source, site } = locations();
  const { files, version } = await relayFiles(source, site);
  const parent = join(home, "relay", "bundles");
  const bundleDir = join(parent, version);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (existsSync(bundleDir)) {
    for (const [name, bytes] of files)
      if (digest(await readFile(join(bundleDir, name))) !== digest(bytes))
        throw new Error("Relay 资源校验失败");
    return { bundleDir, version };
  }
  const temporary = join(parent, `.stage-${randomUUID()}`);
  await writeFiles(temporary, files);
  try {
    await rename(temporary, bundleDir);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    if (
      !(
        error instanceof Error &&
        "code" in error &&
        ["EEXIST", "ENOTEMPTY"].includes(String(error.code))
      )
    )
      throw error;
    for (const [name, bytes] of files)
      if (digest(await readFile(join(bundleDir, name))) !== digest(bytes))
        throw new Error("Relay 资源校验失败");
  }
  return { bundleDir, version };
}

export { buildRelayResources, prepareRelayResources, exportRemoteAssets };
