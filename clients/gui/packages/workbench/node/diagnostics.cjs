// @ts-check
"use strict";
const { readModelRequests, dumps, instanceSelection } = require("./model-diagnostics.cjs");
const fs = require("node:fs");
const { join, dirname, resolve } = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { monitorEventLoopDelay } = require("node:perf_hooks");
const { AsyncLocalStorage } = require("node:async_hooks");
const os = require("node:os");
const { buildMonitoringEnvelope } = require("./monitoring-envelope.cjs");
/** @type {AsyncLocalStorage<{operationId:string,active:boolean}>} */
const operations = new AsyncLocalStorage();
const OPERATION_NAMES = new Set([
  "startup",
  "model-configuration",
  "task-send",
  "history-load",
  "reconnect",
  "preload",
  "network-policy",
  "startup-degraded",
  "updater",
  "snapshots",
  "native-state",
]);

/**
 * @typedef {{file:string,line?:number,column?:number,fn?:string}} ProductStackFrame
 * @typedef {{boundary:'main-desktop'|'desktop-core',projectId?:string,coreGeneration?:string,connectionGeneration?:number,hostPid?:number,corePid?:number,serviceId?:string}} SocketTarget
 * @typedef {({type:'socket-open'} & SocketTarget) | ({type:'socket-error',code:unknown} & SocketTarget) | ({type:'socket-close',closeCode:unknown} & SocketTarget)
 * | {type:'operation',name:string,blockers?:unknown,outcome:'started'|'ok'|'failed'|'unknown',durationMs?:number,projectId?:string,coreGeneration?:string,requestId?:string,incidentId?:string,code?:unknown,reason?:unknown}
 * | {type:'command-complete',command:unknown,outcome:'ok'|'failed',durationMs:number}
 * | {type:'model-configuration',phase:'read-proof'|'apply'|'refresh-catalog',outcome:'started'|'ok'|'failed',durationMs:number,projectId:string,coreGeneration?:string,requestId?:string,code?:unknown,reason?:unknown}
 * | {type:'window-ready',windows:number}
 * | {type:'service-topology',state:unknown,projects?:number,connectedProjects?:number}
 * | {type:'desktop-spawn',pid:number} | {type:'desktop-exit',pid:number,exitCode:number|null,signal:string|null}
 * | {type:'desktop-spawn-error',code:unknown} | {type:'application-owner-lost'}
 * | {type:'renderer-gone',reason:unknown,exitCode:unknown} | {type:'renderer-unresponsive'|'renderer-responsive'}
 * | {type:'child-process-gone',processType:unknown,reason:unknown,exitCode:unknown}
 * | {type:'resource-sample',rssBytes:number,heapUsedBytes:number,uptimeSeconds:number,eventLoopDelayMs?:number,eventLoopP50Ms?:number,eventLoopP99Ms?:number,eventLoopMaxMs?:number,eventLoopSamples?:number}
 * | {type:'uncaught-exception',errorName:unknown,code:unknown}
 * | {type:'unhandled-rejection',errorName:unknown,code:unknown}
 * | {type:'renderer-error',source:unknown,level?:unknown,scope?:unknown,errorName:unknown,code?:unknown,frames?:unknown}
 * | {type:'desktop-exit-timeout',cause:'completed-lifecycle'|'external-quit'|'signal',stage:'disconnect'|'metadata'}
 * | {type:'quit-stage',code?:unknown,blockers?:unknown,attempt:number,elapsedMs:number,stage:'checking'|'readiness'|'reconcile'|'native-confirmation'|'stop'|'terminal'|'finalizing'|'disconnect'|'exit-ready'|'canceled'|'failed'|'incomplete'}
 * | {type:'exit-requested'|'process-exit',exitCode:number} | {type:'crash-reporter',state:'ready'|'unavailable'}} Incident
 */
const RUNS = 8,
  SHARDS = 4,
  SHARD_BYTES = 256 * 1024,
  LINE_BYTES = 1024,
  READ_BYTES = 16 * 1024 * 1024,
  SCAN_ENTRIES = 128;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[a-z]+(?:\.\d{1,8})?)?$/;
const CODES = new Set([
  "storageLocked",
  "storageMissing",
  "legacyPending",
  "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH",
  "WS_ERR_INVALID_UTF8",
  "WS_ERR_INVALID_CLOSE_CODE",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOENT",
  "EACCES",
  "EPERM",
  "ENOSPC",
  "EMFILE",
  "ENFILE",
  "CORE_STOPPED",
  "CORE_HIBERNATED",
  "CORE_BUSY",
  "CORE_INCOMPATIBLE",
  "CORE_OWNER_MISMATCH",
  "CORE_RECOVERY_EXHAUSTED",
  "CORE_UNAVAILABLE",
  "SUBMISSION_UNKNOWN",
  "STALE_CONNECTION",
  "TARGET_CHANGED",
  "COMMAND_CONFLICT",
  "CAPACITY_EXCEEDED",
  "LIMIT_EXCEEDED",
  "RESPONSE_TOO_LARGE",
  "RESPONSE_INVALID",
  "PRELOAD_ERROR",
  "DID_FAIL_LOAD",
  "STARTUP_PRESENT_TIMEOUT",
  "STARTUP_LOAD_FAILED",
  "RENDERER_CRASH_LOOP",
  "RENDERER_GONE_RELOAD_FAILED",
  "NATIVE_STATE_INVALID",
  "SNAPSHOT_DEGRADED",
  "UPDATER_ERROR",
  "LIFECYCLE_BLOCKED",
  "LIFECYCLE_INCOMPLETE",
  "CONFIRMATION_STALE",
  "CORE_RESOURCES",
  "ca_cert_invalid",
  "config_unreadable",
  "STORAGE_QUOTA_EXCEEDED",
  "STORAGE_UNAVAILABLE",
  "STORAGE_JSON_CORRUPT",
  "SUBMISSION_IDENTITY_INVALID",
  "SUBMISSION_IDENTITY_CORRUPT",
  "SESSION_OBSERVATION_INVALID",
  "CHUNK_LOAD_FAILED",
  "BOOTSTRAP_FAILED",
  "REMOTE_WORKBENCH_MOUNT_FAILED",
  "RESIZE_OBSERVER_LOOP",
  "BROWSER_OPEN_SLOW",
  "BROWSER_OPEN_FAILED",
]);
const RENDERER_SOURCES = new Set([
  "window-error",
  "unhandled-rejection",
  "error-boundary",
  "storage",
  "bootstrap",
  "session-observation",
]);
const BOUNDARY_LEVELS = new Set(["root", "panel", "item", "editor"]);
const PRODUCT_FRAME_PATH = /^(?:assets|src|packages|app)\/[A-Za-z0-9_./-]{1,140}$/;
const PRODUCT_FN_NAME = /^[A-Za-z0-9_$.<>-]{1,80}$/;
const RENDERER_SCOPE = /^[A-Za-z0-9_.:-]{1,64}$/;
const REASONS = new Set([
  "clean-exit",
  "abnormal-exit",
  "killed",
  "crashed",
  "oom",
  "launch-failed",
  "integrity-failure",
  "memory-eviction",
]);
const CONFIGURATION_REASONS = new Set([
  "MODEL_CONFIGURATION_GENERATION_MISMATCH",
  "MODEL_CONFIGURATION_CONFLICT",
  "MODEL_CONFIGURATION_INVALID_CREDENTIAL",
  "MODEL_CONFIGURATION_CREDENTIAL_CONFLICT",
  "MODEL_CONFIGURATION_INVALID",
  "MODEL_CONFIGURATION_FILE_CONFLICT",
  "DEPLOYMENT_CHANGE_REQUIRES_RESTART",
  "MODEL_CONFIGURATION_UNREFERENCED_CREDENTIAL",
  "MODEL_CONFIGURATION_MODEL_UNAVAILABLE",
  "MODEL_CONFIGURATION_ARCHIVE_FULL",
  "MODEL_CONFIGURATION_CAPACITY",
  "MODEL_CONFIGURATION_BUSY",
  "MODEL_CONFIGURATION_APPLY_FAILED",
  "MODEL_CONFIGURATION_REQUEST_CONFLICT",
  "MODEL_CONFIGURATION_UNKNOWN",
  "RESPONSE_TOO_LARGE",
  "RESPONSE_INVALID",
  "NOT_ADMITTED",
]);
const PROCESS_TYPES = new Set([
  "Utility",
  "Zygote",
  "Sandbox helper",
  "GPU",
  "Pepper Plugin",
  "Pepper Plugin Broker",
  "Browser",
  "Tab",
  "Network Service",
]);
const SIGNALS = new Set([
  "SIGTERM",
  "SIGINT",
  "SIGKILL",
  "SIGABRT",
  "SIGSEGV",
  "SIGBUS",
  "SIGILL",
  "SIGTRAP",
  "SIGHUP",
]);
const ERRORS = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "EvalError",
  "AggregateError",
]);
const OWN_FILES = new Set([
  "run.json",
  "exit.json",
  "health.json",
  ...Array.from({ length: SHARDS }, (_, i) => `events-${i}.ndjson`),
]);
const HEALTH_STATES = new Set(["recording", "write-failed", "initialization-failed", "exited"]);
const QUIT_STAGES = new Set([
  "checking",
  "readiness",
  "reconcile",
  "native-confirmation",
  "stop",
  "terminal",
  "finalizing",
  "disconnect",
  "exit-ready",
  "canceled",
  "failed",
  "incomplete",
]);
/** @typedef {{projects:Map<string,string>,generations:Map<string,string>}} AliasMaps */
/** @typedef {{health:{state:string,code?:string,suppressedEvents:number,invalidEvents:number,rotations:number,writeFailures:number},maps:AliasMaps,recent:Map<string,number>,seq:number,shard:number,bytes:number,root:string,path?:string,header?:NonNullable<ReturnType<typeof projectHeader>>,fd?:number}} Recorder */
/** @type {Recorder | undefined} */
let recorder;
let initialized = false;
/** @type {ReturnType<typeof monitorEventLoopDelay> | undefined} */
let eventLoop;
let workbenchVisible = false;
let collections = 0;

