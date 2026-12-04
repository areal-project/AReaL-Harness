// @ts-check
"use strict";
const { createHash, randomUUID } = require("node:crypto");
const { createReadStream, constants } = require("node:fs");
const { open, link, unlink, realpath, readdir, readFile, rename } = require("node:fs/promises");
const { dirname, join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { executeHost } = require("./host-client.cjs");
const { executables } = require("@areal/workbench/node/bundle");
/** @typedef {'ifIdle'|'cancel'} StopStrategy */
/** @typedef {{version:1,requestId:string,hostId:string,generation:string,pid:number,targetDigest:string,targetIdentity:string,phase:'stopping'|'starting'|'checking',strategy?:StopStrategy}} Upgrade */
/** @typedef {{projectId:string,serviceId:string,serviceGeneration:string,requestId:string,dispatch:string,receipt?:{version:1,requestId:string,projectId:string,serviceId:string,serviceGeneration:string,strategy:string,state:string,message?:string}}} StopTarget */
/** @typedef {{version?:1,requestId:string,hostId:string,generation:string,strategy:string,state:string,projects:StopTarget[],preparationPending?:boolean,preparationInterrupted?:boolean,hostBlocked?:boolean,message?:string}} Receipt */
/** @typedef {import("@areal/client/protocol").Source} GuiSource */
/** @param {unknown} error @param {string} code */
const hasCode = (error, code) => error instanceof Error && "code" in error && error.code === code;
const RECEIPT_STATES = new Set([
  "acceptedPending",
  "admissionUnknown",
  "blocked",
  "partial",
  "settlementIncomplete",
  "completed",
]);
/** @param {unknown} value @returns {value is Record<string,unknown>} */
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
/** @param {Upgrade} record @returns {StopStrategy} */
const recordStrategy = (record) => record.strategy ?? "cancel";

const PRIVATE_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
const MAX_PRIVATE_JSON_BYTES = 256 * 1024;

/** @param {string} path */
async function readPrivate(path) {
  let file;
  try {
    file = await open(path, PRIVATE_READ_FLAGS);
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      throw new Error("应用交接记录权限无效");
    if (stat.size > MAX_PRIVATE_JSON_BYTES) throw new Error("应用交接记录超出大小限制");
    return JSON.parse(await file.readFile("utf8"));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  } finally {
    await file?.close();
  }
}

/**
 * 读取并校验 host/desktop-build.json；仅文件不存在（ENOENT）返回 null，
 * 损坏 JSON、JSON null 或缺少非空 generation/identity 字段均视为无效记录并抛错。
 * @param {string} path
 */
async function readActiveBuildRecord(path) {
  let file;
  try {
    file = await open(path, PRIVATE_READ_FLAGS);
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      throw new Error("应用交接记录权限无效");
    if (stat.size > MAX_PRIVATE_JSON_BYTES) throw new Error("应用构建状态记录超出大小限制");
    const active = JSON.parse(await file.readFile("utf8"));
    if (
      !isObject(active) ||
      typeof active.generation !== "string" ||
      !active.generation ||
      typeof active.identity !== "string" ||
      !active.identity
    )
      throw new Error("应用构建状态记录无效");
    return active;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  } finally {
    await file?.close();
  }
}

/**
 * 读取并校验 host/stop.json；仅文件不存在（ENOENT）返回 null，
 * JSON null、空对象 {}、或缺少非空 hostId/generation/state 字段均视为无效记录并抛错。
 * @param {string} path
 */
async function readPersistedStopRecord(path) {
  let file;
  try {
    file = await open(path, PRIVATE_READ_FLAGS);
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      throw new Error("应用交接记录权限无效");
    if (stat.size > MAX_PRIVATE_JSON_BYTES) throw new Error("应用交接记录超出大小限制");
    const stop = JSON.parse(await file.readFile("utf8"));
    if (
      !isObject(stop) ||
      typeof stop.hostId !== "string" ||
      !stop.hostId ||
      typeof stop.generation !== "string" ||
      !stop.generation ||
      typeof stop.state !== "string" ||
      !stop.state
    )
      throw new Error("旧后台停止记录无效，已保留原记录并阻止新交接");
    return stop;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  } finally {
    await file?.close();
  }
}

/** @param {string} binary */
async function digest(binary) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(binary)) hash.update(chunk);
  return hash.digest("hex");
}

/** @param {string} path */
async function optionalDigest(path) {
  try {
    return await digest(path);
  } catch (error) {
    if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return undefined;
    throw error;
  }
}

/** @param {string} path @param {unknown} value @param {boolean} [replace] @param {()=>boolean} [beforePublish] */
async function publish(path, value, replace = false, beforePublish = undefined) {
  const temporary = `${path}.${randomUUID()}`;
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(value));
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    if (beforePublish && !beforePublish()) return false;
    if (replace) await rename(temporary, path);
    else await link(temporary, path);
    return true;
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
    return false;
  } finally {
    await unlink(temporary).catch((error) => {
      if (!hasCode(error, "ENOENT")) throw error;
    });
  }
}

