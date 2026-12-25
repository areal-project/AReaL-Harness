import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

// 固定在 Host 已经发布来源的时点。只在隔离的 Host 首次启动之前写入。
export async function seedHostPublication(home, source, projects, files = []) {
  const id = randomUUID();
  const archive = join(home, "host", "imports", id);
  await mkdir(join(archive, "backups"), { recursive: true, mode: 0o700 });
  const store = (path, value) =>
    writeFile(path, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  const alias = (legacyProjectId) => ({ profile: source.profile, legacyProjectId });
  const bindings = projects.map(({ projectId, workspace, aliasId = projectId, ...links }) => {
    const dataDir = join(source.coreHome, aliasId, "state");
    const fields = { projectId, workspace, dataDir, defaultBinding: true };
    const owner = aliasId === projectId ? { kind: "gui", ...alias(aliasId) } : { kind: "cli" };
    return {
      ...fields,
      alias: alias(aliasId),
      scratchDir: join(source.coreHome, aliasId, "scratch"),
      registration: { ...fields, source: owner },
      ...links,
    };
  });
  const originals = [
    { role: "providers", relativeName: "providers.json", original: { kind: "absent" } },
    {
      role: "providerCredentials",
      relativeName: "provider-credentials.json",
      original: { kind: "absent" },
    },
  ];
  const fences = [];
  for (const { role, relativeName, bytes } of files) {
    if (!bytes) {
      originals.push({ role, relativeName, original: { kind: "absent" } });
      continue;
    }
    const backupId = randomUUID();
    await writeFile(join(archive, "backups", backupId + ".bytes"), bytes, { mode: 0o600 });
    originals.push({
      role,
      relativeName,
      original: { kind: "bytes", sha256: sha(bytes), byteLength: bytes.length, backupId },
    });
    const proof = {
      backupId,
      migrationId: id,
      restore: "Use Host import recovery; do not restore legacy writers.",
    };
    const current = role === "pending" ? `AREAL_HOST_MIGRATED\n${JSON.stringify(proof)}` : bytes;
    if (role === "pending") fences.push(relativeName);
    await writeFile(join(source.coreHome, relativeName), current, { mode: 0o600, flag: "wx" });
  }
  const bundle = {
    source,
    sourceId: randomUUID(),
    manifestDigest: sha(JSON.stringify(originals)),
    bindings,
    vaultReceipts: [],
    fences,
  };
  await store(join(archive, "record.json"), {
    ...bundle,
    requestId: id,
    phase: "committed",
    originals,
    secrets: [],
    blockers: [],
  });
  // Host 对 serde_json::Value 的有序键编码取摘要。
  const sorted = (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value;
  await store(join(archive, "committed.json"), {
    bundleDigest: sha(JSON.stringify(bundle, sorted)),
    receipt: { requestId: id, sourceId: bundle.sourceId, bindings },
  });
}
