"use strict";
// CLI 自动拉起的 Host 用 setsid 脱离测试进程组，测试结束或 Ctrl-C 都碰不到它；
// 这里在测试进程退出时按临时目录里的 host/auth-binding.json 逐个 host stop，停不下再 SIGTERM。
const { execFileSync } = require("node:child_process");
const { readFileSync, readdirSync, readlinkSync } = require("node:fs");
const { mkdtemp } = require("node:fs/promises");
const { createRequire } = require("node:module");
const { dirname, join } = require("node:path");

function loadClientNode() {
  try {
    return require("@areal/client/node");
  } catch {
    return createRequire(join(__dirname, "../../clients/gui/package.json"))("@areal/client/node");
  }
}

const roots = new Set();

function trackHostHomes(root) {
  if (roots.size === 0) {
    process.once("exit", stopTrackedHosts);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.once(signal, () => {
        stopTrackedHosts();
        // 脚本自己也监听时让它继续收尾；否则按原信号退出，保持默认语义。
        if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
      });
    }
  }
  roots.add(root);
  return root;
}

// 替代 fs/promises 的 mkdtemp：建出的临时目录在测试退出时会被扫一遍。
async function trackedMkdtemp(prefix, options) {
  return trackHostHomes(await mkdtemp(prefix, options));
}

function stopTrackedHosts() {
  for (const root of roots) {
    for (const descriptor of hostDescriptors(root, 4)) stopHost(descriptor);
  }
}

function hostDescriptors(directory, depth) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "node_modules") continue;
    const path = join(directory, entry.name);
    if (entry.name === "host") {
      try {
        found.push({
          path: join(path, "auth-binding.json"),
          ...JSON.parse(readFileSync(join(path, "auth-binding.json"), "utf8")).identity,
        });
        continue;
      } catch {}
    }
    if (depth > 0) found.push(...hostDescriptors(path, depth - 1));
  }
  return found;
}

function hostCommand(pid) {
  try {
    const args = execFileSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], {
      encoding: "utf8",
    });
    // 测试二进制只运行指定用例，停机仍须由配套 CLI 核对原代际。
    if (/\s--exact server::tests::isolated_remote_host --ignored --nocapture\s*$/.test(args))
      return { cli: process.env.AREAL_CORE_BIN, isolated: true };
    if (!/\shost run(\s|$)/.test(args)) return null;
    const cli =
      process.platform === "linux"
        ? readlinkSync(`/proc/${pid}/exe`)
        : execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return { cli, isolated: false };
  } catch {
    return null;
  }
}

function stopHost({ path, pid, generation }) {
  const command = Number.isInteger(pid) ? hostCommand(pid) : null;
  if (!command?.cli) return;
  const home = dirname(dirname(path));
  try {
    execFileSync(
      command.cli,
      ["host", "stop", "--cancel", "--json", "--expected-generation", generation],
      {
        env: { ...process.env, AREAL_HARNESS_HOME: home, AREAL_HARNESS_SERVICE_HOME: home },
        stdio: "ignore",
        timeout: 30_000,
      },
    );
  } catch {
    // 停止请求被拒或超时：Host 没有 SIGTERM 处理，直接退出；它拥有的项目服务读到生命期管道 EOF 后自行清理。
    const current = hostCommand(pid);
    if (!command.isolated && !current?.isolated && current?.cli === command.cli)
      process.kill(pid, "SIGTERM");
  }
}

