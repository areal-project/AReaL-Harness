// @ts-check
"use strict";
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { realpath } = require("node:fs/promises");
const { join, dirname, basename } = require("node:path");
const execute = promisify(execFile);
// 修复模式会包装无参数的复查回调。只在本次原生准备完成后的调用链中标记目标包。
/** @type {import("node:async_hooks").AsyncLocalStorage<string>} */
const nativeRecheck = new (require("node:async_hooks").AsyncLocalStorage)();
const psOptions = { maxBuffer: 4 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } };
/** @param {string} path */
const canonical = (path) => realpath(path).catch(() => null);
/** @param {string} message @param {ReturnType<typeof processes>} [children] */
const blocked = (message, children = []) =>
  Object.assign(new Error(message), {
    code: "LIFECYCLE_BLOCKED",
    blockers: children.map(({ pid, executable, parent, uid }) => ({
      pid,
      name: basename(executable),
      parent,
      uid,
    })),
  });
/** @param {string[]} args */
const processList = (args) =>
  execute("/bin/ps", ["-ww", ...args], psOptions).then(({ stdout }) => stdout);
// ps 仅在退出码为 1 且无错误输出时证明目标进程已退出。
/** @param {unknown} error */
function processExited(error) {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    error.code === 1 &&
    "stderr" in error &&
    typeof error.stderr === "string" &&
    !error.stderr.trim()
  );
}
/** @param {Parameters<typeof assertPackageUsersReleased>[0] & {backend?:InstanceType<typeof import('../core/service-client.cjs').SharedCoreBackend>,offline?:boolean}} options */
async function releasePackageForInstall({ backend, offline = false, ...options }) {
  const target = backend?.desktopOwner.target;
  const epoch = backend?.nativeHostEpoch;
  const runtime = offline || backend?.serviceExited ? undefined : await backend?.packageRuntime();
  if (!offline && !backend?.serviceExited && !runtime)
    throw blocked("无法确认后台及延迟加载资源已迁出安装包。");
  const recheck = () => assertPackageUsersReleased({ home: backend?.home, ...options, runtime });
  await recheck();
  if (
    offline &&
    backend &&
    (backend.desktopOwner.target !== target ||
      backend.nativeHostEpoch !== epoch ||
      backend.connecting ||
      backend.initializing ||
      ("archiving" in backend && backend.archiving) ||
      backend.hostStopInFlight ||
      backend.restarting ||
      backend.lifecyclePending)
  )
    throw blocked("后台状态已变化，请重新核查安装包占用。");
  if (
    runtime &&
    (!backend?.status.connected || backend.desktopOwner.target?.generation !== runtime.generation)
  )
    throw blocked("后台已换代，请重新核查安装包占用。");
  return recheck;
}
/** @param {string} stdout */
function processes(stdout) {
  return stdout.split("\n").flatMap((line) => {
    const match =
      /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.+)$/.exec(line);
    if (!match) return [];
    const [, pid, parent, uid, started, executable] = match;
    return [{ pid: Number(pid), parent: Number(parent), uid: Number(uid), started, executable }];
  });
}
/** @param {ReturnType<typeof processes>[number]|undefined} a @param {ReturnType<typeof processes>[number]} b */
const sameProcess = (a, b) =>
  !!a && a.pid === b.pid && a.uid === b.uid && a.started === b.started && a.parent === b.parent;