/** @param {string} binary @param {string[]} roots @param {string} [manifest] */
async function desktopBuildIdentity(binary, roots, manifest) {
  const hash = createHash("sha256").update("areal-native-desktop-v1");
  const directory = dirname(binary);
  for (const name of executables) {
    hash.update(name);
    if (name === "areal") {
      hash.update(await digest(binary));
      continue;
    }
    const packaged = join(directory, "..", "libexec", "areal", name);
    const adjacent = join(directory, name);
    hash.update((await optionalDigest(packaged)) ?? (await optionalDigest(adjacent)) ?? "absent");
  }
  if (manifest) {
    // 发行资源受应用签名封印；启动只读构建清单，开发源码仍逐文件核对。
    const value = JSON.parse(await readFile(manifest, "utf8"));
    if (value?.version !== 1 || !/^[a-f0-9]{64}$/.test(value.identity))
      throw new Error("应用构建清单无效");
    return hash.update(value.identity).digest("hex");
  }
  /** @type {string[]} */
  const files = [];
  /** @type {(string | { name: string, fileIndex: number })[]} */
  const tokens = [];
  /** @param {string} directory */
  async function collect(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      tokens.push(entry.name);
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await collect(path);
      else if (entry.isFile()) {
        const fileIndex = files.length;
        files.push(path);
        tokens.push({ name: entry.name, fileIndex });
      } else throw new Error("应用构建包含不支持的文件");
    }
  }
  for (const root of roots) await collect(root);
  /** @type {Buffer[]} */
  const contents = [];
  const concurrency = 32;
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, files.length) }, async () => {
      while (cursor < files.length) {
        const index = cursor++;
        contents[index] = await readFile(files[index]);
      }
    }),
  );
  for (const token of tokens) {
    if (typeof token === "string") hash.update(token);
    else hash.update(contents[token.fileIndex]);
  }
  return hash.digest("hex");
}

/** @param {Upgrade} record @param {Receipt} receipt */
function validateReceipt(record, receipt) {
  const expectedStrategy = recordStrategy(record);
  if (
    !isObject(receipt) ||
    (receipt.version !== undefined && receipt.version !== 1) ||
    receipt.requestId !== record.requestId ||
    receipt.hostId !== record.hostId ||
    receipt.generation !== record.generation ||
    receipt.strategy !== expectedStrategy ||
    !RECEIPT_STATES.has(String(receipt.state)) ||
    !Array.isArray(receipt.projects)
  )
    throw new Error("应用交接回执与原操作不一致");
  for (const item of receipt.projects) {
    if (
      !isObject(item) ||
      typeof item.projectId !== "string" ||
      !item.projectId ||
      typeof item.serviceId !== "string" ||
      !item.serviceId ||
      typeof item.serviceGeneration !== "string" ||
      !item.serviceGeneration ||
      typeof item.requestId !== "string" ||
      !item.requestId ||
      !["notStarted", "started"].includes(String(item.dispatch))
    )
      throw new Error("应用交接回执子项目字段无效");
    if (item.receipt !== undefined) {
      const child = item.receipt;
      if (
        !isObject(child) ||
        (child.version !== undefined && child.version !== 1) ||
        child.requestId !== item.requestId ||
        child.projectId !== item.projectId ||
        child.serviceId !== item.serviceId ||
        child.serviceGeneration !== item.serviceGeneration ||
        child.strategy !== expectedStrategy ||
        !RECEIPT_STATES.has(String(child.state))
      )
        throw new Error("应用交接子项目回执与原操作不一致");
    }
  }
  if (
    receipt.state === "completed" &&
    !receipt.projects.every(
      (item) =>
        item.dispatch === "started" &&
        item.receipt?.state === "completed" &&
        item.receipt.requestId === item.requestId &&
        item.receipt.serviceGeneration === item.serviceGeneration,
    )
  )
    throw new Error("应用交接尚未确认所有项目停止");
  return receipt;
}

/** @param {Receipt} receipt */
function isSettledRefusal(receipt) {
  if (!Array.isArray(receipt.projects)) return false;
  if (receipt.state === "blocked" && receipt.hostBlocked === true && receipt.projects.length === 0)
    return true;
  if (
    receipt.state === "blocked" &&
    receipt.preparationInterrupted === true &&
    receipt.projects.every(
      (item) => item.dispatch === "notStarted" && item.receipt?.state === "blocked",
    )
  )
    return true;
  if (receipt.state !== "blocked" && receipt.state !== "partial") return false;
  if (!receipt.projects.some((item) => item.receipt?.state === "blocked")) return false;
  return receipt.projects.every(
    (item) =>
      (item.dispatch === "started" &&
        (item.receipt?.state === "completed" || item.receipt?.state === "blocked")) ||
      (item.dispatch === "notStarted" && item.receipt?.state === "blocked"),
  );
}

/** @param {unknown} activity */
function isIdleActivity(activity) {
  if (
    !isObject(activity) ||
    activity.complete !== true ||
    typeof activity.totalActiveTasks !== "number" ||
    activity.totalActiveTasks !== 0 ||
    !Array.isArray(activity.projects)
  )
    return false;
  return activity.projects.every(
    (project) =>
      isObject(project) &&
      project.state === "observed" &&
      project.idleAllowed === true &&
      project.activeTasks === 0 &&
      project.activeTurns === 0 &&
      project.activeGoals === 0 &&
      project.pendingQueueItems === 0,
  );
}

/** @typedef {(() => Promise<void>) & {deferred?:boolean,kind?:'busy'|'unresolved',reason?:string,hostId?:string,generation?:string,targetDigest?:string}} UpgradeCompletion */
const PRE_ADMISSION_REFUSAL_CODES = new Set([
  "admissionUnknown",
  "stopInProgress",
  "generationMismatch",
  "invalidRequest",
]);
/** @param {unknown} error */
const errorCode = (error) =>
  error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
/** @param {unknown} error */
const isOfflineConnectError = (error) => ["ENOENT", "ECONNREFUSED"].includes(errorCode(error));
/** @param {unknown} record @returns {record is Upgrade} */
function isValidUpgradeRecord(record) {
  return (
    isObject(record) &&
    record.version === 1 &&
    typeof record.requestId === "string" &&
    /^[a-f0-9-]{36}$/i.test(record.requestId) &&
    typeof record.hostId === "string" &&
    typeof record.generation === "string" &&
    typeof record.pid === "number" &&
    Number.isSafeInteger(record.pid) &&
    record.pid > 0 &&
    typeof record.phase === "string" &&
    ["stopping", "starting", "checking"].includes(record.phase) &&
    typeof record.targetDigest === "string" &&
    /^[a-f0-9]{64}$/i.test(record.targetDigest) &&
    typeof record.targetIdentity === "string" &&
    Boolean(record.targetIdentity) &&
    (record.strategy === undefined || record.strategy === "ifIdle" || record.strategy === "cancel")
  );
}
/**
 * 核实同一 (hostId, generation) 是否已由另一笔权威完成的停止请求干净退出。
 * 仅在 stopping 阶段、stop.json 全项目完成且具备显式无未知结果证明、且 service-run.json 持有同代干净退出身份时返回。
 * @param {string} home
 * @param {Upgrade} record
 * @param {{liveSuccessor?:boolean}} [options]
 * @returns {Promise<Receipt|null>}
 */
