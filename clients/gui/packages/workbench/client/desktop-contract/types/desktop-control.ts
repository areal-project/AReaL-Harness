export type HostUpdateReceipt = {
  version: 1;
  requestId: string;
  hostId: string;
  generation: string;
  action: "prepare" | "apply";
  targetVersion: string;
  state:
    | "acceptedPending"
    | "prepared"
    | "blocked"
    | "partial"
    | "settlementIncomplete"
    | "admissionUnknown"
    | "completed";
  message?: string;
};

export type HostUpdateStatus = {
  restartPending: boolean;
  targetVersion: string | null;
  prepareRequestId: string | null;
  operation: HostUpdateReceipt | null;
};

export type HostInstallationRequest = { operation: "status" | "install" | "uninstall" };

export type HostUpdateRequest =
  | { operation: "status" | "check" }
  | { operation: "prepare" | "apply"; requestId: string; targetVersion: string };

export type HostInstallation = { installed: boolean; label?: string };

export type RemoteRequest =
  | {
      operation:
        | "relayServiceStartLocal"
        | "relayServiceStopLocal"
        | "relayServiceUpgrade"
        | "relayServiceInspect";
    }
  | { operation: "relayRoomsList" }
  | { operation: "relayRoomRevoke"; room: string }
  | { operation: "relayUse"; origin: string }
  | { operation: "relayServiceDeploy"; target: string; port: number; address: string }
  | { operation: "relayServiceRemove"; removeData: boolean }
  | {
      operation:
        | "status"
        | "networkInspect"
        | "disable"
        | "enableDirect"
        | "disableDirect"
        | "cancelPair"
        | "forgetRevoked";
    }
  | { operation: "reject" | "revoke"; id: string }
  | { operation: "renameDevice"; id: string; name: string }
  | {
      operation: "approve" | "updateGrant";
      id: string;
      projects: string[];
      preset: "Observer" | "Operator";
      manage?: boolean;
    }
  | { operation: "pair"; transport?: "direct" | "relay" }
  | { operation: "networkPropose"; httpsPort?: number }
  | { operation: "networkProposeScope"; scope: "private" | "public" }
  | { operation: "networkApply"; proposalId: string; confirmed: true }
  | {
      operation: "networkChangeScope";
      proposalId: string;
      confirmed: true;
      publicConfirmed?: boolean;
    }
  | { operation: "networkRecover" | "networkRemove"; confirmed: true }
  | {
      operation: "networkConfigureOrganization";
      publicOrigin: string;
      visibility: "private" | "public";
      confirmed: true;
      publicConfirmed?: boolean;
    }
  | {
      operation: "enable";
      relay?: string;
      code?: string;
      authMode?: "code" | "bot";
      label?: string;
      confirmed: true;
    };

export type Requests = {
  bugReport: import("@areal/workbench/desktop-contract/bug-report").Request;
  serviceLifecycle:
    | { operation: "check" }
    | { operation: "update" }
    | { operation: "stop" }
    | { operation: "recover"; requestId?: string }
    | { operation: "quitInterface" }
    | { operation: "stopAndQuit" }
    | { operation: "forceQuit" };
  hostInstallation: HostInstallationRequest;
  hostUpdate: HostUpdateRequest;
  serviceStatus: Record<string, never>;
  stopService: Record<string, never>;
  recoverResources: Record<string, never>;
  browserData:
    | { operation: "status" }
    | { operation: "importChrome" }
    | { operation: "clearCache" }
    | { operation: "clearAll" };
  exportDiagnostics: Record<string, never>;
  connectService: Record<string, never>;
  remoteControl: RemoteRequest;
};

export type Name = keyof Requests;

export type Request<N extends Name> = Requests[N];

export type Canceled = { canceled: true; kind?: string };

export type LifecycleResult = {
  stopped: boolean;
  operation:
    | import("../shared.js").LifecycleReceipt
    | import("../shared.js").LifecycleViewOperation;
  kind?: string;
};

export type RecoveryResult =
  | {
      recovered: boolean;
      canceled?: boolean;
      lifecycle?: import("../shared.js").LifecycleProjection;
    }
  | Canceled;

export type QuitResult = LifecycleResult | Canceled | { stopped: boolean; quitting: true };

export type ServiceStatus = {
  canStop: boolean;
  connected: boolean;
  busy: boolean;
  starting: number;
  providerUpdating: boolean;
  projects: Array<
    Omit<
      import("@areal/workbench/desktop-contract/desktop-control-resources").ResourceInspection,
      "serviceId" | "generation" | "lifecycle"
    > & { root: string; started: boolean }
  >;
};

export type BrowserImportResult = {
  success: boolean;
  cookies: { imported: number; skipped: number; failed: number };
  localStorage: {
    originsImported: number;
    entriesImported: number;
    originsSkipped: number;
    originsFailed: number;
    error?: string;
  };
  issues?: string[];
  error?: string;
};

