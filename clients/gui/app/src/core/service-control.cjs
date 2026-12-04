// @ts-check
"use strict";
const { hostReference } = require("./host-lifecycle.cjs");
const { isDeepStrictEqual } = require("node:util");
const { KINDS, isLifecycleReceiptBody } = require("@areal/workbench/desktop-contract/shared");
/** @typedef {import('@areal/workbench/desktop-contract/shared').LifecycleKind} Kind */
/** @typedef {import('@areal/workbench/desktop-contract/shared').LifecycleMode} Mode */
/** @typedef {{projectId:string,serviceId:string|null,generation:string|null,phase?:import('@areal/workbench/desktop-contract/shared').TargetPhase,error?:unknown}} ReferenceTarget */
/** @typedef {{pid:number,identity:string}} DesktopIdentity */
/** @typedef {{requestId:string,desktopGeneration:string,kind:Kind|"originalRequest",hostId?:string,generation?:string,originalKind?:string,afterExit?:"stayStopped"|"release",mode:Mode,targets:ReferenceTarget[],desktop:DesktopIdentity,threadId?:string,turnId?:string,logicalProjectId?:string}} LifecycleReference */
/** @typedef {Omit<import('@areal/workbench/desktop-contract/shared').LifecycleReceipt,'kind'> & {kind:LifecycleReference['kind']}} LifecycleResponse */

/** @param {unknown} value @returns {value is Record<string,unknown>} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** @param {unknown} value @returns {value is string} */
function uuid(value) {
  return (
    typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
  );
}
/** @param {unknown} value @returns {value is Kind} */
function kind(value) {
  return KINDS.some((kind) => kind === value);
}
/** @param {unknown} value @returns {value is ReferenceTarget} */
function referenceTarget(value) {
  return (
    record(value) &&
    typeof value.projectId === "string" &&
    (value.serviceId === null || typeof value.serviceId === "string") &&
    (value.generation === null || typeof value.generation === "string") &&
    (value.phase === undefined ||
      [
        "notAttempted",
        "acceptedPending",
        "blocked",
        "admissionUnconfirmed",
        "settlementIncomplete",
        "completed",
      ].some((phase) => value.phase === phase))
  );
}
/** @param {unknown} value @returns {value is LifecycleReference} */
function reference(value) {
  return (
    record(value) &&
    uuid(value.requestId) &&
    uuid(value.desktopGeneration) &&
    (kind(value.kind) ||
      (value.kind === "originalRequest" &&
        typeof value.originalKind === "string" &&
        (value.afterExit === "stayStopped" || value.afterExit === "release"))) &&
    (value.mode === "ifIdle" || value.mode === "cancel") &&
    Array.isArray(value.targets) &&
    value.targets.every(referenceTarget) &&
    record(value.desktop) &&
    typeof value.desktop.pid === "number" &&
    Number.isSafeInteger(value.desktop.pid) &&
    value.desktop.pid > 1 &&
    typeof value.desktop.identity === "string" &&
    ["threadId", "turnId", "logicalProjectId"].every(
      (key) => value[key] === undefined || typeof value[key] === "string",
    ) &&
    (value.kind !== "interruptTurn" ||
      (typeof value.threadId === "string" && typeof value.turnId === "string"))
  );
}
/** @param {unknown} value @returns {(LifecycleReference|import("./host-lifecycle.cjs").HostReference)[]} */
function readReferences(value) {
  if (!Array.isArray(value) || !value.every((item) => reference(item) || hostReference(item)))
    throw Object.assign(new Error("后台操作引用损坏，请保留记录并检查原后台"), {
      code: "LIFECYCLE_REFERENCE_INVALID",
    });
  return value;
}
/** @param {LifecycleReference} reference @param {unknown} value @returns {value is LifecycleResponse} */
function lifecycleResponse(reference, value) {
  return (
    isLifecycleReceiptBody(value) &&
    value.requestId === reference.requestId &&
    value.desktopGeneration === reference.desktopGeneration &&
    value.kind === reference.kind &&
    value.mode === reference.mode &&
    isDeepStrictEqual(
      value.targets
        .map(({ projectId, serviceId, generation }) => ({ projectId, serviceId, generation }))
        .sort((a, b) => a.projectId.localeCompare(b.projectId)),
      reference.targets
        .map(({ projectId, serviceId, generation }) => ({ projectId, serviceId, generation }))
        .sort((a, b) => a.projectId.localeCompare(b.projectId)),
    ) &&
    (reference.kind !== "interruptTurn" ||
      (value.threadId === reference.threadId && value.turnId === reference.turnId))
  );
}
/** @param {LifecycleReference} reference @param {unknown} value @returns {LifecycleResponse} */
function readLifecycleResponse(reference, value) {
  if (!lifecycleResponse(reference, value))
    throw Object.assign(new Error("后台回执与原操作身份不一致"), {
      code: "LIFECYCLE_RECEIPT_INVALID",
      submissionUnknown: true,
    });
  return value;
}