async function readCleanGenerationStop(home, record, { liveSuccessor = false } = {}) {
  if (record.phase !== "stopping") return null;
  let stop;
  let serviceRun;
  try {
    [stop, serviceRun] = await Promise.all([
      readPrivate(join(home, "host", "stop.json")),
      readPrivate(join(home, "host", "service-run.json")),
    ]);
  } catch {
    return null;
  }
  if (!isObject(stop) || !isObject(serviceRun)) return null;
  if (
    (stop.version !== undefined && stop.version !== 1) ||
    typeof stop.requestId !== "string" ||
    !/^[a-f0-9-]{36}$/i.test(stop.requestId) ||
    stop.hostId !== record.hostId ||
    stop.generation !== record.generation ||
    stop.state !== "completed" ||
    (stop.strategy !== "ifIdle" && stop.strategy !== "cancel") ||
    !Array.isArray(stop.projects)
  )
    return null;
  if (
    stop.localRelay !== undefined &&
    (!isObject(stop.localRelay) || stop.localRelay.state !== "completed")
  )
    return null;
  for (const item of stop.projects) {
    if (
      !isObject(item) ||
      typeof item.projectId !== "string" ||
      !item.projectId ||
      typeof item.serviceId !== "string" ||
      !item.serviceId ||
      typeof item.serviceGeneration !== "string" ||
      !item.serviceGeneration ||
      typeof item.requestId !== "string" ||
      !item.requestId ||
      item.dispatch !== "started" ||
      !isObject(item.receipt)
    )
      return null;
    const child = item.receipt;
    if (
      (child.version !== undefined && child.version !== 1) ||
      child.requestId !== item.requestId ||
      child.projectId !== item.projectId ||
      child.serviceId !== item.serviceId ||
      child.serviceGeneration !== item.serviceGeneration ||
      child.strategy !== stop.strategy ||
      child.state !== "completed"
    )
      return null;
    // 子项目回执必须显式给出 uninspectedUnknown === 0 与 settled.allowed === true，缺省 lifecycle 不得放行。
    if (
      !isObject(child.lifecycle) ||
      !isObject(child.lifecycle.executionOutcomes) ||
      child.lifecycle.executionOutcomes.uninspectedUnknown !== 0 ||
      !isObject(child.lifecycle.settled) ||
      child.lifecycle.settled.allowed !== true
    )
      return null;
  }
  // 退出证据必须绑定到同一 (hostId, generation)。
  if (
    serviceRun.lastExitKind !== "clean" ||
    serviceRun.lastCleanExitHostId !== record.hostId ||
    serviceRun.lastCleanExitGeneration !== record.generation
  )
    return null;
  if (liveSuccessor) {
    if (serviceRun.active !== true || serviceRun.acknowledgedStopRequestId !== stop.requestId)
      return null;
  } else if (serviceRun.active !== false) {
    return null;
  }
  return /** @type {Receipt} */ (stop);
}
/**
 * 核对前次已认证继任接入持久化写入的已结算交接证明（仅用于停止阶段无回执的旧记录）。
 * @param {string} home
 * @param {Upgrade} record
 */
async function readSettledDesktopHandoff(home, record) {
  if (!record || record.phase !== "stopping") return null;
  const active = await readActiveBuildRecord(join(home, "host", "desktop-build.json")).catch(
    () => null,
  );
  if (!active || active.generation === record.generation) return null;
  const settled = active.settledHandoff;
  if (
    !isObject(settled) ||
    settled.requestId !== record.requestId ||
    settled.hostId !== record.hostId ||
    settled.generation !== record.generation
  )
    return null;
  return settled;
}
/** @param {string} home */
function hostCommandEnv(home) {
  return {
    ...Object.fromEntries(
      ["HOME", "PATH", "TMPDIR", "LANG"].flatMap((key) =>
        process.env[key] ? [[key, process.env[key]]] : [],
      ),
    ),
    AREAL_HARNESS_HOME: home,
    AREAL_HARNESS_SERVICE_HOME: home,
  };
}
/** @param {string} home @param {string} requestId @param {string} [binary] */
async function readOfflineOperationReceipt(home, requestId, binary) {
  if (binary) {
    const resolved = await realpath(binary);
    const result = await executeHost(resolved, ["host", "operation", requestId, "--json"], {
      env: hostCommandEnv(home),
      timeout: 10000,
    });
    return JSON.parse(result.stdout).operation ?? null;
  }
  const digestHex = createHash("sha256").update(requestId).digest("hex");
  const stored = await readPrivate(join(home, "host", "operations", `${digestHex}.json`)).catch(
    () => null,
  );
  return isObject(stored) && isObject(stored.receipt)
    ? /** @type {Receipt} */ (stored.receipt)
    : null;
}
/**
 * 探测磁盘上是否存在“旧后台已离线且无法自动自愈”的交接阻塞记录（只读）。
 * 与 ensureDesktopHost 共用同一条原请求回执与自动自愈判定，避免启动报错与检查结果不一致导致恢复循环。
 * @param {string} home
 * @param {{binary?:string,probeClient?:InstanceType<typeof import("./host-client.cjs").HostClient>}} [options]
 * @returns {Promise<{requestId:string,hostId:string,generation:string,phase:'stopping'|'starting'|'checking'}|null>}
 */