function updateLagSampling() {
  if (workbenchVisible || collections) {
    // 直方图保留停采前的时间戳。仅恢复时重置，避免把隐藏时长计入延迟。
    if (eventLoop?.enable()) eventLoop.reset();
  } else {
    eventLoop?.disable();
  }
}

/** @param {boolean} visible */
function setWorkbenchVisible(visible) {
  if (workbenchVisible === visible) return;
  workbenchVisible = visible;
  updateLagSampling();
}

/** @param {unknown} value @returns {value is Record<string,unknown>} */
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
/** @param {unknown} value */
const integer = (value, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : undefined;
/** @param {unknown} value */
const numeric = (value, max = Number.MAX_SAFE_INTEGER) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max
    ? value
    : undefined;
/** @param {Set<string>} set @param {unknown} value */
const choose = (set, value, fallback = "other") =>
  typeof value === "string" && set.has(value) ? value : fallback;
/** @param {unknown} value */
const timestamp = (value) =>
  typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    ? value
    : undefined;
/** @param {Map<string,string>} map @param {unknown} value @param {string} prefix */
function alias(map, value, prefix) {
  if (typeof value !== "string" || !value || value.length > 4096) return undefined;
  if (!map.has(value)) {
    if (map.size >= 256) return "other";
    map.set(value, `${prefix}${map.size + 1}`);
  }
  return map.get(value);
}
/** @param {unknown} blockers */
function packageBlockers(blockers) {
  if (!Array.isArray(blockers)) return;
  const names = new Set(["areal", "areal-runtime", "ShipIt", "AReaL Harness GUI"]);
  // 为操作和故障 ID 留出空间，避免十位数的进程信息使整条事件超过 LINE_BYTES。
  return blockers.slice(0, 6).flatMap((child) => {
    const pid = object(child) && integer(child.pid, 1, 0x7fffffff);
    if (!pid) return [];
    const parent = integer(child.parent, 0, 0x7fffffff);
    const uid = integer(child.uid, 0, 0xffffffff);
    return [
      {
        pid,
        name: choose(names, child.name, "other"),
        ...(parent !== undefined ? { parent } : {}),
        ...(uid !== undefined ? { uid } : {}),
      },
    ];
  });
}

/** @param {unknown} event @param {AliasMaps} [maps] */
function projectIncident(event, maps) {
  if (!object(event)) return null;
  /** @type {Record<string,unknown>} */
  const value = { type: event.type };
  value.operationId =
    typeof event.operationId === "string" && UUID.test(event.operationId)
      ? event.operationId
      : undefined;
  value.parentOperationId =
    typeof event.parentOperationId === "string" && UUID.test(event.parentOperationId)
      ? event.parentOperationId
      : undefined;
  value.incidentId =
    typeof event.incidentId === "string" && UUID.test(event.incidentId)
      ? event.incidentId
      : undefined;
  switch (event.type) {
    case "operation":
      if (typeof event.name !== "string" || !OPERATION_NAMES.has(event.name)) return null;
      value.name = event.name;
      value.outcome = choose(new Set(["started", "ok", "failed", "unknown"]), event.outcome);
      value.durationMs = integer(event.durationMs);
      value.requestId =
        typeof event.requestId === "string" && UUID.test(event.requestId)
          ? event.requestId
          : undefined;
      value.project = maps
        ? alias(maps.projects, event.projectId, "p")
        : /^(?:p\d{1,3}|other)$/.test(typeof event.project === "string" ? event.project : "")
          ? event.project
          : undefined;
      value.coreGeneration = maps
        ? alias(maps.generations, event.coreGeneration, "g")
        : /^(?:g\d{1,3}|other)$/.test(
              typeof event.coreGeneration === "string" ? event.coreGeneration : "",
            )
          ? event.coreGeneration
          : undefined;
      if (event.outcome === "failed") {
        value.code = choose(CODES, event.code, "OTHER");
        value.reason = choose(CONFIGURATION_REASONS, event.reason, "OTHER");
        if (event.name === "updater" && event.code === "LIFECYCLE_BLOCKED")
          value.blockers = packageBlockers(event.blockers);
      }
      break;
    case "model-configuration":
      value.phase = choose(new Set(["read-proof", "apply", "refresh-catalog"]), event.phase);
      value.outcome = choose(new Set(["started", "ok", "failed"]), event.outcome);
      value.durationMs = integer(event.durationMs);
      value.requestId =
        typeof event.requestId === "string" && UUID.test(event.requestId)
          ? event.requestId
          : undefined;
      value.project = maps
        ? alias(maps.projects, event.projectId, "p")
        : /^(?:p\d{1,3}|other)$/.test(typeof event.project === "string" ? event.project : "")
          ? event.project
          : undefined;
      value.coreGeneration = maps
        ? alias(maps.generations, event.coreGeneration, "g")
        : /^(?:g\d{1,3}|other)$/.test(
              typeof event.coreGeneration === "string" ? event.coreGeneration : "",
            )
          ? event.coreGeneration
          : undefined;
      if (event.outcome === "failed") {
        value.reason = choose(CONFIGURATION_REASONS, event.reason, "OTHER");
        value.code =
          typeof event.code === "number"
            ? [-32602, -32601, -32603, -32000, -32003, -32010].includes(event.code)
              ? event.code
              : "OTHER"
            : choose(CODES, event.code, "OTHER");
      }
      break;
    case "service-topology":
      value.state = choose(new Set(["connecting", "ready", "unavailable"]), event.state);
      if (event.projects !== undefined) value.projects = integer(event.projects, 0, 1000000);
      if (event.connectedProjects !== undefined)
        value.connectedProjects = integer(event.connectedProjects, 0, 1000000);
      break;
    case "window-ready":
      value.windows = integer(event.windows, 0, 1000);
      break;
    case "command-complete":
      value.command = choose(
        new Set([
          "send",
          "stop",
          "respond",
          "reconcile",
          "configure",
          "queue",
          "open",
          "create",
          "providers",
          "chatgpt",
          "serviceStatus",
          "serviceLifecycle",
          "hostUpdate",
          "browserData",
          "pluginArchive",
          "revealProviderKey",
          "bugReport",
          "exportDiagnostics",
          "remoteControl",
          "resources",
        ]),
        event.command,
      );
      value.outcome = choose(new Set(["ok", "failed"]), event.outcome);
      value.durationMs = integer(event.durationMs);
      break;
    case "socket-open":
    case "socket-close":
    case "socket-error":
      if (
        typeof event.boundary !== "string" ||
        !["main-desktop", "desktop-core"].includes(event.boundary)
      )
        return null;
      value.boundary = event.boundary;
      value.project = maps
        ? alias(maps.projects, event.projectId, "p")
        : /^(?:p\d{1,3}|other)$/.test(typeof event.project === "string" ? event.project : "")
          ? event.project
          : undefined;
      value.coreGeneration = maps
        ? alias(maps.generations, event.coreGeneration, "g")
        : /^(?:g\d{1,3}|other)$/.test(
              typeof event.coreGeneration === "string" ? event.coreGeneration : "",
            )
          ? event.coreGeneration
          : undefined;
      value.connectionGeneration = integer(event.connectionGeneration);
      value.hostPid = integer(event.hostPid, 2, 0x7fffffff);
      value.corePid = integer(event.corePid, 2, 0x7fffffff);
      value.serviceId =
        typeof event.serviceId === "string" && /^[a-f0-9]{24}$/.test(event.serviceId)
          ? event.serviceId
          : undefined;
      if (event.type === "socket-error") value.code = choose(CODES, event.code, "OTHER");
      if (event.type === "socket-close") value.closeCode = integer(event.closeCode, 0, 65535);
      break;
    case "desktop-spawn":
    case "desktop-exit":
      value.pid = integer(event.pid, 2, 0x7fffffff);
      if (event.type === "desktop-exit") {
        value.exitCode =
          event.exitCode === null ? null : integer(event.exitCode, -0x80000000, 0x7fffffff);
        value.signal = event.signal === null ? null : choose(SIGNALS, event.signal);
      }
      break;
    case "desktop-spawn-error":
      value.code = choose(CODES, event.code, "OTHER");
      break;
    case "renderer-gone":
    case "child-process-gone":
      value.reason = choose(REASONS, event.reason);
      value.exitCode = integer(event.exitCode, -0x80000000, 0x7fffffff);
      if (event.type === "child-process-gone")
        value.processType = choose(PROCESS_TYPES, event.processType);
      break;
    case "resource-sample":
      for (const key of ["rssBytes", "heapUsedBytes"]) value[key] = integer(event[key], 0, 2 ** 50);
      value.uptimeSeconds = numeric(event.uptimeSeconds);
      value.eventLoopDelayMs = numeric(event.eventLoopDelayMs);
      for (const key of ["eventLoopP50Ms", "eventLoopP99Ms", "eventLoopMaxMs"])
        value[key] = numeric(event[key]);
      value.eventLoopSamples = integer(event.eventLoopSamples);
      break;
    case "uncaught-exception":
    case "unhandled-rejection":
      value.errorName = choose(ERRORS, event.errorName);
      value.code = choose(CODES, event.code, "OTHER");
      break;
    case "renderer-error":
      value.source = choose(RENDERER_SOURCES, event.source);
      if (typeof event.level === "string" && BOUNDARY_LEVELS.has(event.level))
        value.level = event.level;
      if (typeof event.scope === "string" && RENDERER_SCOPE.test(event.scope))
        value.scope = event.scope;
      value.errorName = choose(ERRORS, event.errorName);
      if (event.code !== undefined) value.code = choose(CODES, event.code, "OTHER");
      if (Array.isArray(event.frames)) {
        // 仅允许通过仓库相对路径白名单的产品源码栈帧进入诊断环，绝不放行任意错误消息或绝对路径。
        value.frames = event.frames
          .slice(0, 8)
          .filter(
            (frame) =>
              object(frame) &&
              typeof frame.file === "string" &&
              !frame.file.includes("..") &&
              PRODUCT_FRAME_PATH.test(frame.file),
          )
          .map((frame) => ({
            file: frame.file,
            ...(integer(frame.line, 1, 1000000) !== undefined ? { line: frame.line } : {}),
            ...(integer(frame.column, 1, 1000000) !== undefined ? { column: frame.column } : {}),
            ...(typeof frame.fn === "string" && PRODUCT_FN_NAME.test(frame.fn)
              ? { fn: frame.fn }
              : {}),
          }));
      }
      break;
    case "process-exit":
    case "exit-requested":
      value.exitCode = integer(event.exitCode, -0x80000000, 0x7fffffff);
      break;
    case "desktop-exit-timeout":
      value.cause = choose(
        new Set(["completed-lifecycle", "external-quit", "signal"]),
        event.cause,
      );
      value.stage = choose(new Set(["disconnect", "metadata"]), event.stage);
      break;
    case "quit-stage":
      if (
        !(typeof event.stage === "string" && QUIT_STAGES.has(event.stage)) ||
        integer(event.attempt, 1) === undefined ||
        integer(event.elapsedMs) === undefined
      )
        return null;
      value.attempt = event.attempt;
      value.elapsedMs = event.elapsedMs;
      value.stage = event.stage;
      if (event.stage === "failed") {
        value.code = choose(CODES, event.code, "OTHER");
        value.blockers = packageBlockers(event.blockers);
      }
      break;
    case "crash-reporter":
      value.state = event.state === "ready" ? "ready" : "unavailable";
      break;
    case "application-owner-lost":
    case "renderer-unresponsive":
    case "renderer-responsive":
      break;
    default:
      return null;
  }
  value.level = ["command-complete", "model-configuration", "operation"].includes(
    String(event.type),
  )
    ? event.outcome === "failed"
      ? "error"
      : "info"
    : [
          "socket-error",
          "uncaught-exception",
          "unhandled-rejection",
          "renderer-error",
          "renderer-gone",
          "child-process-gone",
          "desktop-spawn-error",
        ].includes(String(event.type))
      ? "error"
      : ["renderer-unresponsive", "desktop-exit-timeout", "application-owner-lost"].includes(
            String(event.type),
          )
        ? "warn"
        : "info";
  if (event.type === "quit-stage" && event.stage === "failed") value.level = "error";
  value.component =
    event.type === "operation"
      ? "operation"
      : event.type === "model-configuration"
        ? "model-configuration"
        : String(event.type).startsWith("socket-")
          ? "transport"
          : event.type === "command-complete"
            ? "desktop-ipc"
            : event.type === "resource-sample"
              ? "process"
              : "lifecycle";
  return value;
}
/** @param {unknown} value @param {string} runId @param {string} role */
function projectHeader(value, runId, role) {
  if (
    !object(value) ||
    value.schemaVersion !== 1 ||
    value.runId !== runId ||
    value.role !== role ||
    !integer(value.pid, 2, 0x7fffffff) ||
    !timestamp(value.startedAt)
  )
    return null;
  return {
    schemaVersion: 1,
    runId,
    role,
    pid: value.pid,
    startedAt: value.startedAt,
    appRunId:
      typeof value.appRunId === "string" && UUID.test(value.appRunId) ? value.appRunId : undefined,
    appVersion:
      typeof value.appVersion === "string" && VERSION.test(value.appVersion)
        ? value.appVersion
        : "unknown",
    platform: choose(new Set(["darwin", "win32", "linux"]), value.platform),
    arch: choose(new Set(["arm64", "x64", "ia32"]), value.arch),
    electron:
      typeof value.electron === "string" && VERSION.test(value.electron)
        ? value.electron
        : undefined,
    node: typeof value.node === "string" && VERSION.test(value.node) ? value.node : undefined,
    osRelease:
      typeof value.osRelease === "string" && /^\d{1,4}(?:\.\d{1,4}){1,3}$/.test(value.osRelease)
        ? value.osRelease
        : undefined,
    locale:
      typeof value.locale === "string" &&
      /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-[A-Z]{2}|-\d{3})?$/.test(value.locale)
        ? value.locale
        : undefined,
    packaged: typeof value.packaged === "boolean" ? value.packaged : undefined,
    cpuCount: integer(value.cpuCount, 1, 65536),
    totalMemoryBytes: integer(value.totalMemoryBytes, 0, 2 ** 50),
    freeMemoryBytes: integer(value.freeMemoryBytes, 0, 2 ** 50),
  };
}
/** @param {unknown} value */
function projectHealth(value) {
  if (!object(value) || !(typeof value.state === "string" && HEALTH_STATES.has(value.state)))
    return { state: "unavailable" };
  return {
    state: value.state,
    code: value.code === undefined ? undefined : choose(CODES, value.code, "OTHER"),
    suppressedEvents: integer(value.suppressedEvents),
    invalidEvents: integer(value.invalidEvents),
    rotations: integer(value.rotations),
    writeFailures: integer(value.writeFailures),
  };
}
/** @param {string} path */
function directory(path, create = false) {
  if (create) {
    for (const candidate of [dirname(path), path]) {
      try {
        if (fs.lstatSync(candidate).isSymbolicLink())
          throw Object.assign(new Error("Unsafe diagnostics directory"), { code: "EACCES" });
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
    }
    fs.mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  for (const candidate of [dirname(path), path]) {
    const status = fs.lstatSync(candidate);
    if (status.isSymbolicLink() || !status.isDirectory())
      throw Object.assign(new Error("Unsafe diagnostics directory"), { code: "EACCES" });
  }
}
/** @param {string} path @param {number} [limit] */
function entries(path, limit = SCAN_ENTRIES) {
  directory(path);
  const handle = fs.opendirSync(path),
    result = [];
  try {
    for (let i = 0; ; i++) {
      const entry = handle.readSync();
      if (!entry) return result;
      if (i === limit)
        throw Object.assign(new Error("Diagnostics scan limit"), { code: "SCAN_LIMIT" });
      result.push(entry);
    }
  } finally {
    handle.closeSync();
  }
}
/** @param {string} path @param {unknown} value */
function writeSmall(path, value) {
  const fd = fs.openSync(
    path,
    fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_TRUNC |
      fs.constants.O_NOFOLLOW |
      fs.constants.O_NONBLOCK,
    0o600,
  );
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("Not a file");
    fs.writeFileSync(fd, JSON.stringify(value));
  } finally {
    fs.closeSync(fd);
  }
}
function saveHealth() {
  if (!recorder?.path) return;
  try {
    writeSmall(join(recorder.path, "health.json"), projectHealth(recorder.health));
  } catch (error) {
    recorder.health.state = "write-failed";
    recorder.health.code = choose(CODES, errorCode(error), "OTHER");
    recorder.health.writeFailures++;
    if (recorder.fd !== undefined) {
      try {
        fs.closeSync(recorder.fd);
      } catch {}
      recorder.fd = undefined;
    }
  }
}
/** @param {unknown} error @param {Recorder} recorder */
function failed(error, recorder) {
  recorder.health.state = "write-failed";
  recorder.health.code = choose(CODES, errorCode(error), "OTHER");
  recorder.health.writeFailures++;
  if (recorder.fd !== undefined) {
    try {
      fs.closeSync(recorder.fd);
    } catch {}
    recorder.fd = undefined;
  }
  saveHealth();
}
/** @param {Incident} event */
function record(event) {
  const current = recorder;
  if (
    !current ||
    current.health.state !== "recording" ||
    !current.path ||
    !current.header ||
    current.fd === undefined
  )
    return;
  try {
    const operation = operations.getStore();
    const value = projectIncident(
      { ...event, operationId: operation?.active ? operation.operationId : undefined },
      current.maps,
    );
    if (!value) {
      current.health.invalidEvents++;
      return;
    }
    const now = Date.now(),
      key = JSON.stringify(value);
    const previous = current.recent.get(key);
    if (previous !== undefined && now - previous < 1000) {
      current.health.suppressedEvents++;
      return;
    }
    if (current.recent.size >= 128) current.recent.clear();
    current.recent.set(key, now);
    if (value.level === "error") {
      recordFailureResources();
      value.incidentId = randomUUID();
    }
    const line =
      JSON.stringify({
        schemaVersion: 1,
        runId: current.header.runId,
        seq: ++current.seq,
        at: new Date(now).toISOString(),
        uptimeMilliseconds: Math.floor(process.uptime() * 1000),
        ...value,
      }) + "\n";
    const length = Buffer.byteLength(line);
    if (length > LINE_BYTES) {
      current.health.invalidEvents++;
      return;
    }
    if (current.bytes + length > SHARD_BYTES) {
      fs.closeSync(current.fd);
      current.fd = undefined;
      current.shard = (current.shard + 1) % SHARDS;
      current.fd = fs.openSync(
        join(current.path, `events-${current.shard}.ndjson`),
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_TRUNC |
          fs.constants.O_NOFOLLOW |
          fs.constants.O_NONBLOCK,
        0o600,
      );
      if (!fs.fstatSync(current.fd).isFile()) throw new Error("Not a file");
      current.bytes = 0;
      current.health.rotations++;
      saveHealth();
      if (
        current.health.state !== "recording" ||
        !current.path ||
        !current.header ||
        current.fd === undefined
      )
        return;
    }
    const buffer = Buffer.from(line);
    let offset = 0;
    while (offset < buffer.length) {
      const written = fs.writeSync(current.fd, buffer, offset, buffer.length - offset);
      if (!written) throw new Error("Short write");
      offset += written;
    }
    current.bytes += length;
  } catch (error) {
    failed(error, current);
  }
}
/** @param {{projectId?:string,coreGeneration?:string,requestId?:string}} context */
function safeContext(context) {
  try {
    return {
      projectId: context?.projectId,
      coreGeneration: context?.coreGeneration,
      requestId: context?.requestId,
    };
  } catch {
    return {};
  }
}
function recordFailureResources() {
  const memory = process.memoryUsage();
  record({
    type: "resource-sample",
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    uptimeSeconds: process.uptime(),
  });
}
/** @template T @param {string} name @param {{projectId?:string,coreGeneration?:string,requestId?:string}} context @param {() => Promise<T>} action @param {(result:T) => 'ok'|'unknown'|'failed'} [classify] @returns {Promise<T>} */
async function withOperation(name, context, action, classify) {
  if (!OPERATION_NAMES.has(name)) return action();
  const parent = operations.getStore();
  const parentOperationId = parent?.active ? parent.operationId : undefined;
  const operationId = randomUUID(),
    started = performance.now();
  const scope = { operationId, active: true };
  return operations.run(scope, async () => {
    const fields = {
      type: /** @type {const} */ ("operation"),
      name,
      parentOperationId,
      ...safeContext(context),
    };
    record({ ...fields, outcome: "started" });
    try {
      const result = await action();
      let outcome = /** @type {"ok"|"unknown"|"failed"} */ ("ok");
      try {
        if (classify) outcome = classify(result);
      } catch {
        outcome = "unknown";
      }
      record({
        ...fields,
        outcome,
        durationMs: Math.floor(performance.now() - started),
      });
      return result;
    } catch (error) {
      try {
        record({
          ...fields,
          outcome: "failed",
          durationMs: Math.floor(performance.now() - started),
          code: object(error) ? error.code : undefined,
          reason: object(error)
            ? (error.reason ?? (object(error.data) ? error.data.reason : undefined))
            : undefined,
        });
      } catch {}
      throw error;
    } finally {
      scope.active = false;
    }
  });
}
/** @param {{role:'main'|'desktop',root:string,appRunId?:string,version?:string,packaged?:boolean}} options */
function start({ role, root, appRunId, version, packaged }) {
  if (initialized) return;
  initialized = true;
  recorder = {
    health: {
      state: "recording",
      suppressedEvents: 0,
      invalidEvents: 0,
      rotations: 0,
      writeFailures: 0,
    },
    maps: { projects: new Map(), generations: new Map() },
    recent: new Map(),
    seq: 0,
    shard: 0,
    bytes: 0,
    root: resolve(root),
  };
  try {
    if (!["main", "desktop"].includes(role)) throw new Error("Invalid role");
    directory(root, true);
    const runs = entries(root).filter((entry) => UUID.test(entry.name));
    const owned = runs
      .map((entry) => {
        if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("Unsafe run");
        const path = join(root, entry.name);
        return { path, modified: fs.lstatSync(path).mtimeMs };
      })
      .sort((a, b) => a.modified - b.modified);
    for (const run of owned.slice(0, Math.max(0, owned.length - RUNS + 1))) {
      const files = entries(run.path);
      if (
        files.some((file) => !OWN_FILES.has(file.name) || !file.isFile() || file.isSymbolicLink())
      )
        throw new Error("Unsafe run contents");
      for (const file of files) fs.unlinkSync(join(run.path, file.name));
      fs.rmdirSync(run.path);
    }
    const runId = randomUUID();
    recorder.path = join(root, runId);
    fs.mkdirSync(recorder.path, { mode: 0o700 });
    const header = projectHeader(
      {
        schemaVersion: 1,
        runId,
        role,
        pid: process.pid,
        appRunId,
        appVersion: version,
        platform: process.platform,
        arch: process.arch,
        electron: process.versions.electron,
        node: process.versions.node,
        // Linux 内核版本带发行后缀，只留数字前缀，否则会被校验丢弃。
        osRelease: os.release().match(/^\d{1,4}(?:\.\d{1,4}){1,3}/)?.[0],
        locale: Intl.DateTimeFormat().resolvedOptions().locale,
        packaged,
        cpuCount: os.availableParallelism(),
        totalMemoryBytes: os.totalmem(),
        freeMemoryBytes: os.freemem(),
        startedAt: new Date().toISOString(),
      },
      runId,
      role,
    );
    if (!header) throw new Error("Invalid diagnostics header");
    recorder.header = header;
    writeSmall(join(recorder.path, "run.json"), recorder.header);
    recorder.fd = fs.openSync(
      join(recorder.path, "events-0.ndjson"),
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600,
    );
    saveHealth();
  } catch (error) {
    failed(error, recorder);
    recorder.health.state = "initialization-failed";
    saveHealth();
  }
  const current = recorder;
  process.on("uncaughtExceptionMonitor", (error) =>
    record({ type: "uncaught-exception", errorName: error?.name, code: errorCode(error) }),
  );
  process.on("unhandledRejection", (reason) =>
    record({
      type: "unhandled-rejection",
      errorName: object(reason) && typeof reason.name === "string" ? reason.name : "Error",
      code: errorCode(reason),
    }),
  );
  if (role === "main") {
    eventLoop = monitorEventLoopDelay({ resolution: 10 });
    updateLagSampling();
  }
  process.once("exit", (exitCode) => {
    eventLoop?.disable();
    record({ type: "process-exit", exitCode });
    if (current.health.state !== "recording" || !current.path || current.fd === undefined) return;
    try {
      writeSmall(join(current.path, "exit.json"), { exitCode, at: new Date().toISOString() });
      current.health.state = "exited";
      saveHealth();
      fs.closeSync(current.fd);
      current.fd = undefined;
    } catch (error) {
      failed(error, current);
    }
  });
  let previous = performance.now();
  const sample = () => {
    const now = performance.now(),
      memory = process.memoryUsage();
    record({
      type: "resource-sample",
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      uptimeSeconds: process.uptime(),
      eventLoopDelayMs: Math.max(0, now - previous - 60000),
      ...(eventLoop?.count
        ? {
            eventLoopP50Ms: eventLoop.percentile(50) / 1e6,
            eventLoopP99Ms: eventLoop.percentile(99) / 1e6,
            eventLoopMaxMs: eventLoop.max / 1e6,
            eventLoopSamples: eventLoop.count,
          }
        : {}),
    });
    eventLoop?.reset();
    previous = now;
    saveHealth();
  };
  sample();
  const timer = setInterval(sample, 60000);
  timer.unref();
}
/** @param {{app:Pick<import('electron').App,'setPath'>,crashReporter:Pick<import('electron').CrashReporter,'start'>}} options */
function startCrashReporter({ app, crashReporter }) {
  try {
    if (!recorder) return;
    const path = `${recorder.root}-crashes`;
    directory(path, true);
    app.setPath("crashDumps", path);
    crashReporter.start({ uploadToServer: false, compress: true });
    record({ type: "crash-reporter", state: "ready" });
  } catch {
    record({ type: "crash-reporter", state: "unavailable" });
  }
}
const PANIC_RECORD_FILENAME =
  /^\d{16}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
const ALLOWED_PRODUCT_SOURCE_PATH =
  /^(?:core|clients|runtime)\/[A-Za-z0-9_./-]{1,200}\.(?:rs|ts|tsx|js|jsx|cjs|mjs|py)$/;
/** @param {string} raw */
function isSafeProductSourcePath(raw) {
  return (
    raw.length <= 200 &&
    !raw.includes("..") &&
    !raw.includes("//") &&
    ALLOWED_PRODUCT_SOURCE_PATH.test(raw)
  );
}
/** @param {unknown} value */
function projectHostPanic(value) {
  if (!object(value) || typeof value.id !== "string" || !UUID.test(value.id)) return null;
  const role = choose(new Set(["host", "cli", "service-host"]), value.role, "");
  if (!role) return null;
  const timestampMs = integer(value.timestampMs);
  if (timestampMs === undefined) return null;
  let loc;
  if (typeof value.location === "string") {
    const match = /^(.+):(\d{1,7}):(\d{1,7})$/.exec(value.location);
    if (match && isSafeProductSourcePath(match[1])) {
      loc = `${match[1]}:${match[2]}:${match[3]}`;
    }
  }
  const frames = Array.isArray(value.frames)
    ? value.frames
        .slice(0, 16)
        .filter(
          (frame) =>
            object(frame) && typeof frame.file === "string" && isSafeProductSourcePath(frame.file),
        )
        .map((frame) => ({
          file: frame.file,
          ...(integer(frame.line, 1, 10000000) !== undefined ? { line: frame.line } : {}),
          ...(integer(frame.column, 1, 10000000) !== undefined ? { column: frame.column } : {}),
          ...(typeof frame.fn === "string" && /^[A-Za-z0-9_:<>.$-]{1,128}$/.test(frame.fn)
            ? { fn: frame.fn }
            : {}),
        }))
    : [];
  return { id: value.id, timestampMs, role, ...(loc ? { location: loc } : {}), frames };
}
/** @param {unknown} value */
function projectHostBundle(value) {
  if (!object(value) || value.schemaVersion !== 1) return undefined;
  const mode = value.mode === "online" || value.mode === "offline" ? value.mode : "offline";
  const hostVersion =
    typeof value.hostVersion === "string" && VERSION.test(value.hostVersion)
      ? value.hostVersion
      : "unknown";
  const osName = choose(new Set(["macos", "linux", "windows"]), value.os);
  const arch = choose(new Set(["aarch64", "x86_64", "arm64", "x64"]), value.arch);
  const run = object(value.serviceRun)
    ? {
        active: value.serviceRun.active === true,
        managed: value.serviceRun.managed === true,
        crashCount: integer(value.serviceRun.crashCount, 0, 1000000) ?? 0,
        crashLoopStopped: value.serviceRun.crashLoopStopped === true,
        ...(typeof value.serviceRun.lastExitKind === "string" &&
        ["clean", "unmanagedReset", "crashLoopStopped", "unexpectedRestart"].includes(
          value.serviceRun.lastExitKind,
        )
          ? { lastExitKind: value.serviceRun.lastExitKind }
          : {}),
      }
    : undefined;
  const quarantines = object(value.quarantines)
    ? {
        total: integer(value.quarantines.total, 0, 1000000) ?? 0,
        projectRegistrations: integer(value.quarantines.projectRegistrations, 0, 1000000) ?? 0,
        journals: integer(value.quarantines.journals, 0, 1000000) ?? 0,
        operations: integer(value.quarantines.operations, 0, 1000000) ?? 0,
        vaultOperations: integer(value.quarantines.vaultOperations, 0, 1000000) ?? 0,
        subscriptionOperations: integer(value.quarantines.subscriptionOperations, 0, 1000000) ?? 0,
        other: integer(value.quarantines.other, 0, 1000000) ?? 0,
      }
    : undefined;
  const panics = Array.isArray(value.panics)
    ? value.panics.slice(0, 20).map(projectHostPanic).filter(Boolean)
    : [];
  const faultEvents = Array.isArray(value.faultEvents)
    ? value.faultEvents
        .slice(0, 256)
        .filter(
          (ev) =>
            object(ev) &&
            typeof ev.diagnosticId === "string" &&
            UUID.test(ev.diagnosticId) &&
            typeof ev.code === "string" &&
            /^[A-Za-z0-9_.-]{1,128}$/.test(ev.code) &&
            typeof ev.scope === "string" &&
            /^[A-Za-z0-9_.-]{1,64}$/.test(ev.scope) &&
            typeof ev.resourceKind === "string" &&
            /^[A-Za-z0-9_.-]{1,64}$/.test(ev.resourceKind) &&
            typeof ev.resourceId === "string" &&
            /^(?:id:[a-f0-9]{16}|[a-f0-9-]{36}|[a-f0-9]{64}|[a-z0-9._-]{1,40})$/i.test(
              ev.resourceId,
            ),
        )
        .map((ev) => ({
          diagnosticId: ev.diagnosticId,
          timestampMs: integer(ev.timestampMs) ?? 0,
          code: ev.code,
          scope: ev.scope,
          resourceKind: ev.resourceKind,
          resourceId: ev.resourceId,
          quarantined: ev.quarantined === true,
        }))
    : [];
  const checks = Array.isArray(value.checks)
    ? value.checks
        .slice(0, 64)
        .filter(
          (item) =>
            object(item) &&
            typeof item.id === "string" &&
            /^[A-Za-z0-9_.-]{1,64}$/.test(item.id) &&
            typeof item.status === "string" &&
            ["ok", "warn", "error", "notConfigured"].includes(item.status),
        )
        .map((item) => ({
          id: item.id,
          status: item.status,
          ...(typeof item.code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(item.code)
            ? { code: item.code }
            : {}),
        }))
    : [];
  return {
    schemaVersion: 1,
    mode,
    hostVersion,
    os: osName,
    arch,
    ...(run ? { serviceRun: run } : {}),
    updateState: choose(new Set(["none", "prepared", "pending", "unknown"]), value.updateState),
    stopState: choose(new Set(["none", "completed", "pending", "unknown"]), value.stopState),
    ...(quarantines ? { quarantines } : {}),
    faultEvents,
    panics,
    checks,
  };
}
/** @param {{mainRoot:string,desktopRoot?:string,hostRoot?:string,hostDiagnostics?:unknown,coreRoot?:string,instance?:Parameters<typeof instanceSelection>[0]}} roots */
async function collect(roots) {
  collections++;
  updateLagSampling();
  try {
    return await collectReport(roots);
  } finally {
    collections--;
    updateLagSampling();
  }
}
/** @param {Parameters<typeof collect>[0]} roots */
async function collectReport({
  mainRoot,
  desktopRoot,
  hostRoot,
  hostDiagnostics,
  coreRoot,
  instance,
}) {
  const omissions = {
    rejectedEntries: 0,
    invalidLines: 0,
    missingFiles: 0,
    truncatedFiles: 0,
    scanLimit: 0,
    readFailures: 0,
  };
  let remaining = READ_BYTES;
  /** @param {string} path @param {number} limit */
  async function read(path, limit, optional = false) {
    let file;
    try {
      directory(dirname(path));
      file = await fs.promises.open(
        path,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
      const status = await file.stat();
      if (!status.isFile()) {
        omissions.rejectedEntries++;
        return null;
      }
      const size = Math.min(status.size, limit, remaining);
      if (size < status.size) omissions.truncatedFiles++;
      const buffer = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const result = await file.read(buffer, offset, size - offset, offset);
        if (!result.bytesRead) break;
        offset += result.bytesRead;
        remaining -= result.bytesRead;
      }
      return buffer.subarray(0, offset).toString("utf8");
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        if (!optional) omissions.missingFiles++;
      } else if (["ELOOP", "EACCES"].includes(errorCode(error) ?? "")) omissions.rejectedEntries++;
      else omissions.readFailures++;
      return null;
    } finally {
      await file?.close().catch(() => {});
    }
  }
  /** @param {string} path @param {boolean} [optional] @param {number} [limit] @returns {Promise<unknown>} */
  async function json(path, optional, limit = 2048) {
    const raw = await read(path, limit, optional);
    if (raw === null) return null;
    try {
      return JSON.parse(raw);
    } catch {
      omissions.invalidLines++;
      return null;
    }
  }
  /** @param {string} root @param {number} [limit] */
  function list(root, limit = SCAN_ENTRIES) {
    try {
      return entries(root, limit);
    } catch (error) {
      if (errorCode(error) === "SCAN_LIMIT") omissions.scanLimit++;
      else if (errorCode(error) !== "ENOENT") omissions.readFailures++;
      else omissions.missingFiles++;
      return [];
    }
  }
  const runs = [],
    crashDumps = [];
  /** @type {Array<[string, string]>} */
  const roleRoots = [["main", mainRoot]];
  if (typeof desktopRoot === "string" && desktopRoot) roleRoots.push(["desktop", desktopRoot]);
  for (const [role, root] of roleRoots) {
    crashDumps.push({ role, ...dumps(root, directory, omissions) });
    const candidates = list(root).filter((entry) => {
      if (!UUID.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) {
        omissions.rejectedEntries++;
        return false;
      }
      return true;
    });
    if (candidates.length > RUNS) omissions.truncatedFiles++;
    for (const entry of candidates.slice(0, RUNS)) {
      const path = join(root, entry.name),
        header = projectHeader(await json(join(path, "run.json")), entry.name, role);
      if (!header) {
        omissions.rejectedEntries++;
        continue;
      }
      /** @type {Array<Record<string, unknown> & {seq:number}>} */
      const events = [];
      for (let shard = 0; shard < SHARDS; shard++) {
        const raw = await read(join(path, `events-${shard}.ndjson`), SHARD_BYTES, true);
        if (raw === null) continue;
        const lines = raw.split("\n");
        const partial = lines.pop();
        if (partial) omissions.invalidLines++;
        for (const line of lines) {
          if (!line || Buffer.byteLength(line) > LINE_BYTES) {
            omissions.invalidLines++;
            continue;
          }
          try {
            /** @type {unknown} */
            const source = JSON.parse(line);
            const value = projectIncident(source);
            if (!value || !object(source)) {
              omissions.invalidLines++;
              continue;
            }
            const seq = integer(source.seq, 1);
            if (
              source.schemaVersion !== 1 ||
              source.runId !== header.runId ||
              seq === undefined ||
              !timestamp(source.at) ||
              numeric(source.uptimeMilliseconds) === undefined
            ) {
              omissions.invalidLines++;
              continue;
            }
            events.push({
              schemaVersion: 1,
              runId: header.runId,
              seq,
              at: source.at,
              uptimeMilliseconds: source.uptimeMilliseconds,
              ...value,
            });
          } catch {
            omissions.invalidLines++;
          }
        }
      }
      events.sort((a, b) => a.seq - b.seq);
      const exit = await json(join(path, "exit.json"), true);
      const observedExit =
        object(exit) &&
        integer(exit.exitCode, -0x80000000, 0x7fffffff) !== undefined &&
        timestamp(exit.at)
          ? { exitCode: exit.exitCode, at: exit.at }
          : null;
      const current = recorder?.header?.runId === header.runId;
      const health = current
        ? projectHealth(recorder?.health)
        : projectHealth(await json(join(path, "health.json")));
      const failure = [...events].reverse().find((event) => event.level === "error");
      const failureIndex = failure ? events.indexOf(failure) : -1;
      const windowStart = Math.max(0, failureIndex - 24);
      const windowEnd = Math.min(events.length, failureIndex + 8);
      const incident = failure
        ? {
            failureSeq: failure.seq,
            incidentId: failure.incidentId,
            operationId: failure.operationId,
            events: events.slice(windowStart, windowEnd),
            windowTruncated: windowStart > 0 || windowEnd < events.length,
            rotationGap: (health.rotations ?? 0) > 0,
          }
        : null;
      runs.push({
        header,
        incident,
        status: current
          ? "current-run"
          : observedExit
            ? "exit-observed"
            : "termination-unconfirmed",
        exit: observedExit,
        health,
        events,
      });
    }
  }
  const modelRequests = await readModelRequests(coreRoot, {
    list,
    json,
    omissions,
    available: () => remaining > 0,
  });
  let host = projectHostBundle(hostDiagnostics);
  if (!host && typeof hostRoot === "string" && hostRoot) {
    // Host 不可达时离线检查 <hostRoot>/diagnostics/panics、host/service-run.json、host/update.json 与 host/stop.json，
    // 严格复用 Rust 端文件名白名单与 SHA-256 回执命名，且区分 ENOENT 与权限/符号链接错误，绝不误报为 "none"。
    /** @param {string} dirPath */
    const isSafeRealDir = (dirPath) => {
      try {
        const st = fs.lstatSync(dirPath);
        return st.isDirectory() && !st.isSymbolicLink();
      } catch {
        return false;
      }
    };
    const diagDir = join(hostRoot, "diagnostics");
    const panicRoot = join(diagDir, "panics");
    const panicEntries =
      isSafeRealDir(diagDir) && isSafeRealDir(panicRoot)
        ? list(panicRoot, 64).filter(
            (entry) =>
              entry.isFile() && !entry.isSymbolicLink() && PANIC_RECORD_FILENAME.test(entry.name),
          )
        : [];
    const panics = [];
    for (const entry of panicEntries.slice(-20)) {
      const parsed = await json(join(panicRoot, entry.name), true, 64 * 1024);
      const projected = projectHostPanic(parsed);
      if (projected) panics.push(projected);
    }
    const serviceRunRaw = await json(join(hostRoot, "host", "service-run.json"), true, 8192);
    const serviceRun = object(serviceRunRaw)
      ? {
          active: serviceRunRaw.active === true,
          managed: serviceRunRaw.managed === true,
          crashCount: Array.isArray(serviceRunRaw.crashes) ? serviceRunRaw.crashes.length : 0,
          crashLoopStopped: serviceRunRaw.crashLoopStopped === true,
          ...(typeof serviceRunRaw.lastExitKind === "string" &&
          ["clean", "unmanagedReset", "crashLoopStopped", "unexpectedRestart"].includes(
            serviceRunRaw.lastExitKind,
          )
            ? { lastExitKind: serviceRunRaw.lastExitKind }
            : {}),
        }
      : undefined;
    /**
     * 区分缺失（ENOENT）与不可访问/符号链接/非普通文件，防止父目录 EACCES 被误报为 "none"。
     * @param {string} filePath
     * @returns {"missing" | "regular" | "unreadable"}
     */
    const probeRegularFileNoFollow = (filePath) => {
      try {
        const st = fs.lstatSync(filePath);
        return st.isFile() && !st.isSymbolicLink() ? "regular" : "unreadable";
      } catch (err) {
        return errorCode(err) === "ENOENT" ? "missing" : "unreadable";
      }
    };
    /**
     * 与 `core/host/src/updates.rs::is_valid_update_receipt_value` 对齐的权威更新回执校验，
     * 防止缺失 requestId/method/action 或动作-状态不匹配的损坏记录被误判为正常。
     * @param {unknown} opRaw
     * @param {string} expectedId
     * @param {"prepare"|"apply"} expectedAction
     * @returns {string|null}
     */
    const validateUpdateReceiptState = (opRaw, expectedId, expectedAction) => {
      if (!object(opRaw) || typeof opRaw.digest !== "string" || opRaw.digest.length === 0) {
        return null;
      }
      const receipt = opRaw.receipt;
      if (
        !object(receipt) ||
        receipt.requestId !== expectedId ||
        receipt.method !== "host.update" ||
        receipt.action !== expectedAction ||
        typeof receipt.state !== "string"
      ) {
        return null;
      }
      const allowedStates =
        expectedAction === "prepare"
          ? new Set(["acceptedPending", "prepared", "completed", "blocked", "admissionUnknown"])
          : new Set([
              "acceptedPending",
              "completed",
              "blocked",
              "partial",
              "settlementIncomplete",
              "admissionUnknown",
            ]);
      return allowedStates.has(receipt.state) ? receipt.state : null;
    };
    const updatePath = join(hostRoot, "host", "update.json");
    const updateProbe = probeRegularFileNoFollow(updatePath);
    let updateState = updateProbe === "missing" ? "none" : "unknown";
    if (updateProbe === "regular") {
      const updateRaw = await json(updatePath, true, 8192);
      const prepareId =
        object(updateRaw) && isHostUuid(updateRaw.prepareRequestId)
          ? updateRaw.prepareRequestId
          : null;
      const hasApplyField =
        object(updateRaw) &&
        updateRaw.applyRequestId !== undefined &&
        updateRaw.applyRequestId !== null;
      const applyId =
        hasApplyField && isHostUuid(updateRaw.applyRequestId) ? updateRaw.applyRequestId : null;
      // 若指针存在 applyRequestId 但格式非法，严禁回退读取旧 prepareRequestId。
      const targetId = hasApplyField ? applyId : prepareId;
      /** @type {"prepare"|"apply"} */
      const expectedAction = hasApplyField ? "apply" : "prepare";
      if (!prepareId || !targetId) {
        updateState = "unknown";
      } else {
        // 与 core/host/src/wire.rs::operation_path 一致：按原始 ID 字节计算 SHA-256(requestId).json。
        const opDigest = createHash("sha256").update(targetId, "utf8").digest("hex");
        const opRaw = await json(
          join(hostRoot, "host", "operations", `${opDigest}.json`),
          true,
          16384,
        );
        const opState = validateUpdateReceiptState(opRaw, targetId, expectedAction);
        if (expectedAction === "prepare" && opState === "prepared") updateState = "prepared";
        else if (
          opState === "acceptedPending" ||
          opState === "partial" ||
          opState === "settlementIncomplete"
        )
          updateState = "pending";
        else if (opState === "completed" || opState === "blocked") updateState = "none";
        else updateState = "unknown";
      }
    }
    const stopPath = join(hostRoot, "host", "stop.json");
    const stopProbe = probeRegularFileNoFollow(stopPath);
    let stopState = stopProbe === "missing" ? "none" : "unknown";
    if (stopProbe === "regular") {
      const stopRaw = await json(stopPath, true, 8192);
      const st = object(stopRaw) && typeof stopRaw.state === "string" ? stopRaw.state : null;
      if (st === "completed") stopState = "completed";
      else if (st === "acceptedPending" || st === "partial" || st === "settlementIncomplete")
        stopState = "pending";
      else if (st === "blocked") stopState = "none";
      else stopState = "unknown";
    }
    if (panics.length > 0 || serviceRun || updateState !== "none" || stopState !== "none") {
      const offlineChecks = [
        { id: "hostReachability", status: "warn", code: "hostUnreachableOfflineFallback" },
        updateState === "unknown"
          ? { id: "updatePointer", status: "error", code: "updateStateUnknown" }
          : { id: "updatePointer", status: "ok" },
        stopState === "unknown"
          ? { id: "stopState", status: "error", code: "stopStateUnknown" }
          : { id: "stopState", status: "ok" },
      ];
      host = {
        schemaVersion: 1,
        mode: "offline",
        hostVersion: "unknown",
        os: process.platform === "darwin" ? "macos" : process.platform,
        arch: process.arch,
        ...(serviceRun ? { serviceRun } : {}),
        updateState,
        stopState,
        faultEvents: [],
        panics,
        checks: offlineChecks,
      };
    }
  }
  const currentRecorder = recorder
    ? { role: recorder.header?.role, ...projectHealth(recorder.health) }
    : { state: "unavailable" };
  const incomplete =
    Object.values(omissions).some((value) => value > 0) ||
    runs.some((run) => !["recording", "exited"].includes(run.health.state)) ||
    !["recording", "exited"].includes(currentRecorder.state);
  const report = {
    format: "areal-harness-diagnostics-v1",
    monitoring: buildMonitoringEnvelope(runs),
    exportedAt: new Date().toISOString(),
    incomplete,
    omissions,
    currentRecorder,
    bytesRead: READ_BYTES - remaining,
    limits: {
      runsPerRole: RUNS,
      shardsPerRun: SHARDS,
      shardBytes: SHARD_BYTES,
      readBytes: READ_BYTES,
      modelRequests: 128,
      modelRequestsPerProject: 32,
    },
    dumpContentsIncluded: false,
    crashDumps,
    runs,
    ...(host ? { host } : {}),
    instance: instance ? instanceSelection(instance) : undefined,
    modelRequests,
  };
  return report;
}
/**
 * 扫描上一次运行留下的异常退出、渲染崩溃或宿主 panic/crash-loop 信号，
 * 供启动后一次性轻召回条展示（仅输出脱敏摘要与枚举原因，绝不含路径或自由文本）。
 * @param {{mainRoot:string,hostRoot?:string}} roots
 */