// 独立验收脚本仍核对旧版命令输出，Main 不读取或结算原始回执。
/** @typedef {{kind:'stopHost',requestId:string,home:string,hostId:string,generation:string,strategy:'ifIdle'|'cancel'}} HostReference */
/** @typedef {{projectId:string,serviceId:string,serviceGeneration:string,requestId:string,dispatch:'notStarted'|'started',receipt?:{version:1,requestId:string,projectId:string,serviceId:string,serviceGeneration:string,strategy:'ifIdle'|'cancel',state:string,message?:string}}} HostTarget */
/** @typedef {{version:1,requestId:string,hostId:string,generation:string,strategy:'ifIdle'|'cancel',state:string,preparationInterrupted?:boolean,preparationPending?:boolean,hostBlocked?:boolean,blocker?:NonNullable<import('@areal/client/protocol').HostStopReceipt['blocker']>,message?:string,projects:HostTarget[]}} HostReceipt */
const states = new Set([
  "acceptedPending",
  "admissionUnknown",
  "blocked",
  "partial",
  "settlementIncomplete",
  "completed",
]);
/** @param {unknown} value @returns {value is Record<string,unknown>} */
const record = (value) => !!value && typeof value === "object" && !Array.isArray(value);
/** @param {HostReference} reference @param {unknown} value @returns {HostReceipt} */
function readHostReceipt(reference, value) {
  if (
    !record(value) ||
    value.version !== 1 ||
    value.requestId !== reference.requestId ||
    value.hostId !== reference.hostId ||
    value.generation !== reference.generation ||
    value.strategy !== reference.strategy ||
    !states.has(String(value.state)) ||
    !Array.isArray(value.projects) ||
    (value.state === "completed" && !completedStop(value)) ||
    (value.blocker !== undefined &&
      (!record(value.blocker) ||
        value.state !== "blocked" ||
        value.hostBlocked !== true ||
        value.projects.length !== 0 ||
        value.blocker.blockerRequestId === reference.requestId ||
        !["projectId", "method", "blockerRequestId", "generation", "stage"].every(
          (key) =>
            record(value.blocker) && typeof value.blocker[key] === "string" && value.blocker[key],
        ))) ||
    !value.projects.every((target) => {
      if (
        !record(target) ||
        !["projectId", "serviceId", "serviceGeneration", "requestId"].every(
          (key) => typeof target[key] === "string" && target[key],
        ) ||
        !["notStarted", "started"].includes(String(target.dispatch))
      )
        return false;
      if (target.receipt === undefined) return value.state !== "completed";
      const receipt = target.receipt;
      return (
        record(receipt) &&
        receipt.version === 1 &&
        receipt.requestId === target.requestId &&
        receipt.projectId === target.projectId &&
        receipt.serviceId === target.serviceId &&
        receipt.serviceGeneration === target.serviceGeneration &&
        receipt.strategy === reference.strategy &&
        states.has(String(receipt.state)) &&
        (receipt.message === undefined || typeof receipt.message === "string") &&
        (value.state !== "completed" ||
          (target.dispatch === "started" && receipt.state === "completed"))
      );
    })
  )
    throw Object.assign(new Error("Host 回执与原操作身份不一致"), {
      code: "LIFECYCLE_RECEIPT_INVALID",
      submissionUnknown: true,
    });
  return /** @type {HostReceipt} */ (value);
}
/** @param {string} binary @param {HostReference} reference */
async function readOfflineOperation(binary, reference) {
  const { stdout } = await loadClientNode().executeHost(
    binary,
    ["host", "operation", reference.requestId, "--json"],
    {
      env: {
        ...Object.fromEntries(
          ["HOME", "PATH", "TMPDIR", "LANG"].flatMap((key) =>
            process.env[key] ? [[key, process.env[key]]] : [],
          ),
        ),
        AREAL_HARNESS_HOME: reference.home,
      },
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    },
  );
  const value = JSON.parse(stdout);
  if (!record(value) || !Object.hasOwn(value, "operation"))
    throw new Error("Host 原回执查询结果无效");
  return value.operation;
}
/** @param {string} binary @param {HostReference} reference */
async function readOfflineHostReceipt(binary, reference) {
  const operation = await readOfflineOperation(binary, reference);
  return operation == null ? undefined : readHostReceipt(reference, operation);
}
/** @param {Record<string,unknown>} receipt */
function completedStop(receipt) {
  return (
    receipt.state === "completed" &&
    receipt.preparationPending !== true &&
    Array.isArray(receipt.projects) &&
    receipt.projects.every(
      (target) =>
        target?.dispatch === "started" &&
        target.receipt?.state === "completed" &&
        target.receipt.strategy === receipt.strategy &&
        ["projectId", "serviceId", "serviceGeneration", "requestId"].every(
          (key) => typeof target[key] === "string" && target[key] === target.receipt[key],
        ),
    ) &&
    (receipt.localRelay === undefined ||
      (record(receipt.localRelay) && receipt.localRelay.state === "completed"))
  );
}
/** @param {string} binary @param {HostReference} reference */
async function waitReleased(binary, reference) {
  const { executeHost, hostEnvironment } = loadClientNode();
  const { stdout } = await executeHost(
    binary,
    [
      "host",
      "wait-released",
      "--generation",
      reference.generation,
      "--host-id",
      reference.hostId,
      "--stop-request-id",
      reference.requestId,
    ],
    {
      env: hostEnvironment(reference.home),
      timeout: 16000,
    },
  );
  const proof = JSON.parse(stdout);
  if (proof?.released !== true || proof.generation !== reference.generation)
    throw new Error("原后台租约尚未释放");
}
module.exports = {
  trackedMkdtemp,
  completedStop,
  waitReleased,
  readHostReceipt,
  readOfflineHostReceipt,
  readOfflineOperation,
};