const { lstat, mkdir, open, realpath, rename, rm } = require("node:fs/promises");
const { constants } = require("node:fs");
const { dirname, join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { HostClient } = require("@areal/client/node");
const { hostUpdateReceipt } = require("@areal/workbench/desktop-contract/desktop-control");
const { commandSemantics, desktopError } = require("@areal/workbench/desktop-contract");
const { projectHostReceipt } = require("./host-lifecycle.cjs");
/** @typedef {InstanceType<typeof import('./service-client.cjs').SharedCoreBackend>} Backend */
/** @typedef {import('./service-control.cjs').LifecycleReference} Reference */
/** @typedef {import('./service-control.cjs').LifecycleResponse} Receipt */
const offlineHandoffMessage = "旧后台已停止，上次切换未完成。可重启后台继续，项目和历史不变。";
/** @param {Pick<import("./service-control.cjs").LifecycleResponse,"phase"|"targets"> & {desktopExit?:unknown}} operation */
const needsOriginalCheck = (operation) =>
  operation.phase === "admissionUnconfirmed" ||
  (operation.phase === "acceptedPending" && operation.desktopExit === "requested") ||
  operation.targets.some((target) =>
    ["notAttempted", "acceptedPending", "admissionUnconfirmed"].includes(target.phase),
  );
/** @param {string} phase */
const lifecycleMessage = (phase) =>
  /** @type {Record<string,string>} */ ({
    acceptedPending: "请求已受理，后台仍在完成退出和清理。",
    blocked: "后台明确拒绝了此次操作，原任务仍可继续使用。",
    admissionUnconfirmed: "原请求是否受理尚未确认，请检查原请求；不会自动重发。",
    settlementIncomplete: "请求已受理，部分资源尚未完成清理。",
    partial: "部分后台已完成，仍有目标需要检查。",
    completed: "后台操作已完成。",
  })[phase];

/** @this {Backend} */
function classifyRecoveryState() {
  if (this.controlIssue)
    return { kind: /** @type {const} */ ("blockedControl"), issue: this.controlIssue };
  if (this.hostReferences.size > 0 && this.hostRecoveryState().recovery === "check")
    return { kind: /** @type {const} */ ("unconfirmedHostStop") };
  const pendingLifecycle = [...this.lifecycleReferences.values()];
  if (pendingLifecycle.length > 0)
    return { kind: /** @type {const} */ ("pendingLifecycle"), pending: pendingLifecycle };
  if (!this.status.connected && this.offlineHandoff)
    return { kind: /** @type {const} */ ("offlineHandoff"), handoff: this.offlineHandoff };
  if (this.hostReferences.size > 0) return { kind: /** @type {const} */ ("settledHostStop") };
  return { kind: /** @type {const} */ ("idle") };
}

/** @this {Backend} */
function lifecycleProjection() {
  /** @type {Map<string,Receipt|Reference>} */
  const visible = new Map(this.lifecycleReceipts);
  for (const [requestId, reference] of this.lifecycleReferences) visible.set(requestId, reference);
  /** @type {import('@areal/workbench/desktop-contract/shared').LifecycleViewOperation[]} */
  const operations = [...visible.values()].map((reference) => {
    const receipt = this.lifecycleReceipts.get(reference.requestId);
    return {
      requestId: reference.requestId,
      kind: reference.kind,
      phase: receipt?.phase ?? "admissionUnconfirmed",
      targets: (receipt?.targets ?? reference.targets).map((target) => ({
        projectId: reference.logicalProjectId ?? target.projectId,
        phase: target.phase ?? "admissionUnconfirmed",
        ...(target.error
          ? {
              message:
                typeof target.error === "string"
                  ? target.error
                  : desktopError(target.error).message,
            }
          : {}),
      })),
      ...(reference.threadId ? { threadId: reference.threadId, turnId: reference.turnId } : {}),
      ...(receipt?.desktopExit ? { desktopExit: receipt.desktopExit } : {}),
      message:
        receipt?.message ??
        (receipt?.desktopError ? desktopError(receipt.desktopError).message : undefined) ??
        lifecycleMessage(receipt?.phase ?? "admissionUnconfirmed"),
    };
  });
  for (const reference of this.hostReferences.values())
    operations.push(projectHostReceipt(reference, this.hostReceipts.get(reference.requestId)));
  const latest = operations.at(-1);
  const recoveryState = classifyRecoveryState.call(this);
  const issue = this.controlIssue;
  const recovery =
    recoveryState.kind === "blockedControl"
      ? {
          canRecover: false,
          projects: [],
          message: recoveryState.issue.message,
        }
      : recoveryState.kind === "offlineHandoff"
        ? {
            canRecover: true,
            requestId: recoveryState.handoff.requestId,
            projects: [],
            message: offlineHandoffMessage,
          }
        : undefined;
  return {
    supported: this.status.lifecycle?.version === 2,
    operations,
    ...(recovery ? { recovery } : {}),
    ...(issue ? { phase: "admissionUnconfirmed", targets: [], message: issue.message } : latest),
    ...(this.lifecycleError ? { error: this.lifecycleError, message: this.lifecycleError } : {}),
  };
}

const corruptControlMessage =
  "后台控制记录（service-control.json）已损坏，已保留原文件并阻止自动启动或覆盖；请检查后台状态或导出诊断后再显式恢复。";

const unidentifiedMessage = "旧停止记录缺少可核查的操作身份。请检查原后台，原文件已保留。";
/** @param {Record<string, unknown>|null} control */
function controlIssue(control) {
  if (control?.corruptControl)
    return Object.assign(new Error(corruptControlMessage), { code: "CONTROL_CORRUPT" });
  if (control?.foreignControl)
    return Object.assign(new Error("后台控制记录属于其他工作目录，已保留原文件。"), {
      code: "CONTROL_FOREIGN",
    });
  if (control?.blockedControl)
    return Object.assign(new Error(unidentifiedMessage), { code: "LIFECYCLE_INCOMPLETE" });
  return null;
}
/** @param {unknown} update @returns {update is NonNullable<Backend['hostUpdateReference']>} */
function updateReference(update) {
  return (
    record(update) &&
    ["requestId", "hostId", "generation", "targetVersion"].every(
      (key) => typeof update[key] === "string",
    ) &&
    (update.action === "prepare" || update.action === "apply")
  );
}
const maxControlBytes = 64 * 1024 * 1024;
/** @param {string} path */
async function readControlJson(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.size > maxControlBytes ||
      (process.geteuid && info.uid !== process.geteuid())
    )
      throw new Error("无效的后台记录文件");
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== info.size) throw new Error("读取时后台记录发生变化");
    return JSON.parse(bytes.toString("utf8", 0, length));
  } finally {
    await file.close();
  }
}
/** @param {string} path @param {Record<string,unknown>} value @param {boolean} [importing] */
async function writeControl(path, value, importing = false) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = importing ? `${path}.importing` : `${path}.${randomUUID()}.tmp`;
  if (importing) await rm(temporary, { force: true });
  try {
    const bytes = Buffer.from(JSON.stringify(value));
    if (bytes.length > maxControlBytes) throw new Error("后台控制记录超过读取上限");
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    if (importing && !isDeepStrictEqual(await readControlJson(temporary), value))
      throw new Error("后台控制记录未完整落盘");
    await rename(temporary, path);
    if (process.platform !== "win32") {
      const dir = await open(directory, "r");
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}
/** @this {Backend} */
async function persistReferences() {
  const write = async () => {
    this.loadReferences(await this.readControl());
    if (this.controlIssue) throw this.controlIssue;
    const references = [...this.lifecycleReferences.values(), ...this.hostReferences.values()];
    if (!references.length && !this.hostUpdateReference && !this.stoppedByUser) {
      await rm(this.controlPath, { force: true });
      return;
    }
    await writeControl(this.controlPath, {
      version: 4,
      home: await realpath(this.home).catch(() => this.home),
      references,
      stoppedByUser: this.stoppedByUser,
      hostUpdate: this.hostUpdateReference,
    });
  };
  const pending = (this.referenceWrite ?? Promise.resolve()).catch(() => {}).then(write);
  this.referenceWrite = pending;
  return pending;
}
/** @this {Backend} @param {Record<string,unknown>|null} control */
function loadReferences(control) {
  this.controlIssue = controlIssue(control);
  if (this.controlIssue || this.referencesLoaded) return;
  this.referencesLoaded = true;
  this.stoppedByUser = control?.stoppedByUser === true;
  if (!control) return;
  if (updateReference(control.hostUpdate)) this.hostUpdateReference = control.hostUpdate;
  for (const reference of readReferences(control.references)) {
    if (hostReference(reference)) this.hostReferences.set(reference.requestId, reference);
    else this.lifecycleReferences.set(reference.requestId, reference);
  }
}
/** 过渡：到 0.2.0 删。仅在旧文件首次读取时转换，保留 Host 导入调度抑制使用的原始回执。
 * @param {Backend} backend @param {Record<string,unknown>} control @param {string} home
 */
async function importControl(backend, control, home) {
  const invalid = { corruptControl: true };
  if (typeof control.home !== "string" || !control.home.trim()) return invalid;
  if (control.version === 4) {
    if (
      typeof control.stoppedByUser !== "boolean" ||
      (control.hostUpdate != null && !updateReference(control.hostUpdate))
    )
      return invalid;
    readReferences(control.references);
    return control.home === home ? control : { foreignControl: true };
  }
  const versioned = control.version === 2 || control.version === 3;
  if (
    !versioned &&
    ((control.version !== undefined && control.version !== 1) ||
      !["stopped", "unconfirmed"].includes(String(control.state)))
  )
    return invalid;
  if (control.home !== home) return { foreignControl: true };
  if (control.state === "unconfirmed") return { blockedControl: true };
  if (!versioned && (control.references !== undefined || control.hostUpdate != null))
    return invalid;
  if (control.hostUpdate != null && !updateReference(control.hostUpdate)) return invalid;
  let stoppedByUser = control.state === "stopped";
  const references = [];
  const entries = versioned ? control.references : [];
  if (!Array.isArray(entries)) return invalid;
  const ids = new Set();
  for (const item of entries) {
    if (!record(item) || ids.has(item.requestId)) return invalid;
    ids.add(item.requestId);
    if (item.kind !== "stopDesktop" && item.kind !== "updateDesktop") {
      if (!(hostReference(item) || (reference(item) && kind(item.kind)))) return invalid;
      references.push(item);
      continue;
    }
    const original = {
      ...item,
      kind: "originalRequest",
      originalKind: item.kind,
      afterExit: item.kind === "stopDesktop" ? "stayStopped" : "release",
    };
    if (!reference(original)) return invalid;
    const receipt = await readOfflineDesktopReceipt(home, original, backend.options.hostHome).catch(
      () => null,
    );
    if (receipt?.phase === "blocked") continue;
    if (receipt?.phase === "completed") stoppedByUser ||= original.afterExit === "stayStopped";
    else references.push(original);
  }
  const imported = {
    version: 4,
    home,
    references,
    hostUpdate: control.hostUpdate ?? null,
    stoppedByUser,
  };
  await writeControl(backend.controlPath, imported, true);
  return imported;
}

/** @param {string} home @param {Reference} reference @param {string} [hostHome] */
async function readOfflineDesktopReceipt(home, reference, hostHome) {
  if (!uuid(reference.requestId)) throw new Error("原后台操作身份无效");
  const directory = join(home, "lifecycle-operations");
  try {
    const owner = process.geteuid?.();
    const dir = await lstat(directory);
    if (!dir.isDirectory() || (owner !== undefined && dir.uid !== owner))
      throw new Error("原后台回执目录不属于当前用户");
    const raw = await readControlJson(join(directory, reference.requestId + ".json"));
    if (reference.kind !== "originalRequest") return readLifecycleResponse(reference, raw);
    if (
      raw?.kind !== reference.originalKind ||
      (raw.harnessHome && raw.harnessHome !== hostHome) ||
      (reference.hostId !== undefined && raw.hostId !== reference.hostId) ||
      (reference.generation !== undefined && raw.generation !== reference.generation)
    )
      return null;
    const receipt = readLifecycleResponse(reference, { ...raw, kind: reference.kind });
    if (receipt.phase === "blocked" && receipt.targets.some((target) => target.phase !== "blocked"))
      return null;
    if (receipt.desktopError)
      return { ...receipt, phase: /** @type {const} */ ("settlementIncomplete") };
    if (
      (receipt.phase !== "completed" && receipt.desktopExit !== "requested") ||
      !["acceptedPending", "completed", "settlementIncomplete"].includes(receipt.phase) ||
      !receipt.targets.every((target) => target.phase === "completed")
    )
      return receipt;
    // 旧聚合回执只证明项目清理；原桌面进程退出才结算整个请求。
    try {
      process.kill(reference.desktop.pid, 0);
    } catch (error) {
      if (desktopError(error).code === "ESRCH")
        return { ...receipt, phase: /** @type {const} */ ("completed") };
      throw error;
    }
    return { ...receipt, phase: /** @type {const} */ ("acceptedPending") };
  } catch (error) {
    if (desktopError(error).code === "ENOENT") return null;
    throw error;
  }
}

/** @this {Backend}  @param {Reference} reference @param {boolean} [reconcile] @returns {Promise<Receipt|null>} */
async function readLifecycle(reference, reconcile = true) {
  let receipt;
  const native = this.nativeBrowserEpoch;
  const profile = this.options.guiProfile;
  if (reference.kind === "originalRequest") {
    receipt = await readOfflineDesktopReceipt(this.home, reference, this.options.hostHome).catch(
      () => null,
    );
  } else if (native) {
    const source = this.nativeBrowserSource;
    receipt = await this.nativeBrowserCall("lifecycle.read", {
      sourceId: source,
      operation: reconcile ? "reconcile" : "read",
      requestId: reference.requestId,
      desktopGeneration: reference.desktopGeneration,
    });
    if (this.disposed || this.nativeBrowserEpoch !== native || this.nativeBrowserSource !== source)
      throw Object.assign(new Error("Original native lifecycle source changed"), {
        code: "RESYNC_REQUIRED",
      });
  } else if (profile && this.options.hostHome) {
    const host = new HostClient();
    let connected = false;
    try {
      await host.connect(this.options.hostHome);
      connected = true;
      receipt = await host.request("lifecycle.read", {
        profile,
        operation: reconcile ? "reconcile" : "read",
        requestId: reference.requestId,
        desktopGeneration: reference.desktopGeneration,
      });
    } catch (error) {
      if (connected || !["ENOENT", "ECONNREFUSED"].includes(String(desktopError(error).code)))
        throw error;
      // 只读取原来源的持久回执，离线时不推断未结算目标。
      receipt = await readOfflineDesktopReceipt(this.home, reference);
    } finally {
      host.close();
    }
    if (this.disposed || this.nativeBrowserEpoch || profile !== this.options.guiProfile)
      throw Object.assign(new Error("Original lifecycle source changed"), {
        code: "RESYNC_REQUIRED",
      });
  } else {
    receipt = await readOfflineDesktopReceipt(this.home, reference);
  }
  if (!receipt && reference.kind === "originalRequest") {
    this.lifecycleReceipts.delete(reference.requestId);
    return null;
  }
  if (!receipt)
    receipt = {
      version: 1,
      requestId: reference.requestId,
      kind: reference.kind,
      mode: reference.mode,
      desktopGeneration: reference.desktopGeneration,
      desktopExit: "notRequested",
      ...(reference.threadId ? { threadId: reference.threadId, turnId: reference.turnId } : {}),
      phase: "admissionUnconfirmed",
      targets: reference.targets.map((target) => ({
        ...target,
        phase: "admissionUnconfirmed",
      })),
    };
  return this.acceptLifecycleReceipt(reference, receipt);
}

/** @this {Backend}  @param {import('./service-control.cjs').LifecycleReference} reference @param {unknown} value @returns {Promise<Receipt>} */
async function acceptLifecycleReceipt(reference, value) {
  const receipt = readLifecycleResponse(reference, value);
  const operation = reference.logicalProjectId
    ? { ...receipt, logicalProjectId: reference.logicalProjectId }
    : receipt;
  this.lifecycleReceipts.set(reference.requestId, operation);
  if (operation.phase === "blocked" || operation.phase === "completed") {
    if (operation.phase === "completed" && reference.afterExit === "stayStopped")
      this.stoppedByUser = true;
    this.lifecycleReferences.delete(reference.requestId);
    await this.persistReferences();
  }
  this.lifecycleError = null;
  this.onChange();
  return operation;
}

/** @this {Backend}  @param {string} name @param {Record<string,unknown>} [request] */
function assertLifecycleScope(name, request = {}) {
  if (
    ["list", "open", "reconcile", "queue"].includes(name) ||
    (name === "manage" && request.operation === "toolAcknowledge") ||
    (name !== "browserClaim" && commandSemantics(name, request).effect === "read")
  )
    return;
  if (this.controlIssue) throw this.controlIssue;
  for (const reference of this.hostReferences.values()) {
    if (this.hostReceipts.get(reference.requestId)?.state === "blocked") continue;
    throw Object.assign(new Error("原 Host 停止操作尚未恢复，请检查原请求或明确重新连接"), {
      code: "LIFECYCLE_INCOMPLETE",
      requestId: reference.requestId,
    });
  }
  for (const reference of this.lifecycleReferences.values()) {
    const operation = this.lifecycleReceipts.get(reference.requestId);
    if (["blocked", "completed"].some((phase) => phase === operation?.phase)) continue;
    if (reference.kind === "interruptTurn" && reference.threadId !== request.threadId) continue;
    const target = (operation?.targets ?? reference.targets).find(
      (target) =>
        target.projectId === request.projectId || reference.logicalProjectId === request.projectId,
    );
    if (target && !["blocked", "completed"].some((phase) => phase === target.phase))
      throw Object.assign(new Error("此任务的原后台操作尚未结算，请检查原请求"), {
        code: "LIFECYCLE_INCOMPLETE",
        requestId: reference.requestId,
      });
  }
}

/** @this {Backend}  @param {import('@areal/workbench/desktop-contract/desktop-control').HostUpdateRequest} request */
async function hostUpdate(request) {
  if (this.hostUpdateInFlight) throw new Error("正在核查原升级请求，请稍后刷新");
  this.hostUpdateInFlight = true;
  const client = new HostClient();
  try {
    if (!this.options.hostHome) throw new Error("Host home 尚未配置");
    await client.connect(this.options.hostHome);
    const empty = {
      supported: false,
      restartPending: false,
      targetVersion: null,
      prepareRequestId: null,
      operation: null,
    };
    if (!client.capabilities.includes("updates")) {
      if (request.operation !== "status") throw new Error("当前 Host 不支持受控升级");
      return empty;
    }
    if (!this.hostUpdateReference) this.loadReferences(await this.readControl());
    if (this.controlIssue) throw this.controlIssue;
    const original = this.hostUpdateReference;
    if (original) {
      if (original.hostId !== client.hostId) throw new Error("Host 身份已变化，原升级请求仍需核查");
      const { operation: receipt } = await client.operation(original.requestId);
      if (
        receipt !== null &&
        (!hostUpdateReceipt(receipt) ||
          receipt.requestId !== original.requestId ||
          receipt.hostId !== original.hostId ||
          receipt.generation !== original.generation ||
          receipt.action !== original.action ||
          receipt.targetVersion !== original.targetVersion)
      )
        throw new Error("原升级请求回执与保存的身份不一致");
      if (receipt && ["prepared", "completed", "blocked"].includes(receipt.state)) {
        this.hostUpdateReference = null;
        await this.persistReferences();
      } else {
        if (request.operation !== "status" && request.operation !== "check")
          throw new Error("原升级请求结果待核查，请检查原请求");
        return {
          supported: true,
          restartPending: true,
          targetVersion: original.targetVersion,
          prepareRequestId: original.action === "prepare" ? original.requestId : null,
          operation: this.publicHostUpdate(
            receipt ?? {
              version: 1,
              ...original,
              state: "admissionUnknown",
              message: "原请求结果未知；只核查原编号，不自动重新提交。",
            },
          ),
        };
      }
    }
    if (request.operation === "prepare" || request.operation === "apply") {
      this.assertDesktopAvailable();
      this.hostUpdateReference = {
        requestId: request.requestId,
        hostId: client.hostId,
        generation: client.generation,
        action: request.operation,
        targetVersion: request.targetVersion,
      };
      await this.persistReferences();
      try {
        const receipt = await client.request("host.update", {
          requestId: request.requestId,
          expectedGeneration: client.generation,
          action: request.operation,
          targetVersion: request.targetVersion,
          ...(request.operation === "apply" ? { strategy: "ifIdle" } : {}),
        });
        this.publicHostUpdate(receipt);
        if (
          receipt.requestId !== request.requestId ||
          receipt.hostId !== client.hostId ||
          receipt.generation !== client.generation ||
          receipt.action !== request.operation ||
          receipt.targetVersion !== request.targetVersion
        )
          throw new Error("升级回执与原请求不一致，请核查原编号");
        if (["prepared", "completed", "blocked"].includes(receipt.state)) {
          this.hostUpdateReference = null;
          await this.persistReferences();
        }
      } catch (error) {
        if (
          [
            "invalidUpdateTarget",
            "updateUnavailable",
            "invalidRequest",
            "generationMismatch",
            "stopInProgress",
          ].includes(String(desktopError(error).code))
        ) {
          this.hostUpdateReference = null;
          await this.persistReferences();
        }
        throw error;
      }
    }
    const status = await client.request("host.updateStatus", {});
    return {
      supported: true,
      restartPending: status.restartPending,
      targetVersion: status.targetVersion,
      prepareRequestId: status.prepareRequestId,
      operation: status.operation === null ? null : this.publicHostUpdate(status.operation),
    };
  } finally {
    client.close();
    this.hostUpdateInFlight = false;
  }
}
module.exports = {
  readControlJson,
  importControl,
  hostUpdate,
  persistReferences,
  loadReferences,
  readLifecycle,
  acceptLifecycleReceipt,
  assertLifecycleScope,
  classifyRecoveryState,
  lifecycleProjection,
  needsOriginalCheck,
  readReferences,
  readLifecycleResponse,
};