async function inspectOfflineDesktopHandoff(home, options = {}) {
  const path = join(home, "host", "desktop-upgrade.json");
  const record = await readPrivate(path).catch(() => null);
  if (!isValidUpgradeRecord(record)) return null;
  const { HostClient } = require("./host-client.cjs");
  const client = options.probeClient ?? new HostClient();
  let connected = false;
  try {
    await client.connect(home);
    connected = Boolean(client.socket && !client.socket.destroyed);
  } catch (error) {
    if (!isOfflineConnectError(error)) throw error;
  } finally {
    client.close();
  }
  if (connected) return null;
  const receipt = await readOfflineOperationReceipt(home, record.requestId, options.binary);
  if (!receipt) {
    if (
      (await readCleanGenerationStop(home, record)) ||
      (await readSettledDesktopHandoff(home, record))
    )
      return null;
    return {
      requestId: record.requestId,
      hostId: record.hostId,
      generation: record.generation,
      phase: record.phase,
    };
  }
  /** @type {Receipt} */
  let validatedReceipt;
  try {
    validatedReceipt = validateReceipt(record, receipt);
  } catch {
    return null;
  }
  if (validatedReceipt.state === "completed") return null;
  const undispatched = validatedReceipt.projects.every((item) => item.dispatch === "notStarted");
  const preparing =
    validatedReceipt.state === "acceptedPending" && validatedReceipt.preparationPending === true;
  const interrupted =
    validatedReceipt.state === "blocked" &&
    validatedReceipt.preparationInterrupted === true &&
    validatedReceipt.projects.every((item) => item.receipt?.state === "blocked");
  if (undispatched && (preparing || interrupted)) return null;
  return {
    requestId: record.requestId,
    hostId: record.hostId,
    generation: record.generation,
    phase: record.phase,
  };
}
/**
 * 仅在用户明确确认或离线干净退出自动自愈时调用：通过 Host 二进制在排他 host.lock 与交接锁内核对身份并原子移除阻塞记录。
 * @param {string} home
 * @param {{requestId:string,hostId:string,generation:string}} expected
 * @param {{binary:string}} options
 * @returns {Promise<{cleared:boolean}>}
 */
async function clearOfflineDesktopHandoff(home, expected, options) {
  if (!options?.binary) {
    throw Object.assign(new Error("缺少后台程序路径，无法安全清理交接记录。"), {
      code: "DESKTOP_HANDOFF_BINARY_MISSING",
    });
  }
  const resolved = await realpath(options.binary);
  const args = [
    "host",
    "clear-offline-handoff",
    "--request-id",
    expected.requestId,
    "--host-id",
    expected.hostId,
    "--generation",
    expected.generation,
    "--json",
  ];
  const result = await executeHost(resolved, args, {
    env: hostCommandEnv(home),
    timeout: 10000,
  });
  const parsed = JSON.parse(result.stdout);
  if (parsed?.code === "DESKTOP_HANDOFF_HOST_ALIVE") {
    throw Object.assign(new Error("检测到后台仍在运行，无法重置启动记录，请先检查后台。"), {
      code: "DESKTOP_HANDOFF_HOST_ALIVE",
    });
  }
  if (parsed?.code === "DESKTOP_HANDOFF_CHANGED") {
    throw Object.assign(new Error("后台恢复记录已变化，请先重新确认后再恢复。"), {
      code: "DESKTOP_HANDOFF_CHANGED",
    });
  }
  return { cleared: parsed?.cleared === true };
}
/** @param {string} message @param {Upgrade} record @param {boolean} offline */
function offlineHandoffError(message, record, offline) {
  const error = new Error(message);
  if (offline) {
    Object.assign(error, {
      code: "DESKTOP_HANDOFF_UNCONFIRMED_OFFLINE",
      handoff: {
        requestId: record.requestId,
        hostId: record.hostId,
        generation: record.generation,
        phase: record.phase,
      },
    });
  }
  return error;
}
/** @param {string} path @param {string} requestId @param {string} generation */
async function unlinkIfMatching(path, requestId, generation) {
  const current = await readPrivate(path).catch(() => null);
  if (current && current.requestId === requestId && current.generation === generation) {
    await unlink(path).catch((error) => {
      if (!hasCode(error, "ENOENT")) throw error;
    });
  }
}

/** @param {InstanceType<typeof import("./host-client.cjs").HostClient>} client */
async function readDesktopStopState(client) {
  const { socket, hostId, generation } = client;
  if (!socket || socket.destroyed || !hostId || !generation) throw new Error("后台连接已失效");
  let reply;
  if (client.capabilities.includes("stopStateV1")) {
    reply = await client.stopState();
  } else {
    // 旧协议的磁盘指针能否决接入；放行还需要同一认证连接明确报告运行且无停止意图。
    const stop = await readPersistedStopRecord(join(client.home, "host", "stop.json"));
    if (
      stop?.hostId === hostId &&
      stop.generation === generation &&
      !isSettledRefusal(/** @type {Receipt} */ (stop))
    ) {
      return ["acceptedPending", "completed"].includes(String(stop.state))
        ? "stopping"
        : "unsettled";
    }
    const status = await client.status().catch((cause) => {
      throw new Error("旧后台缺少 stopStateV1，无法确认停止状态，请用原版本核对", { cause });
    });
    if (
      status?.state === "running" &&
      status.stopIntent === false &&
      status.restartPending !== false
    )
      throw new Error("旧后台的更新停止预约尚未确认，请先核对原更新");
    reply = {
      hostId: status?.hostId,
      generation: status?.generation,
      state:
        status?.state === "running" && status.stopIntent === false ? "attachable" : "unsettled",
    };
  }
  if (
    client.socket !== socket ||
    socket.destroyed ||
    reply?.hostId !== hostId ||
    reply.generation !== generation ||
    !["attachable", "stopping", "unsettled"].includes(reply.state)
  )
    throw new Error("无法确认当前后台代际的停止状态");
  return reply.state;
}
/** @param {InstanceType<typeof import("./host-client.cjs").HostClient>} client */
async function requireDesktopHostAttachable(client) {
  const state = await readDesktopStopState(client);
  if (state === "stopping")
    throw Object.assign(new Error("旧后台正在完成退出，请稍后重试"), {
      code: "HOST_STOP_IN_PROGRESS",
    });
  if (state !== "attachable")
    throw Object.assign(new Error("旧后台存在未结算的停止操作，请先核对原操作后再重试"), {
      code: "HOST_STOP_UNSETTLED",
    });
}

