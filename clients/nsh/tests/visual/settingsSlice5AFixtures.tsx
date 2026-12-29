import { mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import type { WorkbenchAnalyticsSummary } from "../../../gui/packages/client/generated/host-protocol";
import type { ShellHostAdapter } from "../../features/chat/types";
import { NativeSettingsView } from "../../features/settings";
import type {
  SettingsContext,
  SettingsStorage,
  SettingsTransport,
} from "../../features/settings/controls";
import type { SettingsPageId } from "../../features/settings/copy";
import type { NativeSettingsProjectItem } from "../../features/settings/settingsController";
import type { ScopedAppearancePreference } from "../../features/surfaces/ManageWindow";
import { WINDOW_BACKDROP } from "../../ui-kit/design";
import fixtureJson from "./settingsSlice5AFixtures.json";

export type Slice5AFixtureData = typeof fixtureJson;
export const SLICE_5A_FIXTURES: Slice5AFixtureData = fixtureJson;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

export interface Slice5AHostOptions {
  hostId?: string;
  readOnly?: boolean;
  localAvailable?: boolean;
  networkPolicy?: Record<string, unknown>;
  swarmReadOnly?: ShellHostAdapter["swarmReadOnly"];
  sessionConflictOnReload?: boolean;
  sessionDropNextConfigure?: boolean;
  sessionReconcileCompleted?: boolean;
  worktreeDeleteBlocked?: boolean;
  worktreeWithActiveItems?: boolean;
  hooksInitialList?: Array<Record<string, unknown>>;
  usageError?: string;
  usageSummary?: (method: "analytics.read" | "analytics.sync") => Partial<WorkbenchAnalyticsSummary>;
  native?: SettingsContext["native"];
  initialStorage?: Record<string, string>;
}

export function createMemorySettingsStorage(
  initial: Record<string, string> = {},
): SettingsStorage & { dump(): Record<string, string> } {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    async getItem(key: string) {
      return map.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      map.set(key, value);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

export function createSettingsSlice5AHost(options: Slice5AHostOptions = {}) {
  const hostId = options.hostId ?? `slice5a-host-${Math.random().toString(36).slice(2, 8)}`;
  const generation = "gen-s5a-1";
  const connectionId = "conn-s5a-1";
  const sourceId = "example";
  const fx = clone(SLICE_5A_FIXTURES);

  const librarySettings: Record<string, unknown> = {
    ...(fx.General.values.settings as Record<string, unknown>),
    preventSleep: true,
    busyEnter: "queue",
    terminalInheritSystemProfile: true,
    terminalFontFamily: "SF Mono",
    browserLinkTarget: "external",
    browserLocalTarget: "internal",
    browserFullAddress: false,
    snapShot: (fx.SnapShots.values.settings as Record<string, unknown>).snapShot,
  };

  let sessionRev = Number((fx.Session.values.latest as Record<string, unknown>).revision ?? 4);
  let sessionConfig: Record<string, unknown> = {
    ...(fx.Session.values.latest as Record<string, unknown>),
    revision: sessionRev,
    profile: {
      readOnly: false,
      skills: [
        { id: "review", revision: "1", name: "Code Review" },
        { id: "tdd", revision: "2", name: "TDD Guard" },
      ],
    },
  };
  let dropNextConfigure = options.sessionDropNextConfigure === true;
  let pendingConfigureId = "";
  let sessionInspectCount = 0;

  let hooksStatus: Record<string, unknown> = clone(
    fx.Hooks.values.status as Record<string, unknown>,
  );
  if (options.hooksInitialList) {
    hooksStatus.hooks = clone(options.hooksInitialList);
  }
  let hooksRevNum = 1;

  let cloudBaseUrl = String(fx.Cloud.values.baseURL);
  let cloudTokenConfigured = Boolean(fx.Cloud.values.tokenConfigured);

  const trajectoryStatus: Record<string, unknown> = {
    ...clone(fx.Trajectory.values.status),
    enabled: true,
    state: "ready",
  };
  let optedIn = false;

  let worktreeListing: Record<string, unknown> = clone(
    fx.Worktree.values.listing as Record<string, unknown>,
  );
  if (options.worktreeWithActiveItems) {
    worktreeListing.worktrees = [
      {
        requestId: "wt-req-1",
        branch: "topic/settings-ui",
        projectId: "project",
        state: "ready",
      },
    ];
  }

  const browserRuntime: Record<string, unknown> = clone(
    fx.Browser.values.runtime as Record<string, unknown>,
  );
  const browserProfile: Record<string, unknown> = {
    busy: false,
    profileGeneration: 1,
    target: {
      projectId: "project",
      serviceGeneration: "service",
      profileId: "01234567-89ab-cdef-0123-456789abcdef",
    },
  };

  const mobileGateway: Record<string, unknown> = {
    ...(fx.Mobile.values.gateway as Record<string, unknown>),
    enabled: true,
    connected: true,
    devices: [],
    deviceGrants: [
      { devicePeerId: "dev-iphone-1", displayName: "iPhone 16 Pro", status: "active", online: true, revision: 2 },
    ],
    pending: [{ id: "req-ipad-1", name: "iPad Air" }],
  };
  const botsState: Record<string, unknown> = clone(
    fx.Mobile.values.bots as Record<string, unknown>,
  );

  const calls: Array<{ method: string; params: Record<string, unknown>; commandId?: string }> = [];

  const accepted = (method: string, commandId: string | undefined, receipt: unknown) => ({
    commandId,
    method,
    admissionState: "accepted",
    submissionUnknown: false,
    receipt,
  });

  const host: ShellHostAdapter & SettingsTransport = {
    swarmReadOnly: options.swarmReadOnly,
    settingsLocalAvailable: options.localAvailable !== false,
    authority: () => ({
      hostId,
      principal: "local-desktop",
      capabilities: {
        canOpen: true,
        canCreate: true,
        canManage: !options.readOnly,
        canManageSurface: !options.readOnly,
        canSend: !options.readOnly,
        canLoadHistory: true,
        canCheckReceipt: true,
        canChooseProjectlessDirectory: !options.readOnly,
      },
    }),
    connectionIdentity: () => ({ connectionId, generation }),
    subscribeShell: async () => {},
    close: () => {},
    openThread: async () => {
      throw new Error("not used in settings test");
    },
    sendTurn: async () => {
      throw new Error("not used in settings test");
    },
    checkCommandReceipt: async () => {
      throw new Error("not used in settings test");
    },
    onSessionEvent: () => () => {},
    async workbenchRead<T = Record<string, unknown>>(method: string) {
      if (method === "browser.provider.effective") {
        return {
          effectiveMode: "hostChromium",
          configuredMode: "auto",
          reason: "autoResolved",
          restartRequiredToApply: false,
        } as T;
      }
      if (method === "projectless.summary") {
        return { directoryConfigured: true, directory: "/workspace/tasks" } as T;
      }
      return {} as T;
    },
    async settingsRequest(_target, call) {
      calls.push({
        method: call.method,
        params: clone(call.params),
        commandId: call.commandId,
      });
      const { method, params, commandId } = call;

      if (method === "library.command") {
        const key = String(params.key ?? "");
        librarySettings[key] = params.value;
        return accepted(method, commandId, { settings: { ...librarySettings } });
      }
      if (method === "host.updateStatus") {
        return clone(fx.General.values.updates);
      }
      if (method === "diagnostics.healthSummary") {
        return clone(fx.Diagnostics.values.health);
      }
      if (method === "diagnostics.collect") {
        return { path: "/tmp/areal-diagnostics-fixture.zip", sizeBytes: 4096 };
      }
      if (method === "analytics.read" || method === "analytics.sync") {
        return { ...clone(fx.Usage.values.summary), ...options.usageSummary?.(method), error: options.usageError ?? null };
      }
      if (method === "worktree.read") {
        return clone(worktreeListing);
      }
      if (method === "worktree.project.add") {
        return { projectId: "added-proj", root: params.root };
      }
      if (method === "worktree.command") {
        const op = String(params.operation);
        if (op === "worktreeSettings") {
          const nextSettings = {
            worktreeRoot: params.worktreeRoot,
            branchPrefix: params.branchPrefix,
            fetchBeforeCreate: params.fetchBeforeCreate,
            autoCleanup: params.autoCleanup,
            keepCount: params.keepCount,
          };
          worktreeListing.settings = nextSettings;
          worktreeListing.revision = Number(worktreeListing.revision ?? 1) + 1;
          return accepted(method, commandId, nextSettings);
        }
        if (op === "worktreeDelete") {
          const deleted = options.worktreeDeleteBlocked !== true;
          if (deleted) {
            worktreeListing.worktrees = (
              (worktreeListing.worktrees as Array<Record<string, unknown>>) ?? []
            ).filter((w) => w.requestId !== params.worktreeRequestId);
          }
          return accepted(method, commandId, {
            kind: "checkout",
            requestId: params.worktreeRequestId,
            projectId: params.projectId,
            state: "ready",
            deleted,
            ...(deleted ? {} : { deletion: { blockers: ["Active uncommitted changes"] } }),
          });
        }
        if (op === "worktreeEnvironmentSave") {
          const projects = (worktreeListing.projects as Array<Record<string, unknown>>) ?? [];
          const proj = projects.find((p) => p.id === params.projectId);
          const env = params.environment as Record<string, unknown>;
          const nextRev = Number(params.expectedRevision ?? 0) + 1;
          const existing = ((proj?.environments as Array<Record<string, unknown>>) ?? []).filter(
            (e) => e.id !== env.id,
          );
          const nextEnvs = [...existing, env];
          if (proj) {
            proj.environments = nextEnvs;
            proj.environmentRevision = nextRev;
          }
          return accepted(method, commandId, {
            environmentRevision: nextRev,
            environments: nextEnvs,
          });
        }
        if (op === "worktreeEnvironmentDelete") {
          const projects = (worktreeListing.projects as Array<Record<string, unknown>>) ?? [];
          const proj = projects.find((p) => p.id === params.projectId);
          const nextRev = Number(params.expectedRevision ?? 0) + 1;
          const nextEnvs = ((proj?.environments as Array<Record<string, unknown>>) ?? []).filter(
            (e) => e.id !== params.environmentId,
          );
          if (proj) {
            proj.environments = nextEnvs;
            proj.environmentRevision = nextRev;
          }
          return accepted(method, commandId, {
            environmentRevision: nextRev,
            environments: nextEnvs,
          });
        }
      }
      if (method.startsWith("browser.runtime.")) {
        if (method === "browser.runtime.cancel") {
          browserRuntime.phase = "missing";
          browserRuntime.operationId = null;
        }
        return clone(browserRuntime);
      }
      if (method === "browser.profile.query") {
        return clone(browserProfile);
      }
      if (method === "browser.profile.command") {
        const prev = Number(browserProfile.profileGeneration ?? 1);
        browserProfile.profileGeneration = prev + 1;
        return {
          commandId,
          method,
          op: params.op,
          admissionState: "accepted",
          submissionUnknown: false,
          completed: true,
          target: browserProfile.target,
          previousProfileGeneration: prev,
          profileGeneration: prev + 1,
        };
      }
      if (method === "trajectory.read") {
        return clone(trajectoryStatus);
      }
      if (method === "trajectory.command") {
        if (params.operation === "setEnabled") {
          trajectoryStatus.enabled = params.enabled;
          trajectoryStatus.state = params.enabled ? "ready" : "disabled";
        }
        return accepted(method, commandId, clone(trajectoryStatus));
      }
      if (method === "feedback.read") {
        return { enabled: trajectoryStatus.enabled, opted_in: optedIn };
      }
      if (method === "feedback.command") {
        optedIn = Boolean(params.enabled);
        return accepted(method, commandId, { enabled: trajectoryStatus.enabled, opted_in: optedIn });
      }
      if (method === "remote.read") {
        return clone(fx.Mobile.values.remote);
      }
      if (method === "web.devices") {
        return { devices: clone(fx.Mobile.values.devices) };
      }
      if (method === "web.endpoint") {
        return clone(fx.Mobile.values.endpoint);
      }
      if (method === "web.approve") {
        return { deviceId: "dev-approved-1", scopes: ["observe"] };
      }
      if (method === "web.revoke") {
        return { deviceId: params.deviceId, revoked: true };
      }
      if (method === "remote.acquire") {
        return { sourceId, leaseId: "transient-lease-secret-1" };
      }
      if (method === "bots.read") {
        return clone(botsState);
      }
      if (method === "bots.command") {
        if (params.operation === "configureGateway") {
          botsState.gatewayUrl = params.gatewayUrl;
          botsState.gatewayUrlSource = "configured";
        }
        return accepted(method, commandId, clone(botsState));
      }
      if (method === "manage.read") {
        if (params.operation === "plugins") {
          return {
            data: [
              {
                id: "plugin-review",
                displayName: "Review Helper",
                installed: true,
                enabled: true,
                diagnostics: [],
              },
            ],
            errors: [],
          };
        }
        return { state: "ready", draining: false };
      }
      if (method === "manage.command") {
        if (params.operation === "serverDrain") {
          return accepted(method, commandId, { draining: true, restartSafe: true });
        }
        if (params.operation === "serverGc") {
          return accepted(method, commandId, {
            deletedBlobs: 12,
            reclaimedBytes: 1048576,
            retainedBytes: 2097152,
          });
        }
      }
      if (method === "desktop.command") {
        const cmd = String(params.command);
        const req = (params.request as Record<string, unknown>) ?? {};
        if (cmd === "resources") {
          if (req.operation === "status") {
            return clone(fx.Diagnostics.values.service);
          }
          if (req.operation === "hooks") {
            return clone(hooksStatus);
          }
          if (req.operation === "hooksSave") {
            hooksRevNum += 1;
            hooksStatus = {
              ...hooksStatus,
              revision: `fixture-r${hooksRevNum}`,
              hooks: clone(req.hooks),
            };
            return clone(hooksStatus);
          }
        }
        if (cmd === "cloud") {
          if (req.operation === "status") {
            return { baseURL: cloudBaseUrl, tokenConfigured: cloudTokenConfigured };
          }
          if (req.operation === "save") {
            cloudBaseUrl = String(req.baseURL);
            cloudTokenConfigured = true;
            return { baseURL: cloudBaseUrl, tokenConfigured: true };
          }
        }
        if (cmd === "manage") {
          if (req.operation === "inspect") {
            sessionInspectCount += 1;
            if (options.sessionConflictOnReload && sessionInspectCount >= 2) {
              sessionRev += 1;
              sessionConfig = { ...sessionConfig, revision: sessionRev };
            }
            return { configuration: clone(sessionConfig) };
          }
          if (req.operation === "pluginStoreDoctor") {
            return { data: [], errors: [] };
          }
        }
        if (cmd === "configure") {
          if (dropNextConfigure) {
            dropNextConfigure = false;
            pendingConfigureId = String(req.requestId ?? "");
            throw new Error("Simulated dropped response");
          }
          sessionRev += 1;
          sessionConfig = {
            ...sessionConfig,
            revision: sessionRev,
            model: req.model,
            options: req.options,
            parameters: req.parameters,
            selectedSkills: req.selectedSkills,
          };
          return { projects: [], library: {} };
        }
        if (cmd === "reconcile") {
          const rid = String(req.requestId ?? "");
          return {
            outcomes: {
              [rid]:
                options.sessionReconcileCompleted !== false && rid === pendingConfigureId
                  ? {
                      method: "areal/thread/configure",
                      threadId: "thread",
                      accepted: true,
                      status: "completed",
                    }
                  : {
                      method: "areal/thread/configure",
                      threadId: "thread",
                      accepted: null,
                      status: "pending",
                    },
            },
          };
        }
        if (cmd === "remoteControl") {
          if (req.operation === "revoke" && req.id === "dev-iphone-1") mobileGateway.deviceGrants = [];
          if (req.operation === "approve" && req.id === "req-ipad-1" &&
              JSON.stringify(req.projects) === '["project"]' && req.preset === "Observer" && !req.manage)
            mobileGateway.pending = [];
          if (req.operation === "pair") {
            return {
              payload: "areal-pair://transient-invite-token-999",
              expiresAt: Date.now() + 90_000,
            };
          }
          if (req.operation === "enable") mobileGateway.enabled = true;
          if (req.operation === "disable") mobileGateway.enabled = false;
          if (req.operation === "enableDirect") mobileGateway.directEnabled = true;
          if (req.operation === "disableDirect") mobileGateway.directEnabled = false;
          return clone(mobileGateway);
        }
      }
      return {};
    },
  };

  const projects: NativeSettingsProjectItem[] = [
    {
      projectId: "project",
      serviceGeneration: "service",
      alias: { sourceId, projectId: "project" },
      name: "AReaL-Harness",
      threads: [{ threadId: "thread", title: "Slice 5A Native Settings" }],
    },
  ];

  const storage = createMemorySettingsStorage(options.initialStorage);

  return {
    host,
    projects,
    storage,
    librarySettings,
    calls,
    advanceSessionRevision() {
      sessionRev += 1;
      sessionConfig = { ...sessionConfig, revision: sessionRev };
    },
    advanceHooksRevision() {
      hooksRevNum += 1;
      hooksStatus = { ...hooksStatus, revision: `fixture-r${hooksRevNum}` };
    },
  };
}

export function mountSettingsSlice5ADemo(
  initialPage: SettingsPageId,
  options: Slice5AHostOptions = {},
) {
  const fx = createSettingsSlice5AHost(options);
  const appearance = signal<ScopedAppearancePreference>({ theme: "system", uiFontSize: 14 });
  mount(() => (
    <Window
      id="main"
      title="AReaL Settings"
      backdrop={WINDOW_BACKDROP}
      defaultSize={{ width: 1120, height: 820 }}
    >
      <NativeSettingsView
        host={fx.host}
        snapshot={{
          sourceId: "example",
          librarySettings: fx.librarySettings,
          browserProviderEffective: {
            effectiveMode: "hostChromium",
            configuredMode: "auto",
            reason: "autoResolved",
            restartRequiredToApply: false,
          },
          projects: fx.projects,
          activeTarget: { projectId: "project", threadId: "thread" },
        }}
        appearance={appearance()}
        locale="en"
        initialPage={initialPage}
        readOnly={options.readOnly}
        storage={fx.storage}
        native={options.native}
        networkPolicy={options.networkPolicy}
        onAppearanceChange={(pref) => appearance.set(pref)}
        onPickFolder={async () => "/workspace/picked-folder"}
      />
    </Window>
  ));
  return fx;
}
