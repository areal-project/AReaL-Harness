import type {
  HostUpdateReceipt,
  RemoteRequest,
  Requests,
  Name,
  Canceled,
  LifecycleResult,
  RecoveryResult,
  ServiceStatus,
  BrowserImportResult,
  NetworkInspection,
  RelayRoomsListResult,
  RelayRoomRevokeResult,
  RemoteStatus,
  Response,
} from "./types/desktop-control.js";
export type * from "./types/desktop-control.js";
import {
  modelRecord,
  count,
  isLifecycleReceipt,
  lifecycleViewOperation,
  isLifecycleProjection,
} from "@areal/workbench/desktop-contract/shared";
import * as bugReport from "@areal/workbench/desktop-contract/bug-report";
import { resourceInspection } from "@areal/workbench/desktop-contract/desktop-control-resources";
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
function only(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).every((key) => keys.includes(key));
}
function isRequest<N extends Name>(name: N, value: unknown): value is Requests[N] {
  if (!modelRecord(value)) return false;
  if (name === "bugReport") return bugReport.isRequest(value);
  if (
    [
      "serviceStatus",
      "stopService",
      "recoverResources",
      "exportDiagnostics",
      "connectService",
    ].includes(name)
  )
    return Object.keys(value).length === 0;
  if (name === "hostInstallation")
    return (
      ["status", "install", "uninstall"].includes(String(value.operation)) &&
      only(value, ["operation"])
    );
  if (name === "hostUpdate") {
    if (["status", "check"].includes(String(value.operation))) return only(value, ["operation"]);
    return (
      ["prepare", "apply"].includes(String(value.operation)) &&
      typeof value.requestId === "string" &&
      /^[a-f0-9-]{36}$/i.test(value.requestId) &&
      typeof value.targetVersion === "string" &&
      /^[0-9][a-z0-9.-]{0,95}$/i.test(value.targetVersion) &&
      only(value, ["operation", "requestId", "targetVersion"])
    );
  }
  if (name === "serviceLifecycle") {
    if (value.operation === "recover") {
      return (
        only(value, ["operation", "requestId"]) &&
        (value.requestId === undefined ||
          (typeof value.requestId === "string" && /^[a-f0-9-]{36}$/i.test(value.requestId)))
      );
    }
    return (
      ["check", "update", "stop", "quitInterface", "stopAndQuit", "forceQuit"].some(
        (entry) => value.operation === entry,
      ) && only(value, ["operation"])
    );
  }
  if (name === "browserData")
    return (
      ["status", "importChrome", "clearCache", "clearAll"].some(
        (entry) => value.operation === entry,
      ) && only(value, ["operation"])
    );
  return name === "remoteControl" && isRemoteRequest(value);
}
function isRemoteRequest(value: unknown): value is RemoteRequest {
  if (!modelRecord(value)) return false;
  switch (value.operation) {
    case "relayServiceStartLocal":
    case "relayServiceStopLocal":
    case "relayServiceUpgrade":
    case "relayServiceInspect":
    case "status":
    case "networkInspect":
    case "disable":
    case "enableDirect":
    case "disableDirect":
    case "cancelPair":
    case "forgetRevoked":
      return only(value, ["operation"]);
    case "relayUse":
      return typeof value.origin === "string" && only(value, ["operation", "origin"]);
    case "relayServiceDeploy": {
      if (
        typeof value.target !== "string" ||
        !/^[a-z_][a-z0-9_-]{0,31}@[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(value.target) ||
        value.target.includes("..") ||
        !count(value.port) ||
        value.port < 1 ||
        value.port > 65535 ||
        typeof value.address !== "string" ||
        !only(value, ["operation", "target", "port", "address"])
      )
        return false;
      try {
        const origin = new URL(value.address);
        return (
          origin.protocol === "https:" &&
          origin.origin === value.address &&
          !origin.username &&
          !origin.password
        );
      } catch {
        return false;
      }
    }
    case "relayServiceRemove":
      return typeof value.removeData === "boolean" && only(value, ["operation", "removeData"]);
    case "renameDevice":
      return (
        typeof value.id === "string" &&
        typeof value.name === "string" &&
        only(value, ["operation", "id", "name"])
      );
    case "reject":
    case "revoke":
      return typeof value.id === "string" && only(value, ["operation", "id"]);
    case "approve":
    case "updateGrant":
      return (
        typeof value.id === "string" &&
        strings(value.projects) &&
        value.projects.length > 0 &&
        (value.preset === "Observer" || value.preset === "Operator") &&
        (value.manage === undefined ||
          (typeof value.manage === "boolean" && (!value.manage || value.preset === "Operator"))) &&
        only(value, ["operation", "id", "projects", "preset", "manage"])
      );
    case "pair":
      return (
        (value.transport === undefined ||
          value.transport === "direct" ||
          value.transport === "relay") &&
        only(value, ["operation", "transport"])
      );
    case "networkPropose":
      return (
        (value.httpsPort === undefined ||
          (count(value.httpsPort) && value.httpsPort > 0 && value.httpsPort <= 65535)) &&
        only(value, ["operation", "httpsPort"])
      );
    case "networkProposeScope":
      return (
        (value.scope === "private" || value.scope === "public") &&
        only(value, ["operation", "scope"])
      );
    case "networkApply":
    case "networkChangeScope":
      return (
        typeof value.proposalId === "string" &&
        value.confirmed === true &&
        (value.publicConfirmed === undefined || typeof value.publicConfirmed === "boolean") &&
        only(value, [
          "operation",
          "proposalId",
          "confirmed",
          ...(value.operation === "networkChangeScope" ? ["publicConfirmed"] : []),
        ])
      );
    case "networkRecover":
    case "networkRemove":
      return value.confirmed === true && only(value, ["operation", "confirmed"]);
    case "networkConfigureOrganization":
      return (
        typeof value.publicOrigin === "string" &&
        (value.visibility === "private" || value.visibility === "public") &&
        value.confirmed === true &&
        (value.publicConfirmed === undefined || typeof value.publicConfirmed === "boolean") &&
        only(value, ["operation", "publicOrigin", "visibility", "confirmed", "publicConfirmed"])
      );
    case "relayRoomsList":
      return only(value, ["operation"]);
    case "relayRoomRevoke":
      return typeof value.room === "string" && only(value, ["operation", "room"]);
    case "enable":
      return (
        (value.authMode === undefined || value.authMode === "code" || value.authMode === "bot") &&
        (value.authMode === "bot"
          ? value.relay === undefined || typeof value.relay === "string"
          : typeof value.relay === "string") &&
        (value.code === undefined || typeof value.code === "string") &&
        (value.label === undefined || typeof value.label === "string") &&
        value.confirmed === true &&
        only(value, ["operation", "relay", "code", "authMode", "label", "confirmed"])
      );
  }
  return false;
}
function browserImport(value: unknown): value is BrowserImportResult {
  return (
    modelRecord(value) &&
    typeof value.success === "boolean" &&
    modelRecord(value.cookies) &&
    ["imported", "skipped", "failed"].every(
      (key) => modelRecord(value.cookies) && count(value.cookies[key]),
    ) &&
    modelRecord(value.localStorage) &&
    ["originsImported", "entriesImported", "originsSkipped", "originsFailed"].every(
      (key) => modelRecord(value.localStorage) && count(value.localStorage[key]),
    ) &&
    (value.localStorage.error === undefined || typeof value.localStorage.error === "string") &&
    (value.error === undefined || typeof value.error === "string") &&
    (value.issues === undefined || strings(value.issues))
  );
}
function networkInspection(value: unknown): value is NetworkInspection {
  return (
    modelRecord(value) &&
    ["available", "persistentServe"].every(
      (key) => value[key] === undefined || typeof value[key] === "boolean",
    ) &&
    ["diagnostic", "version", "login", "https", "policy"].every(
      (key) => value[key] === undefined || typeof value[key] === "string",
    ) &&
    (value.funnelPorts == null ||
      (Array.isArray(value.funnelPorts) && value.funnelPorts.every(count)))
  );
}
function relayServiceStatus(value: unknown): value is RemoteStatus {
  return (
    modelRecord(value) &&
    only(value, ["local", "deployment", "job", "profiles", "botGateway"]) &&
    (value.botGateway === undefined ||
      (modelRecord(value.botGateway) &&
        only(value.botGateway, [
          "available",
          "relayBase",
          "configured",
          "signedIn",
          "source",
          "migratedFromLocal",
        ]) &&
        typeof value.botGateway.available === "boolean" &&
        typeof value.botGateway.relayBase === "string" &&
        (value.botGateway.configured === undefined ||
          typeof value.botGateway.configured === "boolean") &&
        (value.botGateway.signedIn === undefined ||
          typeof value.botGateway.signedIn === "boolean") &&
        (value.botGateway.source === undefined ||
          ["saved", "env", "default", "unconfigured"].includes(String(value.botGateway.source))) &&
        (value.botGateway.migratedFromLocal === undefined ||
          typeof value.botGateway.migratedFromLocal === "boolean"))) &&
    modelRecord(value.local) &&
    only(value.local, ["phase", "address", "error", "version", "suggestedOrigin"]) &&
    ["stopped", "starting", "running", "failed"].includes(String(value.local.phase)) &&
    ["address", "error", "version"].every(
      (key) => modelRecord(value.local) && typeof value.local[key] === "string",
    ) &&
    (value.local.suggestedOrigin === undefined ||
      typeof value.local.suggestedOrigin === "string") &&
    (value.deployment === null ||
      (modelRecord(value.deployment) &&
        only(value.deployment, [
          "target",
          "port",
          "address",
          "phase",
          "version",
          "active",
          "canReconfigure",
        ]) &&
        ["target", "address", "version"].every(
          (key) => modelRecord(value.deployment) && typeof value.deployment[key] === "string",
        ) &&
        count(value.deployment.port) &&
        typeof value.deployment.active === "boolean" &&
        (value.deployment.canReconfigure === undefined ||
          typeof value.deployment.canReconfigure === "boolean") &&
        ["pending", "ready", "failed", "removed"].includes(String(value.deployment.phase)))) &&
    (value.job === null ||
      (modelRecord(value.job) &&
        only(value.job, ["operation", "phase", "error"]) &&
        typeof value.job.operation === "string" &&
        typeof value.job.error === "string" &&
        ["running", "done", "failed", "unknown"].includes(String(value.job.phase)))) &&
    Array.isArray(value.profiles) &&
    value.profiles.every(
      (item) =>
        modelRecord(item) &&
        only(item, ["origin", "kind", "active"]) &&
        typeof item.origin === "string" &&
        typeof item.active === "boolean" &&
        ["local", "ssh", "external", "bot"].includes(String(item.kind)),
    )
  );
}
function pendingRemoteOperation(value: unknown) {
  return (
    modelRecord(value) &&
    typeof value.requestId === "string" &&
    (value.method === undefined || value.method === null || typeof value.method === "string") &&
    (value.operation === undefined ||
      value.operation === null ||
      typeof value.operation === "string") &&
    (value.expectedRevision === undefined ||
      value.expectedRevision === null ||
      count(value.expectedRevision))
  );
}
function isRelayRoomsList(value: unknown): value is RelayRoomsListResult {
  return (
    modelRecord(value) &&
    only(value, ["rooms", "pushSupported"]) &&
    typeof value.pushSupported === "boolean" &&
    Array.isArray(value.rooms) &&
    value.rooms.every(
      (item) =>
        modelRecord(item) &&
        only(item, [
          "room",
          "ownerUserId",
          "label",
          "status",
          "maxChannels",
          "createdAtMs",
          "revokedAtMs",
          "lastConnectedAtMs",
          "online",
        ]) &&
        typeof item.room === "string" &&
        typeof item.status === "string" &&
        (item.ownerUserId === undefined || typeof item.ownerUserId === "string") &&
        (item.label === undefined || typeof item.label === "string") &&
        (item.maxChannels === undefined || count(item.maxChannels)) &&
        (item.createdAtMs === undefined || count(item.createdAtMs)) &&
        (item.revokedAtMs === undefined || count(item.revokedAtMs)) &&
        (item.lastConnectedAtMs === undefined || count(item.lastConnectedAtMs)) &&
        (item.online === undefined || typeof item.online === "boolean"),
    )
  );
}
function isRelayRoomRevoke(value: unknown): value is RelayRoomRevokeResult {
  return (
    modelRecord(value) &&
    only(value, ["revoked", "room"]) &&
    value.revoked === true &&
    typeof value.room === "string"
  );
}
function isRemoteStatus(value: unknown): value is RemoteStatus {
  return (
    modelRecord(value) &&
    (value.relayService === undefined || relayServiceStatus(value.relayService)) &&
    (value.pendingOperation === undefined || pendingRemoteOperation(value.pendingOperation)) &&
    ["enabled", "connected", "directEnabled"].every((key) => typeof value[key] === "boolean") &&
    [
      "relay",
      "relayError",
      "relayUrl",
      "directUrl",
      "directHostId",
      "directError",
      "migrationError",
    ].every((key) => typeof value[key] === "string") &&
    modelRecord(value.network) &&
    (value.network.kind === null ||
      value.network.kind === "tailscale" ||
      value.network.kind === "organization") &&
    (value.network.scope === null ||
      value.network.scope === "private" ||
      value.network.scope === "public") &&
    (value.network.reconciliation === null || typeof value.network.reconciliation === "string") &&
    typeof value.network.publicOrigin === "string" &&
    typeof value.network.diagnostic === "string" &&
    value.network.policy === "unknown" &&
    value.network.phoneAccess === "unknown" &&
    (value.network.inspection === null || networkInspection(value.network.inspection)) &&
    (value.pushSupported === undefined || typeof value.pushSupported === "boolean") &&
    Array.isArray(value.deviceGrants) &&
    value.deviceGrants.every(
      (grant) =>
        modelRecord(grant) &&
        (grant.pushRegistered === undefined || typeof grant.pushRegistered === "boolean") &&
        grant.push === undefined &&
        typeof grant.devicePeerId === "string" &&
        typeof grant.displayName === "string" &&
        strings(grant.projectIds) &&
        strings(grant.capabilities) &&
        count(grant.revision) &&
        (grant.status === "active" ||
          grant.status === "revoked" ||
          grant.status === "reviewRequired") &&
        (grant.pairedAt === undefined || count(grant.pairedAt)) &&
        (grant.revokedAt === undefined || count(grant.revokedAt)) &&
        (grant.online === undefined || typeof grant.online === "boolean") &&
        (grant.lastSeenAt === undefined || grant.lastSeenAt === null || count(grant.lastSeenAt)),
    ) &&
    Array.isArray(value.devices) &&
    value.devices.length === 0 &&
    Array.isArray(value.pending) &&
    value.pending.every(
      (pair) =>
        modelRecord(pair) &&
        ["id", "name", "fingerprint"].every((key) => typeof pair[key] === "string") &&
        count(pair.expiresAt),
    )
  );
}
function serviceStatus(value: unknown): value is ServiceStatus {
  return (
    modelRecord(value) &&
    ["canStop", "connected", "busy", "providerUpdating"].every(
      (key) => typeof value[key] === "boolean",
    ) &&
    count(value.starting) &&
    Array.isArray(value.projects) &&
    value.projects.every(
      (project) =>
        resourceInspection(project) &&
        typeof project.root === "string" &&
        "started" in project &&
        typeof project.started === "boolean",
    )
  );
}
function lifecycleResult(value: unknown): value is LifecycleResult {
  return (
    modelRecord(value) &&
    typeof value.stopped === "boolean" &&
    (isLifecycleReceipt(value.operation) ||
      (modelRecord(value.operation) &&
        value.operation.kind === "stopHost" &&
        lifecycleViewOperation(value.operation))) &&
    (value.kind === undefined || typeof value.kind === "string")
  );
}
function canceled(value: unknown): value is Canceled {
  return (
    modelRecord(value) &&
    value.canceled === true &&
    (value.kind === undefined || typeof value.kind === "string")
  );
}
function recoveryResult(value: unknown): value is RecoveryResult {
  return (
    canceled(value) ||
    (modelRecord(value) &&
      typeof value.recovered === "boolean" &&
      (value.canceled === undefined || typeof value.canceled === "boolean") &&
      (value.lifecycle === undefined || isLifecycleProjection(value.lifecycle)))
  );
}
function hostUpdateReceipt(value: unknown): value is HostUpdateReceipt {
  return (
    modelRecord(value) &&
    value.version === 1 &&
    ["requestId", "hostId", "generation", "targetVersion"].every(
      (key) => typeof value[key] === "string",
    ) &&
    ["prepare", "apply"].includes(String(value.action)) &&
    [
      "acceptedPending",
      "prepared",
      "blocked",
      "partial",
      "settlementIncomplete",
      "admissionUnknown",
      "completed",
    ].includes(String(value.state)) &&
    (value.message === undefined || typeof value.message === "string")
  );
}
function response(name: Name, request: Record<string, unknown>, value: unknown) {
  if (name === "bugReport") return bugReport.isResponse(request, value);
  if (name === "hostInstallation")
    return (
      modelRecord(value) &&
      typeof value.installed === "boolean" &&
      (value.label === undefined || typeof value.label === "string")
    );
  if (name === "hostUpdate")
    return (
      modelRecord(value) &&
      typeof value.supported === "boolean" &&
      typeof value.restartPending === "boolean" &&
      (value.targetVersion === null || typeof value.targetVersion === "string") &&
      (value.prepareRequestId === null || typeof value.prepareRequestId === "string") &&
      (value.operation === null || hostUpdateReceipt(value.operation))
    );
  if (name === "connectService") return value === null;
  if (name === "exportDiagnostics")
    return canceled(value) || (modelRecord(value) && typeof value.path === "string");
  if (name === "serviceStatus") return serviceStatus(value);
  if (name === "stopService") return lifecycleResult(value) || canceled(value);
  if (name === "recoverResources") return recoveryResult(value);
  if (name === "serviceLifecycle") {
    if (request.operation === "check") return isLifecycleProjection(value);
    if (request.operation === "recover") return recoveryResult(value);
    if (
      request.operation === "quitInterface" ||
      request.operation === "stopAndQuit" ||
      request.operation === "forceQuit"
    )
      return (
        lifecycleResult(value) ||
        canceled(value) ||
        (modelRecord(value) && typeof value.stopped === "boolean" && value.quitting === true)
      );
    return (
      lifecycleResult(value) ||
      canceled(value) ||
      (request.operation === "update" && recoveryResult(value))
    );
  }
  if (!modelRecord(value)) return false;
  if (name === "browserData")
    return request.operation === "status"
      ? value.persistent === true && value.shared === true && typeof value.busy === "boolean"
      : request.operation === "importChrome"
        ? browserImport(value)
        : value.success === true;
  if (name === "remoteControl") {
    if (request.operation === "pair")
      return (
        typeof value.payload === "string" && typeof value.qr === "string" && count(value.expiresAt)
      );
    if (request.operation === "networkPropose" || request.operation === "networkProposeScope")
      return (
        ["proposalId", "publicOrigin", "confirmation"].every(
          (key) => typeof value[key] === "string",
        ) &&
        (request.operation !== "networkProposeScope" ||
          ((value.sourceScope === undefined ||
            value.sourceScope === "private" ||
            value.sourceScope === "public") &&
            (value.scope === "private" || value.scope === "public")))
      );
    if (request.operation === "relayRoomsList") return isRelayRoomsList(value);
    if (request.operation === "relayRoomRevoke")
      return isRelayRoomRevoke(value) || isRemoteStatus(value);
    return isRemoteStatus(value);
  }
  return false;
}
function validateResponse<N extends Name, P extends Requests[N]>(
  name: N,
  request: P,
  value: unknown,
): asserts value is Response<N, P> {
  if (!response(name, request, value)) {
    const op =
      modelRecord(request) && typeof request.operation === "string" ? `.${request.operation}` : "";
    throw Object.assign(new Error(`Invalid Desktop control response (${name}${op})`), {
      code: "DESKTOP_RESPONSE_INVALID",
    });
  }
}
export { hostUpdateReceipt, isRequest, isRemoteRequest, validateResponse, isRemoteStatus };
