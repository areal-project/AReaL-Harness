// @ts-check
"use strict";
const { nativeText } = require("@areal/workbench/node/native-i18n");
/** @typedef {import('@areal/client/node').HostActivity} Activity */
/** @typedef {Pick<InstanceType<typeof import('./service-client.cjs').SharedCoreBackend>,'readHostActivity'|'requestHostStop'> & {desktopOwner?:{target?:{home:string,hostId:string,generation:string}}}} Backend */
/** @typedef {(options:Electron.MessageBoxOptions)=>Promise<{response:number}>} Notify */

/** @param {Activity|null} activity */
function hostActivityLabel(activity) {
  if (!activity?.complete)
    return activity?.totalActiveTasks
      ? nativeText("host.unknownWithTasks", { count: activity.totalActiveTasks })
      : nativeText("host.unknown");
  if (activity.totalActiveTasks)
    return nativeText("host.tasks", { count: activity.totalActiveTasks });
  const turns = activity.projects.reduce(
    (total, project) => total + (project.state === "observed" ? project.activeTurns : 0),
    0,
  );
  if (turns) return nativeText("host.turns", { count: turns });
  return nativeText(
    activity.projects.every((project) => project.state === "observed" && project.idleAllowed)
      ? "host.idle"
      : "host.active",
  );
}

/** @param {Backend} backend @param {Notify} notify */
async function confirmHostStop(backend, notify) {
  const target = backend.desktopOwner?.target;
  const answer = await notify({
    type: "warning",
    message: nativeText("host.stopQuestion"),
    detail: nativeText("host.stopImpact"),
    buttons: [nativeText("host.keepRunningAndReturn"), nativeText("lifecycle.cancelAndStop")],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (answer.response !== 1) return { canceled: true };
  return stopHost(backend, () => {}, target);
}
/** @param {Backend} backend @param {()=>void} onStopping @param {{home:string,hostId:string,generation:string}} [expectedTarget] */
async function stopHost(backend, onStopping, expectedTarget) {
  onStopping();
  const result = await backend.requestHostStop({
    strategy: "cancel",
    ...(expectedTarget ? { expectedTarget: expectedTarget } : {}),
  });
  if (!result.stopped || result.operation.phase !== "completed")
    throw Object.assign(new Error(nativeText("lifecycle.stopIncomplete")), {
      code: "LIFECYCLE_INCOMPLETE",
      operation: result.operation,
    });
  return { stopped: true, operation: result.operation };
}

/** @param {Backend} backend @param {Notify} notify @param {()=>void} [onStopping] */
async function confirmHostQuit(backend, notify, onStopping = () => {}) {
  const target = backend.desktopOwner?.target;
  const activity = await backend.readHostActivity();
  if (!activity.complete)
    throw Object.assign(new Error(nativeText("host.unknown")), { code: "LIFECYCLE_INCOMPLETE" });
  if (
    activity.totalActiveTasks > 0 ||
    activity.projects.some((project) => project.state === "observed" && project.activeTurns > 0)
  ) {
    const answer = await notify({
      type: "question",
      message: nativeText("quit.question"),
      detail: hostActivityLabel(activity),
      buttons: [nativeText("common.cancel"), nativeText("host.stopAndQuit")],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (answer.response !== 1) return { canceled: true };
  }
  return stopHost(backend, onStopping, target);
}

module.exports = { hostActivityLabel, confirmHostQuit, confirmHostStop };
