import type { Data, PlatformReadServices, PlatformServices, Snapshot } from "../src/services";

const longModel = "long-model-with-a-specific-user-selection";
const shortModel = "short-model";
const usage: Record<string, number> = { A: 11, B: 42, C: 57, D: 75, H: 84, N: 23 };
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function context(threadId: string) {
  const tokens = usage[threadId] * 100;
  return {
    threadId,
    budget: null,
    checkpoint: null,
    data: [],
    instructionSnapshot: null,
    nextOffset: null,
    offset: 0,
    systemInstructionsIncluded: true,
    view: "historyProjectionForNextRequest",
    contextUsage: {
      basis: {
        provider: "test",
        turnId: null,
        defaultModelRevision: null,
        configurationRevision: 1,
        model: threadId === "B" ? shortModel : longModel,
      },
      kind: "ready",
      scope: { kind: "recordedHistory" },
      budget: {
        windowSource: "model",
        windowTokens: 10000,
        outputReserveTokens: 1000,
        inputLimitTokens: 9000,
      },
      estimate: {
        tokens,
        parts: [{ name: "fixture", kind: "conversation", estimatedTokens: tokens }],
      },
    },
    sessionUsage: {
      scope: "ownTurns",
      usage: null,
      generation: {
        outputTokens: 0,
        durationMs: 0,
        measuredRequests: 0,
        unmeasuredRequests: 0,
        usageRequests: 0,
        missingUsageRequests: 0,
      },
      knownTurns: 1,
      unknownTurns: 0,
      partialTurns: 0,
    },
  };
}