async function readPreviousRunRecall({ mainRoot, hostRoot }) {
  const report = await collect({ mainRoot, hostRoot });
  const currentRunId = recorder?.header?.runId;
  const reasons = new Set();
  const seeds = [];
  const previousMainRuns = report.runs
    .filter((run) => run.header.role === "main" && run.header.runId !== currentRunId)
    .sort((a, b) =>
      String(b.header.startedAt ?? "").localeCompare(String(a.header.startedAt ?? "")),
    );
  const latestPrevious = previousMainRuns[0];
  if (latestPrevious) {
    if (latestPrevious.status === "termination-unconfirmed") {
      reasons.add("previousTerminationUnconfirmed");
      seeds.push(`unconfirmed:${latestPrevious.header.runId}`);
    }
    for (const ev of latestPrevious.events) {
      if (ev.type === "renderer-gone") {
        reasons.add("previousRendererGone");
        seeds.push(`renderer-gone:${latestPrevious.header.runId}:${ev.seq}`);
      } else if (ev.type === "uncaught-exception" || ev.type === "unhandled-rejection") {
        reasons.add("previousMainError");
        seeds.push(`main-err:${latestPrevious.header.runId}:${ev.seq}`);
      }
    }
  }
  if (report.host) {
    const firstPanic = report.host.panics[0];
    if (firstPanic) {
      reasons.add("hostPanic");
      seeds.push(`host-panic:${firstPanic.id}`);
    }
    if (report.host.serviceRun?.crashLoopStopped) {
      reasons.add("crashLoopStopped");
      seeds.push("host-crash-loop");
    } else if ((report.host.serviceRun?.crashCount ?? 0) > 0) {
      reasons.add("hostUnexpectedRestart");
      seeds.push(`host-crashes:${report.host.serviceRun?.crashCount}`);
    }
    if (report.host.updateState === "unknown") {
      reasons.add("updateStateUnknown");
      seeds.push("host-update-unknown");
    }
    if (report.host.stopState === "unknown") {
      reasons.add("stopStateUnknown");
      seeds.push("host-stop-unknown");
    }
  }
  const reasonList = [...reasons].sort();
  if (reasonList.length === 0) {
    return { degraded: false, reasons: [] };
  }
  const signalDigest = createHash("sha256")
    .update(JSON.stringify({ reasons: reasonList, seeds: seeds.slice(0, 8) }))
    .digest("hex")
    .slice(0, 16);
  return { degraded: true, signalDigest, reasons: reasonList };
}
/**
 * 将离线扫描与在线 Host 健康摘要按固定顺序确定性合并；
 * 无论两个异步来源谁先返回，同一组异常永远生成完全一致的 `reasons` 与 `signalDigest`。
 * @param {{degraded:boolean,signalDigest?:string,reasons:string[]}|null|undefined} offline
 * @param {{degraded?:boolean,shouldPromptRecall?:boolean,signalDigest?:string,degradedReasons?:unknown}|null|undefined} online
 * @returns {{degraded:boolean,signalDigest?:string,reasons:string[]}}
 */
