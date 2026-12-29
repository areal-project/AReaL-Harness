import type { GatewayControl } from "../../../../gui/packages/client/generated/host-protocol";

export type Fields = Record<string, unknown>;
export type SettingsTarget = {
  hostId: string;
  generation: string;
  connectionId: string;
  sourceId: string;
  projectId?: string;
  serviceGeneration?: string;
  aliasProjectId?: string;
  threadId?: string;
};
export const unixMethods = [
  "host.updateStatus",
  "host.update",
  "remote.read",
  "remote.replace",
  "remote.acquire",
  "remote.gateway.replace",
  "remote.gateway.state",
  "remote.gateway.status",
  "remote.gateway.subscribe",
  "remote.gateway.control",
  "remote.gateway.handoff",
  "web.devices",
  "web.approve",
  "web.revoke",
  "web.endpoint",
  "host.operation",
] as const;
export type LocalSettingsCall = (
  target: SettingsTarget,
  method: (typeof unixMethods)[number] | Extract<SettingsMethod, `browser.runtime.${string}`>,
  params: Fields,
) => Promise<unknown>;
const wsMethods = [
  "analytics.read",
  "analytics.sync",
  "analytics.activity",
  "desktop.command",
  "library.command",
  "worktree.read",
  "worktree.command",
  "worktree.project.add",
  "trajectory.read",
  "trajectory.command",
  "feedback.read",
  "feedback.command",
  "bots.read",
  "bots.command",
  "browser.runtime.status",
  "browser.runtime.install",
  "browser.runtime.import",
  "browser.runtime.cancel",
  "browser.runtime.prune",
  "browser.profile.query",
  "browser.profile.command",
  "diagnostics.collect",
  "diagnostics.healthSummary",
  "manage.read",
  "manage.command",
  "command.read",
] as const;
export type SettingsMethod = (typeof wsMethods)[number] | (typeof unixMethods)[number];
export type SettingsCall = { method: SettingsMethod; params: Fields; commandId?: string };
export type SettingsTransport = {
  swarmReadOnly?: import("../../chat/types").ShellHostAdapter["swarmReadOnly"];
  activateProject?: import("../../chat/types").ShellHostAdapter["activateProject"];
  settingsRequest(target: SettingsTarget, call: SettingsCall): Promise<unknown>;
  settingsLocalAvailable?: boolean;
  readNativeReceipt?: import("../../chat/types").ShellHostAdapter["readNativeReceipt"];
  connectionIdentity(): { connectionId: string; generation: string } | null;
};
export const gatewayOperations: GatewayControl["operation"][] = [
  "status",
  "disable",
  "enableDirect",
  "disableDirect",
  "forgetRevoked",
  "cancelPair",
  "relayServiceStartLocal",
  "relayServiceStopLocal",
  "relayRoomsList",
  "relayRoomRevoke",
  "pair",
  "enable",
  "relayUse",
  "revoke",
  "reject",
  "renameDevice",
  "updateGrant",
  "approve",
];
const operations: Record<string, readonly string[]> = {
  "worktree.command": [
    "worktreeSettings",
    "worktreeDelete",
    "worktreeEnvironmentSave",
    "worktreeEnvironmentDelete",
  ],
  "worktree.read": ["worktreeList", "worktreeRead", "worktreeOptions"],
  "library.command": ["settings"],
  "manage.read": ["plugins", "server"],
  "manage.command": ["serverDrain", "serverGc"],
  "trajectory.read": ["status"],
  "trajectory.command": ["retry", "setEnabled"],
  "feedback.read": ["status"],
  "feedback.command": ["preference"],
  "bots.read": ["status", "probe", "request"],
  "bots.command": ["configureGateway", "login", "register", "logout", "request", "reconnectStream"],
  "browser.profile.query": ["status"],
  "browser.profile.command": ["clearCache", "clearAll"],
};
const desktop: Record<string, readonly string[]> = {
  resources: ["hooks", "hooksSave", "status"],
  manage: ["inspect", "pluginStoreDoctor"],
  cloud: ["status", "save"],
  remoteControl: gatewayOperations,
  configure: [],
  reconcile: [],
};
export function settingsRoute({ method, params, commandId }: SettingsCall) {
  if (unixMethods.some((m) => m === method)) return commandId === undefined ? "local" : undefined;
  if (!wsMethods.some((m) => m === method)) return;
  if (method === "desktop.command") {
    const request = params.request as Fields;
    const key = params.command;
    if (typeof key !== "string") return;
    if (
      !Object.hasOwn(desktop, key) ||
      !request ||
      typeof request !== "object" ||
      Array.isArray(request)
    )
      return;
    const list = desktop[key];
    if (
      list.length
        ? typeof request.operation !== "string" || !list.includes(request.operation)
        : request.operation !== undefined
    )
      return;
    if (
      key === "configure" &&
      (!request.projectId ||
        !request.threadId ||
        !request.requestId ||
        !Number.isSafeInteger(request.expectedRevision))
    )
      return;
    if (key === "reconcile" && (!request.projectId || !request.requestId)) return;
  }
  const operation = method.startsWith("browser.profile.") ? params.op : params.operation;
  if (
    operations[method] &&
    (typeof operation !== "string" || !operations[method].includes(operation))
  )
    return;
  const needsId =
    (method === "worktree.project.add" || (method === "desktop.command" && params.command === "resources" && (params.request as Fields).operation === "hooksSave")) ||
    method !== "desktop.command" &&
    (method.endsWith(".command") ||
      (method.startsWith("browser.runtime.") && method !== "browser.runtime.status"));
  if (needsId !== (commandId !== undefined)) return;
  return method.startsWith("browser.") ? "browser" : "workbench";
}
