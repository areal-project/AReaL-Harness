import type {
  BotsReadParams,
  BotsCommandParams,
  GatewayControl,
  RemoteConfig,
  LocalWebApproveParams,
  WorkbenchAnalyticsSummary,
  BrowserRuntimeStatus,
} from "../../../../gui/packages/client/generated/host-protocol";
import { endpoint, requireValue, text, record } from "../crud/session";
import { copy, integer, object, list, page, type SettingsContext } from "./state";
import type { Fields } from "./wire";
import { browserPreferences } from "./preferences";

export function createUsageController(ctx: SettingsContext) {
  const p = page(ctx, "usage");
  const summary = (raw: unknown) => {
    const s = object(raw);
    list(s.skills);
    object(s.days);
    return { summary: s };
  };
  return {
    ...p.api,
    refresh: () => p.query("summary", { method: "analytics.read", params: {} }, summary),
    sync: () =>
      p.write("analytics.sync", () => p.request({ method: "analytics.sync", params: {} }), summary),
    activity(focused: boolean, idleSeconds: number) {
      integer(idleSeconds);
      return p.write(
        "analytics.activity",
        () => p.request({ method: "analytics.activity", params: { focused, idleSeconds } }),
        (r) => {
          requireValue(r === null);
          return {};
        },
      );
    },
    details(day: string, search = "") {
      const s = p.values.summary as WorkbenchAnalyticsSummary | undefined;
      return copy({
        day: s?.days[day] ?? null,
        skills:
          s?.skills
            .filter((v) => v.name.toLowerCase().includes(search.toLowerCase()))
            .sort((a, b) => b.calls - a.calls) ?? [],
      });
    },
  };
}
export function createCloudController(ctx: SettingsContext) {
  const p = page(ctx, "cloud");
  function status(raw: unknown) {
    const { baseURL, tokenConfigured } = object(raw);
    requireValue(typeof baseURL === "string" && typeof tokenConfigured === "boolean");
    return { baseURL, tokenConfigured, tokenPlaceholder: tokenConfigured ? "••••••••" : "" };
  }
  return {
    ...p.api,
    refresh: () => p.query("cloud", p.desktop("cloud", { operation: "status" }), status),
    save(baseURL: string, token?: string) {
      endpoint(baseURL.replace(/^ws(s?):/i, "http$1:"));
      requireValue(!/[?#]/.test(baseURL));
      requireValue(
        (token && token.trim() && token !== "••••••••") ||
          (!token && p.values.tokenConfigured && p.values.baseURL === baseURL),
        "Cloud token required",
      );
      return p.write(
        "cloud.save",
        () =>
          p.request(
            p.desktop("cloud", { operation: "save", baseURL, ...(token ? { token } : {}) }),
          ),
        status,
      );
    },
  };
}
export function createTrajectoryController(ctx: SettingsContext) {
  const p = page(ctx, "trajectory", { page: 1, pageSize: 15 });
  const { sourceId } = ctx.target;
  function rows(status: Fields, index: number) {
    const records = list(status.records);
    const pages = Math.max(1, Math.ceil(records.length / 15)),
      page = Math.min(pages, index);
    return { page, pages, rows: records.slice((page - 1) * 15, page * 15) };
  }
  function status(raw: unknown) {
    const status = object(raw);
    return { status, ...rows(status, Number(p.values.page)) };
  }
  const feedback = (raw: unknown) => ({ feedback: object(raw) });
  const refresh = () =>
    p.query(
      "status",
      { method: "trajectory.read", params: { sourceId, operation: "status" } },
      status,
    );
  return {
    ...p.api,
    refresh,
    watch: () => p.poll(refresh, 2500),
    feedback: () =>
      p.query(
        "feedback",
        { method: "feedback.read", params: { sourceId, operation: "status" } },
        feedback,
      ),
    setFeedback: (enabled: boolean) =>
      p.command("feedback.command", { sourceId, operation: "preference", enabled }, feedback),
    setEnabled(enabled: boolean) {
      const expectedRevision = object(p.values.status).config_revision;
      requireValue(
        typeof expectedRevision === "string" && /^(missing|[a-f0-9]{64})$/.test(expectedRevision),
      );
      return p.command(
        "trajectory.command",
        { sourceId, operation: "setEnabled", enabled, expectedRevision },
        status,
        expectedRevision,
      );
    },
    retry: () => p.command("trajectory.command", { sourceId, operation: "retry" }, status),
    selectPage(index: number) {
      integer(index, 1);
      p.set(rows(object(p.values.status), index));
    },
  };
}
export function createBrowserController(ctx: SettingsContext) {
  const p = page(ctx, "browser");
  const { projectId, serviceGeneration } = ctx.target;
  function runtime(raw: unknown) {
    const s = object(raw) as BrowserRuntimeStatus;
    requireValue(
      ["missing", "installing", "verified", "starting", "ready", "draining"].includes(s.phase),
    );
    integer(s.received);
    integer(s.bytes);
    return { runtime: s, progress: s.bytes ? Math.min(1, s.received / s.bytes) : null };
  }
  function run(
    method:
      | "browser.runtime.install"
      | "browser.runtime.import"
      | "browser.runtime.cancel"
      | "browser.runtime.prune",
    params: Fields,
  ) {
    return p.write(
      method,
      (commandId) => p.request({ method, commandId, params: { userIntent: true, ...params } }),
      runtime,
    );
  }
  const refresh = () =>
    p.query("runtime", { method: "browser.runtime.status", params: {} }, runtime);
  const preferences=browserPreferences(ctx);
  let attempted=false;
  return {
    ...p.api,
    preferences,
    prefetch() {
      const status=p.values.runtime as BrowserRuntimeStatus|undefined;
      const prefs=preferences.snapshot().values.preferences as Fields;
      if(attempted || prefs.browserPrefetch!==true || status?.phase!=="missing" || !status.digest ||
         !status.canManage || !status.canPrefetch || status.reason || status.operationId) return;
      attempted=true;
      return p.write("browser.runtime.install",commandId=>p.request({method:"browser.runtime.install",commandId,params:{trigger:"desktopPrefetch"}}),runtime);
    },
    refresh,
    watch: () => p.poll(refresh, 1000),
    install(mirror?: string) {
      if (mirror) endpoint(mirror);
      return run("browser.runtime.install", mirror ? { mirror } : {});
    },
    importArchive(archive: string, descriptor: string) {
      requireValue(archive.startsWith("/") && descriptor.startsWith("/"));
      return run("browser.runtime.import", { archive, descriptor });
    },
    cancel() {
      const operationId = object(p.values.runtime).operationId;
      text(operationId);
      return run("browser.runtime.cancel", { operationId });
    },
    prune: () => run("browser.runtime.prune", {}),
    profile: () =>
      p.query(
        "profile",
        { method: "browser.profile.query", params: { op: "status", projectId, serviceGeneration } },
        (r) => {
          const profile = object(r),
            target = object(profile.target);
          requireValue(
            target.projectId === projectId && target.serviceGeneration === serviceGeneration,
          );
          return { profile };
        },
      ),
    clear(op: "clearCache" | "clearAll", confirmed = false) {
      requireValue(op === "clearCache" || (op === "clearAll" && confirmed));
      const profile = object(p.values.profile),
        profileId = object(profile.target).profileId,
        expectedProfileGeneration = profile.profileGeneration;
      text(profileId);
      integer(expectedProfileGeneration);
      requireValue(profile.busy === false);
      return p.command(
        "browser.profile.command",
        { op, projectId, serviceGeneration, profileId, expectedProfileGeneration },
        (r) => {
          const result = object(r),
            target = object(result.target);
          requireValue(
            result.op === op &&
              result.completed === true &&
              target.profileId === profileId &&
              target.projectId === projectId &&
              target.serviceGeneration === serviceGeneration &&
              result.previousProfileGeneration === expectedProfileGeneration,
          );
          return { cleared: result, profile: null };
        },
        expectedProfileGeneration,
      );
    },
  };
}

// 账号口令、私钥和邀请正文不能进入可重挂载快照。二维码只传给发起本次配对的调用方。
function publicData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicData);
  if (!record(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([k]) =>
          !/(password|token$|secret|identity|privateKey|payload|credential|leaseId|pairCode)/i.test(
            k,
          ),
      )
      .map(([k, v]) => [k, publicData(v)]),
  );
}
export function createMobileController(ctx: SettingsContext) {
  const p = page(ctx, "mobile");
  const { sourceId, generation: expectedGeneration } = ctx.target;
  function local(
    method: "remote.replace" | "remote.gateway.replace" | "remote.gateway.handoff",
    expectedRevision: number,
    config?: RemoteConfig,
  ) {
    integer(expectedRevision);
    return p.write(
      method,
      (requestId) =>
        p.request({
          method,
          params: {
            sourceId,
            requestId,
            expectedGeneration,
            expectedRevision,
            ...(config ? { config } : {}),
          },
        }),
      (r) => ({ mutation: publicData(r) }),
      "local",
      expectedRevision,
    );
  }
  function control(
    request: GatewayControl,
    onInvite?: (payload: string, expiresAt: number) => void,
    unix = false,
  ) {
    const query = ["status", "relayRoomsList"].includes(request.operation);
    if (request.operation === "pair")
      requireValue(onInvite, "Pairing requires an invitation receiver");
    const result = (r: unknown) => {
      const v = object(r);
      if (request.operation === "pair") {
        text(v.payload);
        integer(v.expiresAt);
        onInvite?.(v.payload, v.expiresAt);
        return { expiresAt: v.expiresAt };
      }
      return request.operation === "relayRoomsList"
        ? { rooms: publicData(v) }
        : {
            gateway: publicData(v),
            ...(request.operation === "cancelPair" ? { expiresAt: null } : {}),
          };
    };
    if (query && !unix)
      return p.query(request.operation, p.desktop("remoteControl", request), result);
    return p.write(
      "remote.gateway.control",
      (requestId) =>
        p.request(
          unix
            ? {
                method: "remote.gateway.control",
                params: { requestId, expectedGeneration, sourceId, request },
              }
            : p.desktop("remoteControl", { ...request, requestId }),
        ),
      result,
      !unix && request.operation === "pair" ? "pair" : "none",
    );
  }
  const refresh = () => control({ operation: "status" });
  return {
    ...p.api,
    control,
    refresh,
    watch: () => p.poll(refresh, 2500),
    read: () =>
      p.query("remote", { method: "remote.read", params: {} }, (r) => ({ remote: publicData(r) })),
    replace: (revision: number, config: RemoteConfig) => local("remote.replace", revision, config),
    replaceGateway: (revision: number, config: RemoteConfig) =>
      local("remote.gateway.replace", revision, config),
    handoff: (revision: number) => local("remote.gateway.handoff", revision),
    acquire: (receive: (leaseId: string) => void) =>
      p.write(
        "remote.acquire",
        () => p.request({ method: "remote.acquire", params: { sourceId } }),
        (r) => {
          const v = object(r);
          requireValue(v.sourceId === sourceId);
          text(v.leaseId);
          receive(v.leaseId);
          return { acquired: true };
        },
      ),
    gatewayState: () =>
      record(p.values.remote) && p.values.remote.sourceId === null
        ? control({ operation: "status" })
        : p.query("gateway", { method: "remote.gateway.state", params: { sourceId } }, (r) => ({
            gateway: publicData(r),
          })),
    gatewayStatus: () =>
      record(p.values.remote) && p.values.remote.sourceId === null
        ? Promise.resolve(false)
        : p.query("gatewayStatus", { method: "remote.gateway.status", params: {} }, (r) => ({
            // 未配置的本机 Gateway 会返回 null，客户端显式容忍 null 而不视为畸形对象。
            gatewayStatus: r === null ? null : publicData(object(r)),
          })),
    subscribeGateway: () =>
      p.write(
        "remote.gateway.subscribe",
        () => p.request({ method: "remote.gateway.subscribe", params: { sourceId } }),
        (r) => ({ subscription: publicData(r) }),
      ),
    devices: () =>
      p.query("devices", { method: "web.devices", params: {} }, (r) => ({
        devices: publicData(list(object(r).devices)),
      })),
    endpoint: () =>
      p.query("endpoint", { method: "web.endpoint", params: {} }, (r) => ({
        endpoint: publicData(r),
      })),
    approve(request: Omit<LocalWebApproveParams, "expectedGeneration">) {
      text(request.requestId);
      return p.write(
        "web.approve",
        () => p.request({ method: "web.approve", params: { ...request, expectedGeneration } }),
        (r) => {
          text(object(r).deviceId);
          return { approved: publicData(r) };
        },
      );
    },
    revoke(deviceId: string) {
      text(deviceId);
      return p.write(
        "web.revoke",
        () => p.request({ method: "web.revoke", params: { deviceId, expectedGeneration } }),
        (r) => {
          requireValue(object(r).revoked === true && object(r).deviceId === deviceId);
          return { revoked: deviceId };
        },
      );
    },
    bots: (params: BotsReadParams = { operation: "status" }) =>
      p.query("bots", { method: "bots.read", params }, (r) => ({ bots: publicData(r) })),
    botCommand: (params: BotsCommandParams) =>
      p.command("bots.command", params, (r) => ({ botResult: publicData(r) })),
    secondsRemaining: (now = Date.now()) =>
      Math.max(0, Math.ceil((Number(p.values.expiresAt ?? 0) - now) / 1000)),
  };
}
export function createDiagnosticsController(ctx: SettingsContext) {
  const p = page(ctx, "diagnostics");
  const { sourceId } = ctx.target;
  const refresh = () => p.query("service", p.desktop("resources", { operation: "status" }));
  return {
    ...p.api,
    refresh,
    watch: () => p.poll(refresh, 2000),
    health: () => p.query("health", { method: "diagnostics.healthSummary", params: {} }),
    collect: () =>
      p.write(
        "diagnostics.collect",
        () => p.request({ method: "diagnostics.collect", params: {} }),
        (r) => ({ bundle: object(r) }),
      ),
    doctor: () =>
      p.query(
        "doctor",
        p.desktop("manage", { operation: "pluginStoreDoctor", projectId: p.project() }),
        (raw) => {
          const report = object(raw);
          list(report.data);
          list(report.errors);
          return { doctor: report };
        },
      ),
    server: () =>
      p.query("server", {
        method: "manage.read",
        params: { sourceId, projectId: p.project(), operation: "server" },
      }),
    plugins: () =>
      p.query(
        "plugins",
        {
          method: "manage.read",
          params: { sourceId, projectId: p.project(), operation: "plugins" },
        },
        (r) => {
          const result = object(r);
          const plugins = list(result.data).map((item) => {
            const { id, displayName, installed, enabled, diagnostics } = object(item);
            return { id, displayName, installed, enabled, diagnostics };
          });
          return {
            plugins,
            errors: result.errors,
            unhealthy: plugins.filter((item) => list(item.diagnostics).length).length,
          };
        },
      ),
    async reclaim(operation: "serverDrain" | "serverGc", confirmed: boolean) {
      requireValue(confirmed);
      const projectId = p.project();
      const ok = await p.write(
        "manage.command",
        (id) =>
          p.request({
            method: "manage.command",
            params: { sourceId, projectId, operation, requestId: id },
            commandId: id,
          }),
        (r) => ({ reclamation: object(r) }),
        "command",
      );
      if (!ok) return false;
      const result = object(p.values.reclamation);
      if (operation === "serverDrain")
        return result.draining === true && result.restartSafe === true;
      return [result.deletedBlobs, result.reclaimedBytes, result.retainedBytes].every(
        Number.isSafeInteger,
      );
    },
  };
}