function mergeRecallSignals(offline, online) {
  const offlineActive = offline?.degraded === true;
  const onlineActive = online?.shouldPromptRecall === true;
  const offlineReasons =
    offlineActive && Array.isArray(offline.reasons)
      ? offline.reasons.filter(
          /** @param {unknown} r @returns {r is string} */ (r) => typeof r === "string",
        )
      : [];
  const onlineReasons =
    onlineActive && Array.isArray(online.degradedReasons)
      ? online.degradedReasons.filter(
          /** @param {unknown} r @returns {r is string} */ (r) => typeof r === "string",
        )
      : [];
  const reasons = [...new Set([...offlineReasons, ...onlineReasons])].sort();
  if (reasons.length === 0) {
    return { degraded: false, reasons: [] };
  }
  const offlineDigest =
    offlineActive && typeof offline.signalDigest === "string" ? offline.signalDigest : "";
  const onlineDigest =
    onlineActive && typeof online.signalDigest === "string" ? online.signalDigest : "";
  const signalDigest = createHash("sha256")
    .update(JSON.stringify({ offline: offlineDigest, online: onlineDigest, reasons }))
    .digest("hex")
    .slice(0, 16);
  return { degraded: true, signalDigest, reasons };
}
/**
 * Main 进程召回状态协调器：独立持有离线扫描与在线 Host 健康摘要，
 * 任一异步来源到达时均以固定合并规则重算，避免晚到的来源覆盖先到的异常信号。
 * @param {{onChange?: (state: {degraded:boolean,signalDigest?:string,reasons:string[]}) => void}} [options]
 */