/**
 * 桌面单实例持有者在接入业务前调用；同一次交接跨应用重启复用原停止回执。
 * @param {InstanceType<typeof import("./host-client.cjs").HostClient>} client
 * @param {{home:string,binary:string,buildIdentity:string,closed?:()=>boolean,allowDeferred?:boolean,reconcileOnly?:boolean,strategy?:StopStrategy,expectedTarget?:{hostId:string,generation:string},stoppedGeneration?:{hostId:string,generation:string},source?:GuiSource}} options
 * @returns {Promise<UpgradeCompletion>}
 */
async function ensureDesktopHost(client, options) {
  const requestedStrategy = options.strategy ?? "ifIdle";
  if (requestedStrategy !== "ifIdle" && requestedStrategy !== "cancel")
    throw new Error("应用交接停止策略无效");
  const reconcileOnly = options.reconcileOnly === true;
  const binary = await realpath(options.binary);
  const environment = {
    ...Object.fromEntries(
      ["HOME", "PATH", "TMPDIR", "LANG"].flatMap((key) =>
        process.env[key] ? [[key, process.env[key]]] : [],
      ),
    ),
    AREAL_HARNESS_HOME: options.home,
    AREAL_HARNESS_SERVICE_HOME: options.home,
  };
  const path = join(options.home, "host", "desktop-upgrade.json");
  const activePath = join(options.home, "host", "desktop-build.json");
  const [targetDigest, { stdout }, initialRecord] = await Promise.all([
    digest(binary),
    executeHost(binary, ["--version"], {
      env: environment,
      timeout: 10000,
    }),
    readPrivate(path),
  ]);
  const version = stdout.trim().replace(/^areal /, "");
  const order = (/** @type {string} */ value) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/.exec(value);
    if (!match) throw new Error("无法确认应用版本");
    return [
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
      match[4] ? 0 : 1,
      Number(match[4] ?? 0),
    ];
  };
  const targetOrder = order(version);
  let recoveredPreparation = false;
  // 区分本次新建待派发的交接记录与磁盘恢复的未知记录；恢复记录绝不重发停止。
  let freshlyCreated = false;
  let waitForLockNext = false;
  let cleanStopRetryCount = 0;
  /** @type {number | null} */
  let stoppingWaitDeadline = null;
  const checkOpen = () => {
    if (options.closed?.()) throw new Error("应用连接已关闭，交接将在下次启动继续");
  };
  /** @param {{ hostId?: string | null, generation?: string | null }} target */
  const isStoppedGeneration = (target) =>
    Boolean(
      options.stoppedGeneration &&
      target.hostId === options.stoppedGeneration.hostId &&
      target.generation === options.stoppedGeneration.generation,
    );
  /** @param {UpgradeCompletion} complete @returns {Promise<UpgradeCompletion>} */
  const guardCompletion = async (complete) => {
    const { hostId, generation } = client;
    if (isStoppedGeneration(client)) throw new Error("应用启动身份尚未确认");
    await requireDesktopHostAttachable(client);
    return Object.assign(
      async () => {
        if (client.hostId !== hostId || client.generation !== generation)
          throw new Error("应用启动身份尚未确认");
        await requireDesktopHostAttachable(client);
        await complete();
      },
      complete,
      { hostId, generation },
    );
  };
  /** @param {string} reason @param {'busy'|'unresolved'} kind @returns {Promise<UpgradeCompletion | null>} */
  const tryDeferredAttach = async (reason, kind) => {
    if (!options.allowDeferred) return null;
    try {
      if (!client.socket || client.socket.destroyed) {
        client.close();
        await client.connect(options.home);
      }
      if (!client.hello || !client.identity || !client.hostId || !client.generation) return null;
      if (isStoppedGeneration(client)) return null;
      const runningOrder = order(client.hello.executableVersion);
      const different = targetOrder.findIndex((part, i) => part !== runningOrder[i]);
      if (different >= 0 && targetOrder[different] < runningOrder[different]) return null;
      if (
        !["stopOperations", "scheduledActivation", "scheduledPreparation"].every((cap) =>
          client.capabilities.includes(cap),
        )
      )
        return null;
      const backend = await client.request("backend.status", {});
      if (backend?.owned !== false) return null;
      if (options.source) {
        // 延后接入只允许只读附着到已发布且无待迁移凭据的来源，绝不向旧 Host 写入迁移或凭据。
        const sourceState = await client.sourceState(options.source);
        if (!sourceState?.sourceId || sourceState.migration?.state === "pending") return null;
      }
      /** @type {UpgradeCompletion} */
      const deferred = async () => {};
      deferred.deferred = true;
      deferred.kind = kind;
      deferred.reason = reason;
      deferred.targetDigest = targetDigest;
      return await guardCompletion(deferred);
    } catch (error) {
      client.close();
      if (
        error &&
        typeof error === "object" &&
        (error.code === "HOST_STOP_IN_PROGRESS" || error.code === "HOST_STOP_UNSETTLED")
      )
        throw error;
      return null;
    }
  };
  /** @type {Upgrade|null} */ let record = initialRecord;
  if (record && !isValidUpgradeRecord(record)) throw new Error("应用交接记录无效");
  const makeComplete = (
    /** @type {string} */ expectedHostId,
    /** @type {string} */ expectedGeneration,
    /** @type {{ settledHandoff?: { requestId: string, hostId: string, generation: string } }} */ completeOptions = {},
  ) =>
    guardCompletion(async () => {
      if (
        !client.identity ||
        client.hostId !== expectedHostId ||
        client.generation !== expectedGeneration ||
        client.hello?.executableDigest !== targetDigest ||
        isStoppedGeneration(client)
      )
        throw new Error("应用启动身份尚未确认");
      await publish(
        activePath,
        {
          generation: expectedGeneration,
          identity: options.buildIdentity,
          ...(completeOptions.settledHandoff
            ? { settledHandoff: completeOptions.settledHandoff }
            : {}),
        },
        true,
      );
      if (record) await unlinkIfMatching(path, record.requestId, record.generation);
    });

  for (;;) {
    checkOpen();
    if (record) {
      // 读取原回执；没有回执不能改 ID 重发。仅本次新建且尚未派发的记录允许发送 stop。
      const dispatchFresh = freshlyCreated;
      freshlyCreated = false;
      const strategy = recordStrategy(record);
      /** @type {Receipt|undefined} */ let receipt;
      /** @type {unknown} */ let stopError;
      let preAdmissionRefused = false;
      let hostOffline = false;
      try {
        if (!client.socket) {
          try {
            await client.connect(options.home);
          } catch (cause) {
            hostOffline = isOfflineConnectError(cause);
            throw cause;
          }
        }
        if (client.hostId === record.hostId && client.generation === record.generation) {
          receipt = (await client.operation(record.requestId)).operation;
          if (!receipt && dispatchFresh) {
            try {
              await requireDesktopHostAttachable(client);
            } catch (cause) {
              // 本次新建、尚未派发，撤回自己的记录，不影响另一客户端的停止。
              await unlinkIfMatching(path, record.requestId, record.generation);
              preAdmissionRefused = true;
              throw cause;
            }
            try {
              receipt = await client.stop(record.requestId, record.generation, strategy);
            } catch (cause) {
              stopError = cause;
              if (
                PRE_ADMISSION_REFUSAL_CODES.has(errorCode(cause)) &&
                client.socket &&
                !client.socket.destroyed &&
                client.hostId === record.hostId &&
                client.generation === record.generation
              ) {
                const confirmed = (await client.operation(record.requestId)).operation;
                if (confirmed) {
                  receipt = confirmed;
                  stopError = undefined;
                } else if (client.socket && !client.socket.destroyed) {
                  // 同代已认证连接确认新 stop 未受理，安全撤回这条新建的交接记录，避免后续重启继续锁死。
                  await unlinkIfMatching(path, record.requestId, record.generation);
                  preAdmissionRefused = true;
                } else {
                  client.close();
                }
              } else {
                client.close();
              }
            }
          }
        }
      } catch (cause) {
        stopError = cause;
        client.close();
      }
      if (!receipt && !preAdmissionRefused) {
        const result = await executeHost(
          binary,
          ["host", "operation", record.requestId, "--json"],
          {
            env: environment,
            timeout: 10000,
          },
        );
        receipt = JSON.parse(result.stdout).operation;
      }
      let connectedNow = Boolean(client.socket && !client.socket.destroyed);
      if (!receipt && !preAdmissionRefused && !connectedNow && !hostOffline) {
        // 先清空已被销毁但仍挂载在 client.socket 上的旧引用，再复探当前 Host 是否已离线或由继任者接管。
        client.close();
        try {
          await client.connect(options.home);
          connectedNow = Boolean(client.socket && !client.socket.destroyed);
        } catch (cause) {
          client.close();
          if (isOfflineConnectError(cause)) hostOffline = true;
        }
      }
      if (
        !receipt &&
        !preAdmissionRefused &&
        hostOffline &&
        !connectedNow &&
        record.phase === "stopping"
      ) {
        const cleanStop =
          (await readCleanGenerationStop(options.home, record)) ??
          (await readSettledDesktopHandoff(options.home, record));
        if (cleanStop) {
          // 仅在离线且能取得排他 host.lock 时自动清理失效的 stopping 记录，彻底杜绝并发误删替代记录。
          let cleared = false;
          try {
            await clearOfflineDesktopHandoff(
              options.home,
              {
                requestId: record.requestId,
                hostId: record.hostId,
                generation: record.generation,
              },
              { binary },
            );
            cleared = true;
          } catch (clearError) {
            const code = errorCode(clearError);
            if (code !== "DESKTOP_HANDOFF_HOST_ALIVE" && code !== "DESKTOP_HANDOFF_CHANGED")
              throw clearError;
            client.close();
            const latest = await readPrivate(path);
            if (latest && !isValidUpgradeRecord(latest)) throw new Error("应用交接记录无效");
            const unchanged =
              latest &&
              latest.requestId === record.requestId &&
              latest.generation === record.generation;
            if (unchanged) {
              // 同一条记录遇到 host.lock 或 desktop-upgrade.lock 持续竞争时共用有限次退避预算，避免无限重试。
              if (cleanStopRetryCount < 3) {
                cleanStopRetryCount += 1;
                await delay(200);
                continue;
              }
              if (code === "DESKTOP_HANDOFF_HOST_ALIVE") hostOffline = false;
            } else {
              record = latest;
              cleanStopRetryCount = 0;
              continue;
            }
          }
          if (cleared) {
            record = null;
            waitForLockNext = true;
            cleanStopRetryCount = 0;
            continue;
          }
        }
      }
      if (!receipt && !preAdmissionRefused && connectedNow && isStoppedGeneration(client)) {
        // 已由上一步 host.stop 停止的代际仍在退出中：先等待其释放锁，再按离线/新代际继续结算原交接。
        client.close();
        stoppingWaitDeadline ??= Date.now() + 30000;
        if (Date.now() >= stoppingWaitDeadline) throw new Error("旧后台正在完成退出，请稍后重试");
        waitForLockNext = true;
        await delay(100);
        continue;
      }
      if (
        !receipt &&
        !preAdmissionRefused &&
        connectedNow &&
        record.phase === "stopping" &&
        client.hostId === record.hostId &&
        client.generation !== record.generation &&
        client.hello?.executableDigest === targetDigest &&
        !isStoppedGeneration(client)
      ) {
        // 继任 Host 已运行目标二进制且同代干净退出证据完整（或前次接入已持久化结算证明）：不执行无锁删除，写入 settledHandoff 供后续离线时在锁内清理。
        const cleanSuccessorStop =
          (await readCleanGenerationStop(options.home, record, { liveSuccessor: true })) ??
          (await readSettledDesktopHandoff(options.home, record));
        if (cleanSuccessorStop) {
          const backend = await client.request("backend.status", {}).catch(() => null);
          const active = await readActiveBuildRecord(activePath);
          if (
            backend?.owned === false &&
            (!active ||
              active.generation !== client.generation ||
              active.identity === options.buildIdentity)
          ) {
            const settledHandoff = {
              requestId: record.requestId,
              hostId: record.hostId,
              generation: record.generation,
            };
            record = null;
            return makeComplete(client.hostId, client.generation, { settledHandoff });
          }
        }
      }
      if (!receipt) {
        const reason =
          stopError instanceof Error && stopError.message
            ? stopError.message
            : typeof stopError === "string"
              ? stopError
              : "";
        const message =
          reason && /admissionUnknown|must be reconciled/i.test(reason)
            ? `应用交接被未核对的项目操作阻塞，请先核对原操作后重试：${reason}`
            : "应用交接结果尚未确认，请重新打开应用继续恢复";
        const deferred = await tryDeferredAttach(message, "unresolved");
        if (deferred) return deferred;
        throw offlineHandoffError(message, record, hostOffline && !connectedNow);
      }
      validateReceipt(record, receipt);
      const undispatched = receipt.projects.every((item) => item.dispatch === "notStarted");
      const preparing = receipt.state === "acceptedPending" && receipt.preparationPending === true;
      const interrupted =
        receipt.state === "blocked" &&
        receipt.preparationInterrupted === true &&
        receipt.projects.every((item) => item.receipt?.state === "blocked");
      if (undispatched && (preparing || interrupted) && !recoveredPreparation) {
        checkOpen();
        const connected = client.socket && !client.socket.destroyed;
        if (!connected) {
          // 继任 Host 只有取得原目录的锁才能结算尚未派发的停止准备。
          client.close();
          await client.connectOrStart(options.home, binary);
        }
        if (client.hostId !== record.hostId)
          throw new Error("应用交接的 Host 身份已变化，原记录已保留");
        if (!connected) continue;
        if (interrupted) {
          // 原请求已被权威回执拒绝，重新按当前代际检查是否仍需交接。
          await unlinkIfMatching(path, record.requestId, record.generation);
          record = null;
          recoveredPreparation = true;
          continue;
        }
        if (client.generation !== record.generation)
          throw new Error("应用交接的停止准备尚未结算，原记录已保留");
      }
      if (["blocked", "partial", "settlementIncomplete"].includes(receipt.state)) {
        if (strategy === "ifIdle" && isSettledRefusal(receipt)) {
          /** @type {"attachable" | "stopping" | "unsettled" | null} */
          let stopState = null;
          if (
            client.socket &&
            !client.socket.destroyed &&
            client.hostId === record.hostId &&
            client.generation === record.generation
          ) {
            try {
              stopState = await readDesktopStopState(client);
            } catch {
              stopState = null;
            }
          }
          if (stopState === "unsettled") {
            client.close();
            throw Object.assign(new Error("旧后台存在未结算的停止操作，请先核对原操作后再重试"), {
              code: "HOST_STOP_UNSETTLED",
            });
          }
          if (stopState === "stopping") {
            client.close();
            throw Object.assign(new Error("旧后台正在完成退出，请稍后重试"), {
              code: "HOST_STOP_IN_PROGRESS",
            });
          }
          if (stopState === "attachable") {
            await unlinkIfMatching(path, record.requestId, record.generation);
            const reason =
              receipt.state === "partial"
                ? "检测到后台仍有运行中的任务，已保留当前后台并继续运行（部分空闲项目已停止，按需会自动恢复）。新版后台可在空闲或手动更新时生效。"
                : "检测到后台仍有运行中的任务，已保留当前后台并继续运行。新版后台可在空闲或手动更新时生效。";
            const deferred = await tryDeferredAttach(reason, "busy");
            if (deferred) return deferred;
            throw Object.assign(new Error(reason), {
              code: "HOST_STOP_BLOCKED",
              receipt,
            });
          }
        }
        const message = "应用交接尚未完成，原交接记录已保留，请重新打开应用继续恢复";
        const deferred = await tryDeferredAttach(message, "unresolved");
        if (deferred) return deferred;
        throw offlineHandoffError(message, record, hostOffline && !connectedNow);
      }
      if (receipt.state !== "completed") {
        if (!client.socket || client.socket.destroyed || client.generation !== record.generation)
          throw offlineHandoffError(
            "应用交接结果尚未确认，请重新打开应用继续恢复",
            record,
            hostOffline && !connectedNow,
          );
        await delay(500);
        continue;
      }
      client.close();
      record.phase = "starting";
      await publish(path, record, true);
      const deadline = Date.now() + 30000;
      for (;;) {
        checkOpen();
        // 新 Host 只有取得同一 home 的独占锁才能认证发布新代际；PID 可能已被其他进程复用。
        if (!client.socket)
          await client.connectOrStart(options.home, binary, { waitForLock: true });
        if (client.hostId !== record.hostId)
          throw new Error("应用交接的 Host 身份已变化，原记录已保留");
        if (client.generation !== record.generation && !isStoppedGeneration(client)) break;
        client.close();
        if (Date.now() >= deadline)
          throw new Error("应用正在完成退出，请稍后重新打开；原交接记录已保留");
        await delay(100);
      }
      if (
        record.targetDigest !== targetDigest ||
        record.targetIdentity !== options.buildIdentity ||
        client.hello?.executableDigest !== targetDigest
      ) {
        // 原停止已结算；重装或其他客户端可能改变目标，交回正常身份检查，不能改绑原请求。
        await unlinkIfMatching(path, record.requestId, record.generation);
        record = null;
        continue;
      }
      record.phase = "checking";
      await publish(path, record, true);
      return makeComplete(client.hostId, client.generation);
    } else {
      if (!client.socket) {
        await client.connectOrStart(
          options.home,
          binary,
          waitForLockNext ? { waitForLock: true } : undefined,
        );
        waitForLockNext = false;
      }
    }
    if (!client.hello || !client.identity) throw new Error("无法确认应用后台身份");
    if (isStoppedGeneration(client)) {
      // 上一步已完成 host.stop 的旧代际仍在收尾退出：等待其释放锁，绝不对其再次发起交接或附着。
      client.close();
      stoppingWaitDeadline ??= Date.now() + 30000;
      if (Date.now() >= stoppingWaitDeadline) throw new Error("旧后台正在完成退出，请稍后重试");
      waitForLockNext = true;
      await delay(100);
      continue;
    }
    let runningOrder;
    try {
      runningOrder = order(client.hello.executableVersion);
    } catch {
      throw new Error("无法确认应用后台版本，请先用原版本安全停止后台，再打开新版应用");
    }
    const different = targetOrder.findIndex((part, i) => part !== runningOrder[i]);
    if (different >= 0 && targetOrder[different] < runningOrder[different])
      throw new Error("已有更新版本正在运行，请打开新版应用");
    if (client.hello.executableDigest === targetDigest) {
      // 只有复用当前产物才需要确认无 Node 后端；旧 Host 仍由原停止回执安全退役。
      const backend = await client.request("backend.status", {});
      const active = await readActiveBuildRecord(activePath);
      if (
        backend.owned === false &&
        (!active ||
          active.generation !== client.generation ||
          active.identity === options.buildIdentity)
      )
        return makeComplete(client.hostId, client.generation);
    }
    if (reconcileOnly) {
      // 自动重连只核对既有交接，绝不静默发起新的后台替换。
      const deferred = await tryDeferredAttach(
        "已恢复连接到当前后台，新版后台可在空闲或手动更新时生效。",
        "busy",
      );
      if (deferred) return deferred;
      throw new Error("当前后台版本不一致，请手动更新后台或重新打开应用");
    }
    if (!client.capabilities.includes("stopOperations"))
      throw new Error("原应用后台不支持安全交接，请先用原版本安全停止后台，再打开新版应用");
    if (
      options.expectedTarget &&
      (client.hostId !== options.expectedTarget.hostId ||
        client.generation !== options.expectedTarget.generation)
    )
      throw Object.assign(new Error("后台身份在确认期间发生变化，请重新确认后再更新"), {
        code: "HOST_IDENTITY_CHANGED",
      });
    if (requestedStrategy === "ifIdle" && options.allowDeferred) {
      // 先只读探测活动状态：若已有活跃任务或状态未确认，直接延后接入，避免停止任何空闲兄弟项目。
      let activity = null;
      if (client.capabilities.includes("activity")) {
        activity = await client.activity().catch(() => null);
      }
      if (!isIdleActivity(activity)) {
        const reason =
          activity && activity.complete === true
            ? "检测到后台仍有运行中的任务，已保留当前后台并继续运行。新版后台可在空闲或手动更新时生效。"
            : "暂时无法确认所有后台任务是否空闲，已保留当前后台。新版后台可在空闲或手动更新时生效。";
        const deferred = await tryDeferredAttach(reason, "busy");
        if (deferred) return deferred;
        if (activity && activity.complete === true) {
          throw Object.assign(new Error(reason), { code: "HOST_STOP_BLOCKED" });
        }
      }
    }
    if ((await digest(binary)) !== targetDigest)
      throw new Error("应用文件在准备期间发生变化，请重新打开应用");
    const state =
      client.socket && !client.socket.destroyed ? await readDesktopStopState(client) : "stopping";
    if (state === "unsettled")
      throw new Error("旧后台存在未结算的停止操作，请先核对原操作后再重试");
    if (state === "stopping") {
      client.close();
      stoppingWaitDeadline ??= Date.now() + 30000;
      if (Date.now() >= stoppingWaitDeadline) throw new Error("旧后台正在完成退出，请稍后重试");
      waitForLockNext = true;
      await delay(100);
      continue;
    }
    const nextRecord = {
      version: 1,
      requestId: randomUUID(),
      hostId: client.hostId,
      generation: client.generation,
      pid: client.identity.pid,
      targetDigest,
      targetIdentity: options.buildIdentity,
      phase: "stopping",
      strategy: requestedStrategy,
    };
    const published = await publish(path, nextRecord, false, () =>
      Boolean(client.socket && !client.socket.destroyed),
    );
    if (!published && (!client.socket || client.socket.destroyed)) {
      // 若在临时文件 write/sync 期间连接断开，beforePublish 阻止 link 发布，直接等待并重连。
      client.close();
      stoppingWaitDeadline ??= Date.now() + 30000;
      if (Date.now() >= stoppingWaitDeadline) throw new Error("旧后台正在完成退出，请稍后重试");
      waitForLockNext = true;
      await delay(100);
      continue;
    }
    record = await readPrivate(path);
    freshlyCreated = Boolean(record && record.requestId === nextRecord.requestId);
  }
}

module.exports = {
  requireDesktopHostAttachable,
  ensureDesktopHost,
  desktopBuildIdentity,
  isIdleActivity,
  isSettledRefusal,
  validateReceipt,
  readCleanGenerationStop,
  inspectOfflineDesktopHandoff,
  clearOfflineDesktopHandoff,
};
