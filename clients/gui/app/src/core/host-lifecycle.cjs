// @ts-check
"use strict";
const { executeHost } = require("@areal/client/node");
/** @typedef {import('@areal/workbench/desktop-contract/shared').LifecycleBlocker} LifecycleBlocker */
/** @typedef {{blocker?:LifecycleBlocker,kind:'stopHost',requestId:string,home:string,hostId:string,generation:string,strategy:'ifIdle'|'cancel',pid?:number,processInstance?:string,update?:import('@areal/client/node').Intent['update']}} HostReference */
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
/** @param {HostReference} reference @param {HostReceipt} [receipt] @returns {import('@areal/workbench/desktop-contract/shared').LifecycleViewOperation} */
function projectHostReceipt(reference, receipt) {
  const phase = (state = "admissionUnknown") =>
    state === "admissionUnknown" ? "admissionUnconfirmed" : state;
  return {
    requestId: reference.requestId,
    kind: "stopHost",
    phase: phase(receipt?.state),
    ...(reference.blocker && receipt?.blocker ? { blocker: reference.blocker } : {}),
    targets: (receipt?.projects ?? []).map((target) => ({
      projectId: target.projectId,
      phase: phase(target.receipt?.state),
      ...(target.receipt?.message ? { message: target.receipt.message } : {}),
    })),
  };
}
/** @param {string} binary @param {HostReference} reference */
async function readOfflineOperation(binary, reference) {
  const { stdout } = await executeHost(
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
/** @param {HostReceipt|undefined} receipt */
function isSettledHostRefusal(receipt) {
  if (!receipt || !Array.isArray(receipt.projects)) return false;
  if (receipt.state === "blocked" && receipt.projects.length === 0 && receipt.hostBlocked === true)
    return true;
  if (
    receipt.state === "blocked" &&
    receipt.preparationInterrupted === true &&
    receipt.projects.every(
      (target) => target.dispatch === "notStarted" && target.receipt?.state === "blocked",
    )
  )
    return true;
  if (receipt.state !== "blocked" && receipt.state !== "partial") return false;
  if (!receipt.projects.some((target) => target.receipt?.state === "blocked")) return false;
  return receipt.projects.every(
    (target) =>
      (target.dispatch === "started" &&
        (target.receipt?.state === "completed" || target.receipt?.state === "blocked")) ||
      (target.dispatch === "notStarted" && target.receipt?.state === "blocked"),
  );
}
/** @param {HostReference} reference @param {unknown} original */
function inspectBlocker(reference, original) {
  const blocker = reference.blocker;
  // 只认原项目和原代际的结算证据。查无记录、异代结果与目录消失均不能证明未派发。
  if (
    !blocker ||
    !record(original) ||
    original.version !== 1 ||
    original.requestId !== blocker.blockerRequestId ||
    (original.generation ?? original.serviceGeneration) !== blocker.generation ||
    blocker.generation === "unknown" ||
    ((blocker.method !== "project.stop" || original.hostId !== undefined) &&
      original.hostId !== reference.hostId) ||
    (original.method ?? (Array.isArray(original.projects) ? "host.stop" : "project.stop")) !==
      blocker.method ||
    (blocker.method === "host.stop"
      ? !Array.isArray(original.projects) ||
        !original.projects.some((target) => target?.projectId === blocker.projectId)
      : original.projectId !== blocker.projectId) ||
    typeof original.state !== "string" ||
    !states.has(original.state) ||
    blocker.state === "completed" ||
    blocker.state === "blocked"
  )
    return;
  const reason =
    original.state === "blocked" &&
    record(original.error) &&
    typeof original.error.code === "string"
      ? original.error.code
      : original.state;
  reference.blocker = { ...blocker, state: original.state, reason };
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
      env: require("@areal/client/node").hostEnvironment(reference.home),
      timeout: 16000,
    },
  );
  const proof = JSON.parse(stdout);
  if (proof?.released !== true || proof.generation !== reference.generation)
    throw new Error("原后台租约尚未释放");
}
module.exports = {
  completedStop,
  waitReleased,
  inspectBlocker,
  readHostReceipt,
  projectHostReceipt,
  readOfflineHostReceipt,
  readOfflineOperation,
  isSettledHostRefusal,
};