function createRecallCoordinator(options = {}) {
  /** @type {{degraded:boolean,signalDigest?:string,reasons:string[]}|null} */
  let offline = null;
  /** @type {{degraded?:boolean,shouldPromptRecall?:boolean,signalDigest?:string,degradedReasons?:unknown}|null} */
  let online = null;
  /** @type {{degraded:boolean,signalDigest?:string,reasons:string[]}} */
  let current = { degraded: false, reasons: [] };
  const recompute = () => {
    const next = mergeRecallSignals(offline, online);
    if (
      next.degraded !== current.degraded ||
      next.signalDigest !== current.signalDigest ||
      next.reasons.join(",") !== current.reasons.join(",")
    ) {
      current = next;
      options.onChange?.(current);
    }
    return current;
  };
  return {
    /** @param {{degraded:boolean,signalDigest?:string,reasons:string[]}|null} signal */
    setOffline(signal) {
      offline = signal;
      return recompute();
    },
    /** @param {{degraded?:boolean,shouldPromptRecall?:boolean,signalDigest?:string,degradedReasons?:unknown}|null} summary */
    setOnline(summary) {
      online = summary;
      return recompute();
    },
    getState() {
      return current;
    },
  };
}
/** @param {string} destination @param {Parameters<typeof collect>[0]} roots */
async function exportTo(destination, roots) {
  const report = await collect(roots);
  const temporary = join(dirname(destination), `.areal-diagnostics-${randomUUID()}.tmp`);
  let output;
  try {
    output = await fs.promises.open(temporary, "wx", 0o600);
    await output.writeFile(JSON.stringify(report));
    await output.close();
    output = undefined;
    await fs.promises.rename(temporary, destination);
  } finally {
    await output?.close().catch(() => {});
    await fs.promises.unlink(temporary).catch(() => {});
  }
}
/**
 * 与 Rust `uuid::Uuid::parse_str`（uuid 1.x）完全对齐的 Host UUID 校验（支持 32 位无连字符、
 * 36 位连字符、花括号与小写 `urn:uuid:` 前缀）。跨语言契约向量见 `schemas/host-uuid-contract-vectors.json`。
 */
const HOST_UUID =
  /^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}|urn:uuid:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
/** @param {unknown} value @returns {value is string} */
function isHostUuid(value) {
  return typeof value === "string" && HOST_UUID.test(value);
}
/** @param {unknown} error */
function errorCode(error) {
  return object(error) && typeof error.code === "string" ? error.code : undefined;
}
module.exports = {
  start,
  setWorkbenchVisible,
  record,
  withOperation,
  startCrashReporter,
  exportTo,
  collect,
  readPreviousRunRecall,
  mergeRecallSignals,
  createRecallCoordinator,
  isHostUuid,
};
