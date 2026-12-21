import { installedGuiRevision } from "./package-build.mjs";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile, unlink, rmdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

export async function verificationDoctor({ root, binary, evidence }) {
  const report = join(evidence, `startup-${randomUUID()}.json`);
  const result = spawnSync(
    "python3",
    [
      fileURLToPath(new URL("../../../scripts/verification.py", import.meta.url)),
      "--root",
      root,
      "doctor",
      "--core",
      binary,
      "--report",
      report,
    ],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  const diagnostics = JSON.parse(await readFile(report, "utf8"));
  if (result.status !== 0 || !diagnostics.passed)
    throw new Error(
      `Verification preflight failed: ${diagnostics.errors.join("; ")}. Report: ${report}`,
    );
  return diagnostics;
}

export async function lockVerificationSlot(binary, { sourceTargetDebug = false } = {}) {
  const directory = await realpath(dirname(binary));
  const receipt = JSON.parse(await readFile(join(directory, "verification-build.json"), "utf8"));
  if (sourceTargetDebug) {
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    if (
      !process.env.AREAL_CORE_BIN ||
      process.env.AREAL_CORE_BIN !== binary ||
      binary !== join(root, "target/debug/areal") ||
      (await realpath(binary)) !== binary ||
      receipt.sourceRoot !== (await realpath(root)) ||
      receipt.deploymentDirectory !== undefined
    )
      throw new Error(
        "Source verification requires this checkout's explicit target/debug/areal build",
      );
  } else if (receipt.deploymentDirectory !== directory)
    throw new Error("Deploy the matching build to a fixed test slot before verification");
  const lock = join(directory, ".verification-lock");
  await mkdir(lock).catch((error) => {
    if (error.code === "EEXIST")
      throw new Error(`Test slot is in use: ${lock}; inspect its owner before cleanup`);
    throw error;
  });
  const owner = join(lock, "owner.json");
  await writeFile(owner, JSON.stringify({ pid: process.pid }));
  return async () => {
    await unlink(owner);
    await rmdir(lock);
  };
}

// macOS 签名主程序的摘要绑定整包资源封印；复用的 Core 有自己的源码版本。
export async function packagedJourneyIdentity(executable, journey) {
  if (!executable || process.platform !== "darwin") return undefined;
  const resources = join(dirname(executable), "../Resources");
  const build = await readFile(join(resources, "desktop-build.json"), "utf8").then(
    JSON.parse,
    (error) => {
      if (error.code !== "ENOENT") throw error;
      return {};
    },
  );
  const signature = spawnSync(
    "/usr/bin/codesign",
    ["--verify", "--deep", "--strict", join(resources, "../..")],
    { timeout: 30000 },
  );
  let source = build.source;
  if (!source && process.env.AREAL_GUI_PACKAGE_EVIDENCE) {
    const revision = await installedGuiRevision(
      join(resources, "../.."),
      process.env.AREAL_GUI_PACKAGE_EVIDENCE,
    );
    source = { revision, dirty: false };
  }
  return {
    journey,
    signatureVerified: signature.status === 0,
    candidateRevision: source?.revision ?? null,
    dirty: source?.dirty ?? null,
    artifactSha: createHash("sha256")
      .update(await readFile(executable))
      .digest("hex"),
  };
}
