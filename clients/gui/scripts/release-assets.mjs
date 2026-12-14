import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { existsSync } from "node:fs";
import { runtimeArchive, descriptorName, readRuntimeContract } from "./browser-runtime.mjs";
import { checkDmgSize } from "./dmg-size.mjs";
const require = createRequire(new URL("../app/package.json", import.meta.url));
const { stringify } = require("yaml");
const {
  githubFeedUrl,
  githubBetaFeedUrl,
  githubRepository,
  githubReleaseUrl,
  releaseVersion,
  validateUpdate,
} = require("../app/src/update/config.cjs");
export async function prepareBrowserAssets(resources, directory) {
  const build = JSON.parse(await readFile(join(resources, "desktop-build.json"), "utf8"));
  const bundled = existsSync(join(resources, "areal-browser"));
  assert.equal(
    build.browserRuntimeMode,
    bundled ? "bundled" : "external",
    "Browser runtime mode mismatch",
  );
  if (bundled) return { browserRuntimeMode: "bundled" };
  assert.ok(directory, "Slim release requires AREAL_BROWSER_RUNTIME_DIR");
  const contract = await readRuntimeContract(directory);
  assert.deepEqual(contract, build.browserRuntime, "Runtime does not match slim desktop");
  const state = JSON.parse(await readFile(join(directory, "notarization.json"), "utf8"));
  assert.ok(
    state.runtime &&
      state.phase === "complete" &&
      state.notarization?.zip?.status === "Accepted" &&
      state.notarization?.dmg?.status === "Accepted",
    "Runtime notarization incomplete",
  );
  assert.deepEqual(state.browserRuntime, contract, "Runtime receipt mismatch");
  return { browserRuntimeMode: "external", browserRuntime: contract };
}

