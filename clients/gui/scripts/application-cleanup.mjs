import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { join, relative, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { withSmokeDeadline } from "./smoke-deadline.mjs";
const executeFile = promisify(execFile);
const require = createRequire(new URL("../app/package.json", import.meta.url));

function readOptionalJson(path) {
  return readFile(path, "utf8")
    .then(JSON.parse)
    .catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
}

function parseHostOperationRecord(name, raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid Host operation record ${name}: ${error.message}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid Host operation record ${name}: expected JSON object`);
  }
  return { name, ...parsed };
}

export async function readHostOperations(serviceHome) {
  const dbPath = join(serviceHome, "host", "host.db");
  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
    try {
      const rows = db
        .prepare("SELECT name, payload FROM host_journal WHERE kind = 'operations' ORDER BY name")
        .all();
      return rows.map((row) => {
        const text =
          typeof row.payload === "string" ? row.payload : Buffer.from(row.payload).toString("utf8");
        return parseHostOperationRecord(String(row.name), text);
      });
    } finally {
      db.close();
    }
  }
  const directory = join(serviceHome, "host", "operations");
  let entries;
  try {
    entries = await readdir(directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const records = [];
  for (const name of entries.filter((entry) => entry.endsWith(".json")).sort()) {
    records.push(parseHostOperationRecord(name, await readFile(join(directory, name), "utf8")));
  }
  return records;
}

export async function readFixtureHost(env) {
  const binding = await readOptionalJson(
    join(env.AREAL_HARNESS_SERVICE_HOME, "host", "auth-binding.json"),
  );
  if (!binding) return null;
  assert.ok(
    binding.identity?.hostId && binding.identity?.generation,
    "fixture Host binding missing identity",
  );
  return binding.identity;
}

export async function readFixtureStop(binary, home) {
  // V2 清单仅提供请求 ID。回执仍从 Host 查询，调用方核对原代际。
  const inventory = await readOptionalJson(join(home, "host", "inventory-manifest.json"));
  if (!inventory) return readOptionalJson(join(home, "host", "stop.json"));
  const requestId = inventory.completed_stop;
  if (!requestId) return null;
  const { readOfflineOperation } = require("../scripts/support/host-cleanup.cjs");
  const receipt = await readOfflineOperation(binary, { home, requestId });
  assert.equal(receipt?.requestId, requestId);
  return receipt;
}

export async function settleFixtureHostAfterQuit(binary, env, evidence, { host, pid }) {
  const home = env.AREAL_HARNESS_SERVICE_HOME;
  const current = await readFixtureHost(env);
  host ??= current;
  if (!host) {
    await assertApplicationStopped(binary, env, { pid });
    return null;
  }
  assert.ok(Number.isSafeInteger(host.pid) && host.pid > 1, "fixture Host PID is available");
  assert.ok(
    !current || (current.hostId === host.hostId && current.generation === host.generation),
    "fixture cleanup must address the original Host generation",
  );
  const [stopped, release] = await Promise.all([
    readFixtureStop(binary, home),
    readOptionalJson(join(home, "host", "release.json")),
  ]);
  const belongsToHost = (record) =>
    record?.hostId === host.hostId && record.generation === host.generation;
  const original = belongsToHost(stopped) ? stopped : null;
  const idleStop = release?.generation === host.generation ? release.stopRequestId : null;
  if (!original && !idleStop) {
    assert.ok(current, "the original Host exited without stop evidence");
    return stopAndAssertFixtureHost(binary, env, evidence, { pid });
  }

  const reference = {
    kind: "stopHost",
    home,
    hostId: host.hostId,
    generation: host.generation,
    requestId: original?.requestId ?? idleStop,
    strategy: original?.strategy ?? "ifIdle",
  };
  await writeFile(join(evidence, "host-stop-reference.json"), JSON.stringify(reference, null, 2));
  await assertApplicationStopped(binary, env, { pid, hostPid: host.pid });
  const { readOfflineHostReceipt } = require("../scripts/support/host-cleanup.cjs");
  const receipt = await readOfflineHostReceipt(binary, reference);
  await writeFile(join(evidence, "host-stop.json"), JSON.stringify(receipt ?? null, null, 2));
  assert.equal(receipt?.state, "completed", "original fixture Host stop remains UNKNOWN");
  return receipt;
}

export async function makeFixtureDirectoriesWritable(directory, { chmodDirectory = chmod } = {}) {
  const mode = (await stat(directory)).mode & 0o777;
  if ((mode & 0o700) !== 0o700) {
    try {
      await chmodDirectory(directory, 0o700);
    } catch (error) {
      if (error.code !== "EPERM" && error.code !== "EROFS") throw error;
    }
  }
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory())
      await makeFixtureDirectoriesWritable(join(directory, entry.name), { chmodDirectory });
  }
}

export async function stopFixtureHost(binary, home, evidence) {
  const descriptor = await readFixtureHost({ AREAL_HARNESS_SERVICE_HOME: home });
  if (!descriptor) return null;
  const { HostClient } = require("@areal/client/node");
  const {
    readHostReceipt,
    readOfflineHostReceipt,
  } = require("../scripts/support/host-cleanup.cjs");
  const reference = {
    kind: "stopHost",
    requestId: randomUUID(),
    home,
    hostId: descriptor.hostId,
    generation: descriptor.generation,
    strategy: "cancel",
  };
  await writeFile(join(evidence, "host-stop-reference.json"), JSON.stringify(reference, null, 2));
  const host = new HostClient();
  try {
    let receipt;
    try {
      await host.connect(home);
      assert.equal(host.hostId, reference.hostId);
      assert.equal(host.generation, reference.generation);
      receipt = readHostReceipt(
        reference,
        await host.stop(reference.requestId, reference.generation, reference.strategy),
      );
    } catch {
      host.close();
      const pollOfflineReceipt = async (targetReference) => {
        const deadline = Date.now() + 60_000;
        let current = await readOfflineHostReceipt(binary, targetReference);
        // 宿主按顺序排空大量项目（如 30+ 冷启动项目）时，30s 控制调用可能先超时，
        // 此时只轮询同一原始停机回执直到离开进行中状态，不重放新的停机请求。
        while (
          current &&
          (current.state === "acceptedPending" || current.state === "partial") &&
          Date.now() < deadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          current = await readOfflineHostReceipt(binary, targetReference);
        }
        return current;
      };
      receipt = await pollOfflineReceipt(reference);
      if (!receipt) {
        // 退出时的 releaseWhenUnused 可能先于显式 cancel 完成原代际停机；只认领同一 hostId+generation 的离线回执。
        const [stopped, release] = await Promise.all([
          readFixtureStop(binary, home),
          readOptionalJson(join(home, "host", "release.json")),
        ]);
        const matched =
          stopped?.hostId === descriptor.hostId && stopped.generation === descriptor.generation
            ? { requestId: stopped.requestId, strategy: stopped.strategy ?? "ifIdle" }
            : release?.generation === descriptor.generation && release.stopRequestId
              ? { requestId: release.stopRequestId, strategy: "ifIdle" }
              : null;
        if (matched?.requestId) {
          receipt = await pollOfflineReceipt({ ...reference, ...matched });
        }
      }
    }
    await writeFile(join(evidence, "host-stop.json"), JSON.stringify(receipt ?? null, null, 2));
    assert.equal(receipt?.state, "completed", "original fixture Host stop remains UNKNOWN");
    return receipt;
  } finally {
    host.close();
  }
}

export async function stopAndAssertFixtureHost(binary, env, evidence, metadata) {
  const descriptor = await readFixtureHost(env);
  const receipt = await stopFixtureHost(binary, env.AREAL_HARNESS_SERVICE_HOME, evidence);
  assert.ok(receipt, "the original fixture Host stop is confirmed");
  assert.ok(
    Number.isSafeInteger(descriptor?.pid) && descriptor.pid > 1,
    "fixture Host PID is available",
  );
  await assertApplicationStopped(binary, env, { ...metadata, hostPid: descriptor.pid });
  return receipt;
}

export async function cleanupSyntheticHostKeychain(hostHome, isolatedRoot) {
  if (process.platform !== "darwin") return [];
  const root = await realpath(isolatedRoot);
  const home = await realpath(hostHome);
  const child = relative(root, home);
  assert.ok(
    child && !child.startsWith("..") && !isAbsolute(child),
    "Host home must be inside this fixture",
  );
  const digest = createHash("sha256").update(home).digest("hex");
  const service = `org.areal.host.v1.${digest}`;
  const entries = [];
  const remove = (service, entryId) => {
    const removal = spawnSync(
      "/usr/bin/security",
      ["delete-generic-password", "-s", service, "-a", entryId],
      { stdio: "ignore" },
    );
    const absent = spawnSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-a", entryId],
      { stdio: "ignore" },
    );
    entries.push({
      entryId,
      removal: removal.status,
      absent: absent.status === 44,
    });
    assert.equal(absent.status, 44, "original synthetic Keychain entry is absent");
  };
  // 主密钥按规范化的隔离目录派生，可能先于第一条成功回执创建。
  await readFile(join(home, "host/vault-master.lock")).then(
    () => remove(`org.areal.credential.v1.${digest}`, "master"),
    (error) => {
      if (error.code !== "ENOENT") throw error;
    },
  );
  const cleaned = new Set();
  for (const directory of ["vault-operations", "remote-operations"]) {
    for (const name of await readdir(join(home, "host", directory)).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    })) {
      const receipt = JSON.parse(await readFile(join(home, "host", directory, name), "utf8"));
      assert.equal(name, `${receipt.requestId}.json`);
      if (!["vault.replace", "remote.replace"].includes(receipt.method) || !receipt.entryId)
        continue;
      assert.match(receipt.entryId, /^[a-f0-9-]{36}$/);
      if (cleaned.has(receipt.entryId)) continue;
      cleaned.add(receipt.entryId);
      remove(service, receipt.entryId);
    }
  }
  return entries;
}

export async function assertApplicationStopped(binary, env, metadata) {
  const alive = (pid) => {
    if (!Number.isSafeInteger(pid) || pid <= 1) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code === "ESRCH") return false;
      throw error;
    }
  };
  const deadline = Date.now() + 30000;
  let records;
  do {
    // 使用产品的原生启动适配，同时让同进程中的模型 HTTP 夹具继续响应。
    const { stdout } = await executeFile(binary, ["service", "list", "--json"], {
      env,
      timeout: 20000,
    });
    records = JSON.parse(stdout);
    if (
      !alive(metadata?.pid) &&
      !alive(metadata?.hostPid) &&
      records.every(
        (record) => record.state === "stopped" && !alive(record.hostPid) && !alive(record.corePid),
      )
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(
    `Application quit left a live isolated adapter or Core generation: ${JSON.stringify({
      pid: metadata?.pid ?? null,
      pidAlive: alive(metadata?.pid),
      hostPid: metadata?.hostPid ?? null,
      hostAlive: alive(metadata?.hostPid),
      records,
    })}`,
  );
}

// A failed quit must not leave the test runner held open until the CI job timeout.
// Only the exact child returned by this fixture's Electron launch may be killed.
export async function closeSmokeApplication(
  application,
  timeoutMs = 20000,
  { graceful = false } = {},
) {
  const child = application.process();
  if (!child) throw new Error("Owned Electron process unavailable");
  let onExit;
  const exited = new Promise((resolve, reject) => {
    onExit = (code, signal) => {
      if (code === 0 && signal === null) resolve();
      else reject(new Error(`Owned Electron process exit: code=${code} signal=${signal}`));
    };
    child.once("exit", onExit);
    if (child.exitCode !== null || child.signalCode !== null)
      onExit(child.exitCode, child.signalCode);
  });
  try {
    await withSmokeDeadline(
      "Electron cleanup",
      () =>
        graceful
          ? exited
          : Promise.race([
              exited,
              Promise.resolve()
                .then(() => application.close())
                .then(() => exited),
            ]),
      timeoutMs,
    );
  } catch (error) {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await withSmokeDeadline("owned Electron process exit", () => exited, 5000);
    }
    throw error;
  } finally {
    child.removeListener("exit", onExit);
    // 子进程已退出时，后代继承的 stderr 写端仍可能让 Playwright 管道保持打开。
    if (child.exitCode !== null || child.signalCode !== null) child.stderr?.destroy();
  }
}

export async function closeRecordedSmokeApplication(
  application,
  timeoutMs = 20000,
  prepare = async () => {},
) {
  return closeSmokeApplication(
    {
      process: () => application.process(),
      close: async () => {
        await prepare();
        // Playwright 的 close 先结算录像才请求 app.quit；提前走同一产品退出流程，避免录像挤占退出期限。
        // 仍等待 close 结算录像和进程，不绕过草稿确认、生命周期检查或原有失败期限。
        await application.evaluate(({ app }) => {
          app.quit();
        });
        await application.close();
      },
    },
    timeoutMs,
  );
}