export type NetworkInspection = {
  available?: boolean;
  diagnostic?: string;
  version?: string;
  persistentServe?: boolean;
  funnelPorts?: number[] | null;
  login?: string;
  https?: string;
  policy?: string;
};

export type RelayServiceStatus = {
  local: {
    phase: "stopped" | "starting" | "running" | "failed";
    address: string;
    error: string;
    version: string;
    suggestedOrigin?: string;
  };
  deployment: {
    target: string;
    port: number;
    address: string;
    phase: "pending" | "ready" | "failed" | "removed";
    version: string;
    active: boolean;
    canReconfigure?: boolean;
  } | null;
  job: {
    operation: string;
    phase: "running" | "done" | "failed" | "unknown";
    error: string;
  } | null;
  botGateway?: {
    available: boolean;
    relayBase: string;
    configured?: boolean;
    signedIn?: boolean;
    source?: "saved" | "env" | "default" | "unconfigured";
    migratedFromLocal?: boolean;
  };
  profiles: Array<{ origin: string; kind: "local" | "ssh" | "external" | "bot"; active: boolean }>;
};

export type RelayManagedRoom = {
  room: string;
  ownerUserId?: string;
  label?: string;
  status: string;
  maxChannels?: number;
  createdAtMs?: number;
  revokedAtMs?: number;
  lastConnectedAtMs?: number;
  online?: boolean;
};

export type RelayRoomsListResult = { rooms: RelayManagedRoom[]; pushSupported: boolean };

export type RelayRoomRevokeResult = { revoked: true; room: string };

export type PendingRemoteOperation = {
  requestId: string;
  method?: string | null;
  operation?: string | null;
  expectedRevision?: number | null;
};

export type RemoteStatus = {
  relayService?: RelayServiceStatus;
  pendingOperation?: PendingRemoteOperation;
  enabled: boolean;
  connected: boolean;
  relay: string;
  relayError: string;
  relayUrl: string;
  directEnabled: boolean;
  directUrl: string;
  network: {
    kind: "tailscale" | "organization" | null;
    scope: "private" | "public" | null;
    reconciliation: string | null;
    publicOrigin: string;
    diagnostic: string;
    policy: "unknown";
    phoneAccess: "unknown";
    inspection: NetworkInspection | null;
  };
  directHostId: string;
  directError: string;
  migrationError: string;
  pushSupported?: boolean;
  deviceGrants: Array<{
    pushRegistered?: boolean;
    devicePeerId: string;
    displayName: string;
    clientKind?: "web" | "ios" | "android";
    projectIds: string[];
    capabilities: string[];
    revision: number;
    status: "active" | "revoked" | "reviewRequired";
    pairedAt?: number;
    revokedAt?: number;
    online?: boolean;
    lastSeenAt?: number | null;
  }>;
  devices: [];
  pending: Array<{
    id: string;
    name: string;
    clientKind?: "web" | "ios" | "android";
    fingerprint: string;
    expiresAt: number;
  }>;
};

export type NetworkProposal = { proposalId: string; publicOrigin: string; confirmation: string };

export type Response<N extends Name, P = Requests[N]> = N extends "bugReport"
  ? import("@areal/workbench/desktop-contract/bug-report").Response
  : N extends "connectService"
    ? null
    : N extends "exportDiagnostics"
      ? Canceled | { path: string }
      : N extends "hostInstallation"
        ? HostInstallation
        : N extends "hostUpdate"
          ? HostUpdateStatus & { supported: boolean }
          : N extends "serviceStatus"
            ? ServiceStatus
            : N extends "stopService"
              ? LifecycleResult | Canceled
              : N extends "recoverResources"
                ? RecoveryResult
                : N extends "browserData"
                  ? P extends { operation: "status" }
                    ? { persistent: true; shared: true; busy: boolean }
                    : P extends { operation: "importChrome" }
                      ? BrowserImportResult
                      : { success: true }
                  : N extends "remoteControl"
                    ? P extends { operation: "pair" }
                      ? { payload: string; qr: string; expiresAt: number }
                      : P extends { operation: "networkPropose" }
                        ? NetworkProposal
                        : P extends { operation: "networkProposeScope" }
                          ? NetworkProposal & {
                              sourceScope?: "private" | "public";
                              scope: "private" | "public";
                            }
                          : P extends { operation: "relayRoomsList" }
                            ? RelayRoomsListResult
                            : P extends { operation: "relayRoomRevoke" }
                              ? RelayRoomRevokeResult | RemoteStatus
                              : RemoteStatus
                    : N extends "serviceLifecycle"
                      ? P extends { operation: "check" }
                        ? import("../shared.js").LifecycleProjection
                        : P extends { operation: "recover" }
                          ? RecoveryResult
                          : P extends { operation: "quitInterface" | "stopAndQuit" | "forceQuit" }
                            ? QuitResult
                            : P extends { operation: "update" }
                              ? LifecycleResult | Canceled | RecoveryResult
                              : LifecycleResult | Canceled
                      : never;