if (import.meta.main) {
  const [inputArg, outputArg] = process.argv.slice(2);
  assert.ok(
    inputArg && outputArg,
    "Usage: node clients/gui/scripts/release-assets.mjs signed-directory new-output-directory",
  );
  const input = resolve(inputArg),
    output = resolve(outputArg);
  const state = JSON.parse(await readFile(join(input, "notarization.json"), "utf8"));
  assert.equal(state.phase, "complete", "Signing and notarization must finish before release");
  assert.equal(
    state.packagedModelSelection,
    "passed",
    "Model configuration and Composer acceptance must pass on the signed package; build a new candidate with the current signing script",
  );
  assert.ok(releaseVersion(state.version), "GUI version must be X.Y.Z or X.Y.Z-beta.N");
  const version = state.version;
  const beta = version.includes("-beta.");
  await checkDmgSize(join(input, `AReaLHarness-${version}-macos-arm64.dmg`));
  const resources = join(input, state.appName, "Contents/Resources");
  assert.equal(
    createHash("sha256")
      .update(await readFile(join(resources, "desktop-build.json")))
      .digest("hex"),
    state.desktopBuildSha256,
    "Signed desktop runtime contract changed",
  );
  const runtimeDirectory = process.env.AREAL_BROWSER_RUNTIME_DIR;
  const runtime = await prepareBrowserAssets(resources, runtimeDirectory);
  const config = JSON.parse(await readFile(join(resources, "areal-update.json"), "utf8"));
  assert.deepEqual(config, { engine: "electron", feedUrl: githubFeedUrl });
  const core = require("../packages/workbench/node/bundle.cjs").verifyCoreBundle(resources, {
    hashes: true,
  }).manifest;
  assert.equal(core.profile, "release");
  assert.equal(core.workingTree, false);
  // GUI 与 CLI 共用版本号，包内后台必须是同一版本，客户端才能按版本号判断谁更新。
  assert.equal(core.productVersion, `areal ${version}`, "GUI and bundled Core versions must match");
  const source = JSON.parse(
    execFileSync(
      "python3",
      [
        resolve(import.meta.dirname, "../../../scripts/release-source.py"),
        "--revision",
        core.sourceRevision,
      ],
      { encoding: "utf8" },
    ),
  );
  const checksum = (bytes, algorithm = "sha256", encoding = "hex") =>
    createHash(algorithm).update(bytes).digest(encoding);
  await mkdir(output);
  const artifacts = [];
  for (const extension of ["zip", "dmg"]) {
    const name = `AReaLHarness-${version}-macos-arm64.${extension}`;
    const bytes = await readFile(join(input, name));
    assert.equal(checksum(bytes), state.artifacts[name].sha256, "Signed artifact changed");
    await cp(join(input, name), join(output, name));
    artifacts.push({
      name,
      size: bytes.length,
      sha256: checksum(bytes),
      sha512: checksum(bytes, "sha512", "base64"),
    });
  }
  if (runtime.browserRuntime) {
    for (const name of [runtimeArchive, descriptorName]) {
      await cp(join(runtimeDirectory, name), join(output, name));
      const bytes = await readFile(join(output, name));
      artifacts.push({ name, size: bytes.length, sha256: checksum(bytes) });
    }
    assert.deepEqual(await readRuntimeContract(output), runtime.browserRuntime);
  }
  const zip = artifacts[0];
  const update = {
    version,
    files: [
      {
        url: `${githubReleaseUrl}/gui-v${version}/${zip.name}`,
        sha512: zip.sha512,
        size: zip.size,
      },
    ],
    path: zip.name,
    sha512: zip.sha512,
    releaseDate: state.completedAt,
  };
  validateUpdate(update, beta ? githubBetaFeedUrl : githubFeedUrl, { engine: "electron" });
  await writeFile(join(output, "latest-mac.yml"), stringify(update));
  // 发布信息只包含来源和验证摘要，签名日志及本机路径留在本地。
  await writeFile(
    join(output, "release.json"),
    JSON.stringify(
      {
        product: "AReaL Harness GUI",
        ...runtime,
        version,
        tag: `gui-v${version}`,
        repository: "areal-project/AReaL-Harness",
        feedUrl: githubFeedUrl,
        channels: beta ? ["beta"] : ["stable", "beta"],
        sourceRevision: core.sourceRevision,
        mergedMainRevision: source.mergedMainRevision,
        coreVersion: core.productVersion,
        platform: core.platform,
        notarization: Object.fromEntries(
          Object.entries(state.notarization).map(([key, value]) => [
            key,
            { id: value.id, status: value.status },
          ]),
        ),
        packagedGui: state.packagedGui,
        packagedModelSelection: state.packagedModelSelection,
        artifacts,
      },
      null,
      2,
    ) + "\n",
  );
  const dmg = artifacts[1];
  const cask = beta ? "areal-harness@beta" : "areal-harness";
  // Homebrew 只负责首次安装；应用自更新，所以声明 auto_updates，brew upgrade 默认不覆盖。
  await writeFile(
    join(output, `${cask}.rb`),
    `cask "${cask}" do
  version "${version}"
  sha256 "${dmg.sha256}"

  url "${githubReleaseUrl}/gui-v#{version}/AReaLHarness-#{version}-macos-arm64.dmg"
  name "AReaL Harness"
  desc "Desktop client for the AReaL Harness agent runtime${beta ? " (beta channel)" : ""}"
  homepage "https://github.com/${githubRepository}"

  auto_updates true
  conflicts_with cask: "${beta ? "areal-harness" : "areal-harness@beta"}"
  depends_on arch: :arm64
  depends_on macos: ">= :sequoia"

  app "${state.appName}"
${
  beta
    ? `
  caveats <<~EOS
    To keep receiving beta updates, open Settings > General > Software updates > Advanced
    and turn on "Get beta versions".
  EOS
`
    : ""
}end
`,
  );
  const names = [
    ...artifacts.map((item) => item.name),
    "latest-mac.yml",
    "release.json",
    `${cask}.rb`,
  ];
  const sums = await Promise.all(
    names.map(async (name) => `${checksum(await readFile(join(output, name)))}  ${name}\n`),
  );
  await writeFile(join(output, "SHA256SUMS"), sums.join(""));
  console.log(
    JSON.stringify({
      version,
      sourceRevision: core.sourceRevision,
      output,
      files: [...names, "SHA256SUMS"],
    }),
  );
}