/** @param {ReturnType<typeof processes>[number]} child @param {string} shipIt @param {unknown} actual */
async function verifiedOrExitedShipIt(child, shipIt, actual) {
  if (child.uid === 0 || child.uid !== process.getuid?.()) return false;
  const missing = typeof actual !== "string";
  if (!missing && (!actual.startsWith("/") || (await canonical(actual)) !== shipIt)) return false;
  try {
    const after = processes(
      await processList(["-p", String(child.pid), "-o", "pid=,ppid=,uid=,lstart=,comm="]),
    )[0];
    // UID 变化或 PID 复用不能证明占用已解除。缺少内核路径时只接受 ps 明确报告退出。
    return !missing && sameProcess(after, child) && after?.executable === child.executable;
  } catch (error) {
    return processExited(error);
  }
}
/** @param {{pid:number,parent:number,uid:number,started:string,executable:string}} child @param {string} database */
async function ownsReporter(child, database) {
  if (child.uid !== process.getuid?.()) return false;
  try {
    const detail = processes(
      await processList(["-p", String(child.pid), "-o", "pid=,ppid=,uid=,lstart=,args="]),
    )[0];
    if (!sameProcess(detail, child) || !detail) return false;
    const command = detail.executable;
    // ps 不提供无损 argv；引号、转义或重复参数不能作为归属证明。
    if (/["'\\\r\n]/.test(command)) return false;
    const [marker, ...duplicates] = command.matchAll(/(?:^|\s)--database=/g);
    if (!marker || duplicates.length) return false;
    const value = command
      .slice(marker.index + marker[0].length)
      .split(/\s--[A-Za-z][\w-]*(?:=|\s|$)/, 1)[0];
    if (!value || (await canonical(value)) !== database) return false;
    const after = processes(
      await processList(["-p", String(child.pid), "-o", "pid=,ppid=,uid=,lstart=,comm="]),
    )[0];
    return sameProcess(after, child) && after?.executable === child.executable;
  } catch {
    return false;
  }
}
// 修复模式不能执行损坏或校验未通过的程序。用系统 JXA 调用同一个只读内核接口，PID 仅作参数。
const processPathsScript = `ObjC.import("Foundation")
ObjC.bindFunction("proc_pidpath", ["int", ["int", "void *", "uint32"]])
function run(args) {
  const paths = {}
  for (const pid of args) {
    const data = $.NSMutableData.dataWithLength(4096)
    const length = $.proc_pidpath(Number(pid), data.mutableBytes, 4096)
    if (length <= 0) continue
    data.length = length
    paths[pid] = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding))
  }
  return JSON.stringify(paths)
}`;
/** @param {string} bundle @param {number[]} pids @param {boolean} [repair] @returns {Promise<Record<string,unknown>>} */
async function kernelPaths(bundle, pids, repair = false) {
  if (!pids.length) return {};
  const binary = join(bundle, "Contents/Resources/areal-core/bin/areal");
  const options = { ...psOptions, timeout: 5000, killSignal: /** @type {const} */ ("SIGKILL") };
  if (!repair) {
    try {
      const { stdout } = await execute(
        binary,
        ["host", "executable-paths", ...pids.map(String)],
        options,
      );
      return JSON.parse(stdout);
    } catch {
      console.warn("Bundled process lookup unavailable, using macOS process paths");
    }
  }
  const { stdout } = await execute(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", processPathsScript, ...pids.map(String)],
    options,
  );
  return JSON.parse(stdout);
}

/** @param {number} pid @param {string} comm @param {string} bundle */
async function deletedExecutableOutside(pid, comm, bundle) {
  // 已 unlink 的可执行文件可能没有 proc_pidpath。必须找到对应文本映射，单独的 dyld 映射不能证明来源。
  if (!comm.startsWith("/") || comm.startsWith(bundle + "/")) return false;
  try {
    const { stdout } = await execute(
      "/usr/sbin/lsof",
      ["-nP", "-a", "-p", String(pid), "-d", "txt", "-F0pn"],
      { ...psOptions, timeout: 5000 },
    );
    const fields = stdout.split("\0").map((value) => value.replace(/^\n/, ""));
    if (fields[0] !== "p" + pid) return false;
    const parent = await canonical(dirname(comm));
    const expected = parent && join(parent, basename(comm));
    let matched = false;
    for (const entry of fields) {
      if (!entry.startsWith("n")) continue;
      const path = entry.slice(1);
      if (!path.startsWith("/") || path.startsWith(bundle + "/")) return false;
      if (path === expected) matched = true;
    }
    return matched;
  } catch {
    return false;
  }
}

/**
 * 针对总览 `ps` 输出中未能严格解析的行，按 PID 二次精确查询 `stat=` 与完整可执行路径并核对归属：
 * - 只有该 PID 已退出、确认为僵尸进程（stat 以 Z 开头）或已解析出真实路径且不在当前安装包目录内时才允许跳过；
 * - 绝不仅凭不同 UID 跳过（其他用户也可能通过别名路径运行共享 `.app`），凡归属仍不确定一律保守阻断。
 * @param {string} line
 * @param {string} bundle
 * @param {(args: string[]) => Promise<string>} [queryProcess]
 * @param {(path: string) => Promise<string|null>} [resolveCanonical]
 * @param {Record<string,unknown>} [kernel]
 * @param {ReturnType<typeof processes>[number]} [expected]
 * @param {boolean} [repair]
 */
async function isProvablyUnrelatedPsLine(
  line,
  bundle,
  queryProcess = processList,
  resolveCanonical = canonical,
  kernel,
  expected,
  repair,
) {
  const trimmed = line.trim();
  if (!trimmed) return true;
  const pidMatch = /^(\d+)\s+/.exec(trimmed);
  if (!pidMatch) return false;
  const pid = Number(pidMatch[1]);
  if (!Number.isSafeInteger(pid) || pid < 0) return false;
  if (pid === 0) return true;
  let detailStdout;
  try {
    detailStdout = await queryProcess([
      "-p",
      String(pid),
      "-o",
      "pid=,ppid=,uid=,stat=,lstart=,comm=",
    ]);
  } catch (error) {
    return processExited(error);
  }
  const detailLine = detailStdout
    .split("\n")
    .map((entry) => entry.trim())
    .find(Boolean);
  if (!detailLine) return true;
  const parsed =
    /^(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(
      detailLine,
    );
  if (!parsed) return false;
  const [, detailPid, detailPpid, uid, stat, started, rawComm] = parsed;
  if (Number(detailPid) !== pid) return false;
  // 真实内核态/僵尸态无法持有活动应用包执行句柄。
  if (stat.startsWith("Z")) return true;
  if (
    expected &&
    (expected.started !== started ||
      expected.parent !== Number(detailPpid) ||
      expected.uid !== Number(uid) ||
      expected.executable !== rawComm)
  )
    return false;
  const comm = rawComm.trim();
  if (Number(detailPpid) === 0 && !comm.startsWith("/")) return true;
  if (comm.startsWith(bundle + "/")) return false;
  const resolved = comm.startsWith("/") && (await resolveCanonical(comm));
  if (resolved) return resolved !== bundle && !resolved.startsWith(bundle + "/");
  /** @type {Record<string,unknown>} */
  const paths =
    kernel ??
    (await kernelPaths(bundle, [pid], repair).catch((error) => {
      console.warn("kernel process path lookup failed, treating path as unknown", error);
      return {};
    }));
  const path = paths[String(pid)];
  if (typeof path !== "string" || !path.startsWith("/"))
    return deletedExecutableOutside(pid, comm, bundle);
  const actual = await resolveCanonical(path);
  if (!actual) return deletedExecutableOutside(pid, comm, bundle);
  return actual !== bundle && !actual.startsWith(bundle + "/");
}
/** @typedef {{packaged?:boolean,repair?:boolean,sleep?:(ms:number)=>Promise<void>,executable?:string,profile?:string,home?:string,runtime?:{pid:number,executable:string,generation:string}}} PackageOptions */
/** @param {PackageOptions} [options] @returns {Promise<void>} */
async function assertPackageUsersReleased(options = {}, retries = 4) {
  const { packaged, executable = process.execPath, profile, home } = options;
  if (!packaged || process.platform !== "darwin") return;
  const actual = await realpath(executable);
  const boundary = actual.lastIndexOf(".app/Contents/");
  if (boundary < 0) throw new Error("无法核对当前安装包来源");
  const bundle = actual.slice(0, boundary + 4);
  const stdout = await processList(["-axo", "pid=,ppid=,uid=,lstart=,comm="]);
  const nonEmptyLines = stdout.split("\n").filter((line) => line.trim());
  const running = processes(stdout);
  if (running.length !== nonEmptyLines.length) {
    const unparsed = nonEmptyLines.filter((line) => processes(line).length === 0);
    const checks = await Promise.all(
      unparsed.map((line) =>
        isProvablyUnrelatedPsLine(
          line,
          bundle,
          processList,
          canonical,
          undefined,
          undefined,
          options.repair,
        ),
      ),
    );
    if (checks.some((safe) => !safe)) throw blocked("无法完整核对运行程序信息，请稍后重试安装。");
  }
  // 只豁免本端 Electron 及其标准渲染/辅助进程。独立服务即使是 Main 的直接子进程也必须核对。
  const current = new Set([process.pid]);
  const paths = new Map();
  for (const child of running)
    if (!current.has(child.pid) && child.executable.startsWith("/") && !paths.has(child.executable))
      paths.set(child.executable, canonical(child.executable));
  await Promise.all([...paths].map(async ([path, actual]) => paths.set(path, await actual)));
  const runtime = options.runtime;
  if (
    runtime &&
    (runtime.executable.startsWith(bundle + "/") ||
      !running.some(
        (child) =>
          child.pid === runtime.pid &&
          child.uid === process.getuid?.() &&
          paths.get(child.executable) === runtime.executable,
      ))
  )
    throw blocked("运行中的后台与已验证的外部运行包不一致。");
  const unknown = running.filter(
    (child) => child.pid > 0 && !current.has(child.pid) && !paths.get(child.executable),
  );
  const framework = join(bundle, "Contents/Frameworks/Squirrel.framework");
  const target = nativeRecheck.getStore();
  const candidate =
    target && (await canonical(target)) === actual
      ? await canonical(join(framework, "Resources/ShipIt"))
      : null;
  const shipIt =
    candidate?.startsWith(framework + "/") && candidate.endsWith("/Resources/ShipIt")
      ? candidate
      : null;
  const pids = unknown.map((child) => child.pid);
  if (shipIt)
    for (const child of running) if (paths.get(child.executable) === shipIt) pids.push(child.pid);
  /** @type {Record<string, unknown>} */
  const kernel = await kernelPaths(bundle, pids, options.repair).catch((error) => {
    console.warn("kernel process path lookup failed, treating paths as unknown", error);
    return {};
  });
  // launchd 降权前，ps 总览可能还没有路径，内核已指向本包 ShipIt。只触发整包重查，不豁免 root。
  if (shipIt && retries > 0) {
    for (const child of running) {
      if (child.parent !== 1 || child.uid !== 0) continue;
      const path = paths.get(child.executable);
      const executable = kernel[child.pid];
      if (
        path === shipIt ||
        (!path &&
          typeof executable === "string" &&
          executable.startsWith("/") &&
          (await canonical(executable)) === shipIt)
      ) {
        await (options.sleep ?? delay)(100);
        return assertPackageUsersReleased(options, retries - 1);
      }
    }
  }
  for (const child of unknown) {
    if (
      !(await isProvablyUnrelatedPsLine(
        child.pid + " " + child.executable,
        bundle,
        processList,
        canonical,
        kernel,
        child,
      ))
    )
      throw blocked("无法核对运行程序的安装来源。进程 " + child.pid, [child]);
  }
  for (;;) {
    const before = current.size;
    for (const child of running) {
      const path = paths.get(child.executable);
      if (
        current.has(child.parent) &&
        child.uid === process.getuid?.() &&
        path?.startsWith(bundle + "/Contents/Frameworks/") &&
        /^[^/]+ Helper( \([^)]+\))?\.app\/Contents\/MacOS\/[^/]+ Helper( \([^)]+\))?$/.test(
          path.slice((bundle + "/Contents/Frameworks/").length),
        )
      )
        current.add(child.pid);
    }
    if (current.size === before) break;
  }
  const reporters = new Map();
  const reporter = "Electron Framework.framework/Helpers/chrome_crashpad_handler";
  /** @type {Array<[string, string|undefined]>} */
  const locations = [
    ["", profile && join(profile, "diagnostics/main-crashes")],
    // 旧安装升级时只排除已经核实数据库归属的崩溃报告进程。
    [
      "AReaL Harness Service.app/Contents/Frameworks",
      home && join(home, "diagnostics/desktop-crashes"),
    ],
  ];
  for (const [relative, directory] of locations) {
    if (!directory || /["'\\\r\n]| --/.test(directory)) continue;
    const [path, database] = await Promise.all([
      canonical(join(bundle, "Contents/Frameworks", relative, reporter)),
      canonical(directory),
    ]);
    if (path && database) reporters.set(path, database);
  }
  const blockers = [];
  for (const child of running) {
    const path = paths.get(child.executable);
    // 同时检查原始路径，防止包内指向外部的链接被当作无关应用跳过。
    if (
      current.has(child.pid) ||
      (!path?.startsWith(bundle + "/") && !child.executable.startsWith(bundle + "/"))
    )
      continue;
    if (basename(child.executable) === "ShipIt" || (path && basename(path) === "ShipIt")) {
      if (shipIt && path === shipIt && child.parent === 1) {
        if (await verifiedOrExitedShipIt(child, shipIt, kernel[child.pid])) continue;
      }
      blockers.push(child);
      continue;
    }
    const database = reporters.get(path);
    if (database && (await ownsReporter(child, database))) continue;
    blockers.push(child);
  }
  if (blockers.length)
    throw blocked(
      "这份安装包仍被其他应用会话或独立 CLI 使用。请从其原配置目录安全退出后重试安装。进程 " +
        blockers.map((child) => child.pid).join("、"),
      blockers,
    );
}
// 所有用户共享同一内核目录身份，别名、配置目录和 HOME 均不参与键。
// 原生替换产生新的目录身份。旧包的未知交接即使进程退出也不能自动重试。
const fs = require("node:fs");
/** @param {string} executable */
function installIdentity(executable) {
  const actual = fs.realpathSync.native(executable);
  const boundary = actual.lastIndexOf(".app/Contents/");
  if (boundary < 0) throw blocked("无法核对安装包身份。");
  const bundle = actual.slice(0, boundary + 4);
  const { dev, ino, uid } = fs.statSync(bundle, { bigint: true });
  return { path: join("/var/tmp", `areal-install-${dev}-${ino}.fence`), uid };
}
/** @param {string} executable */
function installMarker(executable) {
  return installIdentity(executable).path;
}
/** @param {string} executable */
function admitPackageLaunch(executable) {
  const { path, uid } = installIdentity(executable);
  /** @param {import("node:fs").BigIntStats} entry */
  const trusted = (entry) =>
    entry.isFile() && [0n, uid, BigInt(process.geteuid?.() ?? -1)].includes(entry.uid);
  const entry = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!entry || !trusted(entry)) return;
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (!trusted(fs.fstatSync(fd, { bigint: true }))) return;
  } catch (error) {
    // 其他用户的有效围栏可能为 0600，不能因不可读而放行。
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  throw blocked("安装交接尚未确认。请核查原生安装结果或重新安装。");
}
/** @param {string} path */
function syncParent(path) {
  const parent = fs.openSync(dirname(path), "r");
  try {
    fs.fsyncSync(parent);
  } finally {
    fs.closeSync(parent);
  }
}
/** @param {string} executable @param {string} version */
function acquireInstallFence(executable, version) {
  const path = installMarker(executable);
  /** @type {number} */
  let fd;
  try {
    const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
    fd = fs.openSync(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  } catch {
    throw blocked("此安装包已有安装交接，无法重复安装。");
  }
  const identity = fs.fstatSync(fd, { bigint: true });
  function removeOwned() {
    const current = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (current?.dev === identity.dev && current.ino === identity.ino) {
      fs.unlinkSync(path);
      syncParent(path);
    }
  }
  function check() {
    const current = fs.lstatSync(path, { bigint: true });
    if (
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      installMarker(executable) !== path
    )
      throw blocked("安装包或安装锁已变化。");
  }
  /** @param {string} phase */
  function record(phase) {
    check();
    const time = Date.now();
    fs.writeFileSync(
      fd,
      JSON.stringify({ phase, version, time, unknownAfter: time + 150000 }) + "\n",
    );
    fs.fsyncSync(fd);
  }
  try {
    record("acquired");
    syncParent(path);
  } catch (error) {
    try {
      removeOwned();
    } finally {
      fs.closeSync(fd);
    }
    throw error;
  }
  let submitted = false;
  let closed = false;
  return {
    check,
    submit() {
      record("submitted");
      submitted = true;
    },
    takeover() {
      if (!closed) record("nativeTakeover");
    },
    fail() {
      if (closed) return;
      closed = true;
      try {
        if (submitted) record("unknown");
        else removeOwned();
      } finally {
        fs.closeSync(fd);
      }
    },
  };
}
module.exports = {
  nativeRecheck,
  acquireInstallFence,
  admitPackageLaunch,
  installMarker,
  kernelPaths,
  assertPackageUsersReleased,
  releasePackageForInstall,
  isProvablyUnrelatedPsLine,
};