export function composerTransitions(base: PlatformServices): PlatformServices {
  localStorage.setItem("areal-gui:project", "p0");
  const key = "areal-gui:draft:p0:new";
  localStorage.setItem(key + ":model", "test/" + shortModel);
  localStorage.setItem(key + ":efforts", JSON.stringify({ ["test/" + longModel]: "high" }));
  localStorage.setItem(key + ":permission", "ask");
  const mode = new URLSearchParams(location.search).get("composer");
  const projectless = mode === "first-launch";
  const empty =
    projectless || mode === "empty-project" || mode === "no-model" || mode === "schedule-empty";
  if (projectless) localStorage.removeItem("areal-gui:project");
  const coldImport = mode === "cold-import" || mode === "cold-same";
  const switching = mode === "sidebar-switch" || mode === "press-only";
  const locked = mode === "credential-recovery";
  const projects = [["A", "B", "N"], ["C", "D"], ["H"]].map((ids, index) => ({
    id: "p" + index,
    root: "/fixture/p" + index,
    ...(coldImport && index === 0 ? { hostProjectId: "host-p0" } : {}),
    projectless,
    modelCatalogReady: mode !== "empty-project",
    state: {
      connected: index !== 2,
      hostState: index === 2 ? "stopped" : "ready",
      threads: {},
      queues: {},
      interactions: {},
    },
    core: {
      connectionGeneration: 1,
      instanceId: "instance",
      features: {
        permissionPresets: true,
        permissionFullAccess: true,
        conversation: true,
        ordinaryTurnSubmit: true,
      },
    },
    summariesLoaded: true,
    summaries: ids.map((id) => ({
      id,
      name: mode === "file-race" && id === "B" ? "READ notes" : "Session " + id,
      createdAt: 1,
      updatedAt: 1,
    })),
    pending: [],
    configurations: {},
    outcomes: {},
    profiles: [],
    models: (empty ? [] : [longModel, shortModel]).map((modelId) => ({
      providerId: "test",
      modelId,
      isDefault: modelId === longModel,
      available: true,
      ...(mode === "credential-history" && index === 2 && modelId === longModel
        ? { available: false, credentialState: "unavailable", unavailableReason: "storageLocked" }
        : {}),
      reasoningEffortOptions: ["low", "high"],
    })),
    lastAcceptedModel: { model: { providerId: "test" }, modelId: shortModel },
  }));
  let snapshot: Snapshot = {
    revision: 1,
    projects: projectless ? [{ ...projects[0], summaries: [] }] : projects,
    connection: { state: "ready" },
    library: { projects: {}, threads: {}, projectOrder: projects.map((p) => p.id), settings: {} },
  };
  const listeners = new Set<(value: Snapshot) => void>();
  const cache = new Set(["B", "N"]);
  if (switching) cache.add("A");
  const turns: Data[] = [];
  const gates = new Map<string, () => void>();
  const hold = (name: string) => new Promise<void>((resolve) => gates.set(name, resolve));
  const events: string[] = [];
  let lateMeter = false;
  let sequence = 0;
  let archived = false;
  let modelA = longModel;
  let revisionA = 1;
  let active = "";
  let connected = false;
  function publish(id: string, phase = "live") {
    events.push(id + "-" + phase);
    active = id;
    const config =
      phase === "missing"
        ? undefined
        : {
            revision: id === "A" ? revisionA : 1,
            model: {
              providerId: "test",
              modelId: switching
                ? shortModel
                : id === "B"
                  ? shortModel
                  : id === "A"
                    ? modelA
                    : longModel,
            },
            parameters:
              switching && id === "A"
                ? { serviceTier: "fast", reasoningEffort: "high" }
                : id === "A"
                  ? { reasoningEffort: "high" }
                  : {},
            options: {
              permissionPreset: id === "B" ? "fullAccess" : id === "A" ? "ask" : "autoReview",
            },
            permissions: { reviewer: "model", fullAccessAvailable: true, resources: "deployment" },
          };
    const thread = {
      id,
      turns:
        id === "A"
          ? structuredClone(turns)
          : [
              {
                id: "history",
                status: "completed",
                items: [
                  {
                    id: "m",
                    type: "agentMessage",
                    phase: "final_answer",
                    text:
                      mode === "reading"
                        ? Array.from({ length: 42 }, (_, i) =>
                            i >= 10 && i < 25
                              ? `Session ${id} paragraph ${i + 1}. A short reading landmark.`
                              : `Session ${id} paragraph ${i + 1}. Reading continuity verifies that layout locks, width changes, and streaming updates keep the visible reading anchor steady across breakpoints.`,
                          ).join("\n\n")
                        : mode === "history" || coldImport
                          ? "History " + id
                          : "History",
                  },
                ],
              },
            ],
      desktop: { configuration: config, archived },
      persistedHistory: phase === "persisted",
    };
    snapshot = {
      ...snapshot,
      revision: (snapshot.revision ?? 0) + 1,
      projects: projects.map((project) => {
        const selected = project.summaries.some((row) => row.id === id);
        return {
          ...project,
          configurations: selected && config ? { [id]: config } : {},
          state: {
            ...project.state,
            ...(project.id === "p2" && connected ? { connected: true, hostState: "ready" } : {}),
            threads: selected ? { [id]: thread } : {},
          },
        };
      }),
    };
    for (const listener of listeners) listener(snapshot);
  }
  function publishOfflineCatalog(available: boolean) {
    snapshot = {
      ...snapshot,
      revision: (snapshot.revision ?? 0) + 1,
      projects: snapshot.projects.map((p) =>
        p.id !== "p0"
          ? p
          : {
              ...p,
              state: { ...p.state, connected: false, hostState: "stopped" },
              models: p.models.map((model: Data) => ({
                ...model,
                available,
                credentialState: available ? "available" : "unavailable",
                unavailableReason: available ? undefined : "storageLocked",
              })),
            },
      ),
    };
    for (const listener of listeners) listener(snapshot);
  }
  Object.assign(window, {
    composerProbe: {
      events,
      hibernate: () => publishOfflineCatalog(false),
      confirmCatalog() {
        snapshot = {
          ...snapshot,
          revision: (snapshot.revision ?? 0) + 1,
          projects: snapshot.projects.map((p) => ({ ...p, modelCatalogReady: true })),
        };
        for (const listener of listeners) listener(snapshot);
      },
      archive(value: boolean) {
        archived = value;
        publish("A");
      },
      holdNextMeter() {
        lateMeter = true;
      },
      longModel,
      shortModel,
      usage,
      waiting: (name: string) => gates.has(name),
      release(name: string) {
        gates.get(name)!();
        gates.delete(name);
      },
      project() {
        turns.push({
          id: "run" + sequence,
          status: "inProgress",
          items: [
            {
              id: "u" + sequence,
              type: "userMessage",
              text: "hi",
              content: [{ type: "text", text: "hi" }],
            },
          ],
        });
        publish("A");
      },
      complete() {
        turns.at(-1)!.status = "completed";
        publish("A");
      },
    },
  });
  const status: ReturnType<PlatformReadServices["status"]> = {
    connection: "ready",
    identity: {
      hostId: "host",
      hostGeneration: "gen",
      connectionId: "connection",
      gatewayGeneration: "gateway",
      persistedHistory: true,
      sessionOpenAuto: true,
    },
    freshness: "fresh",
  };
  const unused = async () => {
    throw new Error("Unexpected fixture read");
  };
  const reads: PlatformReadServices = {
    history: unused,
    media: unused,
    ensureAnchor: unused,
    loadOlder: unused,
    loadItem: unused,
    status: () => status,
    subscribe: () => () => {},
    canPrewarm: () => true,
    hasCachedSession: ({ threadId }) => cache.has(threadId),
    refreshProjects: async () => {},
    acquire: async () => {},
    release: async () => {},
    retain: async () => {},
    async selectSession(target) {
      if (!target) return;
      const { threadId: id, persisted } = target;
      if (active === id && cache.has(id)) return;
      if (coldImport && id === "A" && !cache.has(id)) {
        await hold("late-history");
        await delay(900);
        cache.add(id);
        // 旧会话完成时刷新 Shell，原 Host 项目由暂用 ID 切换到资料库的绑定别名。
        const nextId = mode === "cold-import" ? "imported" : "p0";
        projects[0] = { ...projects[0], id: nextId };
        snapshot = {
          ...snapshot,
          library: { ...snapshot.library!, projectOrder: [nextId, "p1", "p2"] },
          revision: snapshot.revision! + 1,
          projects: snapshot.projects.map((p) => (p.id === "p0" ? { ...p, id: nextId } : p)),
        };
        for (const listener of listeners) listener(snapshot);
        events.push("late-history");
        return;
      }
      if (id === "A" && !cache.has(id) && !mode?.startsWith("browser-")) await hold("open");
      if (id === "N") {
        publish(id, "missing");
        await hold("config");
      }
      if (id === "C" || id === "D" || persisted) await delay(id === "C" ? 50 : 148);
      publish(id, persisted ? "persisted" : "live");
      if (!persisted) cache.add(id);
    },
  };
  const createdSchedules = new Map<string, Data>();
  const dailySchedule = {
    taskId: "daily",
    scopeKind: "project",
    projectId: "p2",
    title: "Daily review",
    objective: "Daily review",
    revision: 1,
    paused: true,
    cancelled: false,
    deleteRequested: false,
    importBlocked: false,
    tokensUsed: 0,
    tokenBudget: 100000,
    remainingBudget: 100000,
    schedule: {
      version: 1,
      rule: { kind: "once", at: 4102444800 },
      misfire: { kind: "coalesce" },
      overlap: "skip",
    },
    runs: [],
  };
  const scheduleRows = () => [
    ...(mode === "offline-catalog" || mode === "imported-catalog" ? [dailySchedule] : []),
    ...createdSchedules.values(),
  ];
  return {
    ...base,
    theme:
      mode === "model-dark"
        ? async () => ({ platform: "darwin", id: "dark", dark: true })
        : base.theme,
    reads,
    schedules:
      mode === "web"
        ? undefined
        : {
            async call(method, params) {
              if (method === "unsubscribe") return { ok: true };
              if (method === "subscribe" || method === "list") {
                if (mode === "offline-catalog" && !events.includes("catalog-failed")) {
                  await hold("catalog-read");
                  events.push("catalog-failed");
                  throw Object.assign(new Error("unavailable"), { code: "RESOURCE_UNAVAILABLE" });
                }
                if (mode === "offline-catalog" || mode === "imported-catalog")
                  events.push("published");
                return {
                  subscriptionId: "sub-1",
                  viewEpoch: 1,
                  streamSeq: 0,
                  tasks: scheduleRows(),
                  warnings: [],
                };
              }
              if (method === "create") {
                const taskId = "created-" + (createdSchedules.size + 1);
                const scopeKind = String(params.scopeKind ?? "global_internal");
                const projectId =
                  scopeKind === "project" && typeof params.projectId === "string"
                    ? params.projectId
                    : null;
                events.push("schedule-create:" + scopeKind + (projectId ? ":" + projectId : ""));
                createdSchedules.set(taskId, {
                  taskId,
                  scopeKind,
                  projectId,
                  title: String(params.title ?? params.objective ?? ""),
                  objective: String(params.objective ?? ""),
                  revision: 1,
                  paused: false,
                  cancelled: false,
                  deleteRequested: false,
                  importBlocked: false,
                  tokensUsed: 0,
                  tokenBudget: 100000,
                  remainingBudget: 100000,
                  schedule: params.schedule,
                  runs: [],
                });
                return { status: "completed", taskId };
              }
              if (method === "read") {
                const id = String(params.taskId ?? "");
                const task = scheduleRows().find((row) => row.taskId === id);
                if (!task) throw new Error("not found");
                return { task };
              }
              return { ok: true };
            },
            listen: () => () => {},
          },
    capabilities: {
      native: mode !== "web",
      mutations: true,
      conversationSubmit: true,
      conversationCreate: true,
    },
    async browserRuntime(projectId, threadId, input) {
      events.push(input.action + ":" + projectId + ":" + threadId);
      return {
        phase: "missing",
        bytes: 0,
        expandedBytes: 0,
        received: 0,
        restartRequired: false,
        schedulePreflight: false,
        installedVersions: [],
        canManage: mode === "desktop" || mode?.startsWith("browser-") === true,
        ...(mode === "unpinned" ? {} : { digest: "a".repeat(64) }),
      };
    },
    snapshot: async () => snapshot,
    onState(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    writes: {
      async route(name, params) {
        if (name === "stop") {
          events.push("stop");
          return { routed: true };
        }
        if (
          name === "configure" &&
          params.threadId === "A" &&
          params.model &&
          typeof params.model === "object" &&
          "modelId" in params.model &&
          typeof params.model.modelId === "string"
        ) {
          modelA = params.model.modelId;
          revisionA++;
          publish("A");
          return { routed: true, snapshot };
        }
        if (name !== "connect" || params.projectId !== "p2") return;
        if (mode === "credential-history" && !events.includes("blocked")) {
          events.push("blocked");
          throw Object.assign(new Error("pending"), { code: "ACTIVATION_PENDING" });
        }
        if (mode === "blocked-history" && !events.includes("blocked")) {
          events.push("blocked");
          throw Object.assign(new Error("blocked"), {
            code: "ACTIVATION_BLOCKED",
            activationReason: "activationIncomplete",
          });
        }
        await hold("wake");
        connected = true;
        publish("H", "persisted");
        return { routed: true };
      },
    },
    async command(name, params) {
      if (switching && name === "library" && "operation" in params) {
        events.push(String(params.operation));
        if (params.operation === "settings" && "key" in params && "value" in params) {
          snapshot = {
            ...snapshot,
            revision: (snapshot.revision ?? 0) + 1,
            library: {
              ...snapshot.library!,
              settings: { ...snapshot.library?.settings, [params.key]: params.value },
            },
          };
          for (const listener of listeners) listener(snapshot);
        }
        return { ok: true, value: snapshot };
      }
      if (
        mode === "skill-error" &&
        name === "resources" &&
        "operation" in params &&
        params.operation === "skills"
      )
        return {
          ok: true,
          value: {
            revision: 1,
            customDeployment: false,
            data:
              "projectId" in params && params.projectId === "p0"
                ? [
                    {
                      name: "external-skill",
                      id: "external-skill",
                      enabled: false,
                      scope: "project",
                      managed: false,
                      overridden: false,
                      error: "skill directory escapes trusted roots",
                    },
                  ]
                : [],
          },
        };
      if (mode?.startsWith("browser-") && name === "create") await hold("create");
      if (
        mode === "file-race" &&
        name === "workspace" &&
        "operation" in params &&
        params.operation === "search"
      )
        await hold("files");
      if (name === "chatgpt" && "operation" in params && params.operation === "status") {
        return {
          ok: true,
          value: {
            authenticated: false,
            state: "signed_out",
            email: null,
            planType: null,
            modelError: null,
            error: null,
            diagnostic: null,
            login: null,
            models: [],
            billing: "subscription",
            catalog: null,
          },
        };
      }
      if (name === "projectless" && "operation" in params) {
        if (params.operation === "prepare")
          return { ok: true, value: { projectId: "p0", cwd: "/fixture/p0" } };
        if (params.operation === "catalog") {
          events.push("catalog");
          return {
            ok: true,
            value: {
              models: projects[0].models.map((item) => ({
                ...item,
                displayName: item.modelId,
                parameters: {},
              })),
              lastAcceptedModel: empty
                ? null
                : {
                    model: { providerId: "test", modelId: shortModel },
                    modelId: shortModel,
                    reasoningEffort: null,
                    acceptedAt: 1,
                  },
            },
          };
        }
      }
      if (
        (mode === "degraded" || locked) &&
        name === "providers" &&
        "operation" in params &&
        params.operation === "list"
      ) {
        events.push("providers.read");
        if (locked && "recheck" in params && params.recheck) {
          events.push("recheck");
          publishOfflineCatalog(true);
        }
        if (!locked && events.filter((n) => n === "providers.read").length === 1)
          return {
            ok: false,
            error: { code: "CAPABILITY_UNAVAILABLE", message: "Host command failed" },
          };
        return {
          ok: true,
          value: {
            path: "/fixture/config.toml",
            revision: "r1",
            data: [],
            defaultModel: null,
            credentialStates: {},
            credentialSources: {},
            effective: {},
            projects: [],
            pendingApply: false,
            application: { kind: "applied", revision: "r1" },
            definitions: [],
          },
        };
      }
      if (
        name === "workspace" &&
        "operation" in params &&
        ["search", "list"].includes(String(params.operation))
      )
        return {
          ok: true,
          value: {
            path: "",
            total: 1,
            entries: [
              { name: "README.md", path: "README.md", dir: false, size: 10, hidden: false },
            ],
            truncated: false,
          },
        };
      if (["create", "send", "enqueue", "steer"].includes(name)) events.push(name);
      if (name === "create" && (mode === "no-model" || mode === "rejected"))
        return {
          ok: false,
          error: { code: "INVALID_PARAMS", message: "命令未受理，请刷新状态后检查草稿" },
        };
      if (name === "media" && "operation" in params && params.operation === "upload") {
        await hold("upload");
        return { ok: false, error: { code: "ATTACHMENT_UNSUPPORTED", message: "binary file" } };
      }
      if (name === "create" && "requestId" in params) {
        if ("firstMessage" in params && params.firstMessage) {
          sequence++;
          return {
            ok: true,
            value: {
              requestId: params.requestId,
              commandId: params.requestId,
              threadId: "A",
              turnId: "run" + sequence,
            },
          };
        }
        return { ok: true, value: { requestId: params.requestId, threadId: "A" } };
      }
      if (name === "send") {
        sequence++;
        const queued = "enqueue" in params && params.enqueue;
        await hold(queued ? "queue" : "receipt");
        return {
          ok: true,
          value: queued
            ? { threadId: "A", queued: true }
            : { threadId: "A", turnId: "run" + sequence },
        };
      }
      if (
        name === "manage" &&
        "operation" in params &&
        params.operation === "context" &&
        "threadId" in params
      ) {
        const id = String(params.threadId);
        if (id === "B" && lateMeter) {
          lateMeter = false;
          await hold("lateMeter");
        } else await delay(80);
        events.push("meter-" + id);
        return { ok: true, value: context(id) };
      }
      return base.command(name, params);
    },
  };
}
