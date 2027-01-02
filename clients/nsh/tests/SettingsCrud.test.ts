import { test, expect } from "nsh/test";
import { settingsCopy } from "../features/settings/copy";
import { localizedStatus } from "../shared/i18n";
import type { ShellHostAdapter } from "../features/chat/types";
import { createOrdinaryHostWsAdapter } from "../transports/localHostTransport";
import {
  SettingsReader,
  ModelsController,
  SubscriptionController,
  ProviderEditor,
  providerDraft,
  duplicateProviderDraft,
  isKeylessDefinition,
  providerGroups,
  providerApplyNotice,
  credentialProblems,
  editModel,
  reasoningLevels,
  PluginController,
  PluginFields,
  pluginRows,
  connectionLabel,
  diagnosticLabel,
  mcpRows,
  mcpConfig,
  mcpJson,
  mcpName,
  SkillsController,
  skillRows,
  standaloneCapabilities,
} from "../features/settings/settingsController";

const target = { sourceId: "test", projectId: "project" };
function host(fields: Record<string, unknown> = {}) {
  const hostId = crypto.randomUUID();
  return {
    authority: () => ({ hostId, principal: "local-desktop" }),
    connectionIdentity: () => ({ connectionId: "connection", generation: "g" }),
    ...fields,
  } as unknown as ShellHostAdapter;
}
async function fails(run: () => unknown) {
  let failed = false;
  try {
    await run();
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
}
function delay<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const draft = {
  name: "Demo",
  protocol: "responses" as const,
  baseUrl: "https://example.invalid",
  models: [{ id: "first", enabled: true }],
};
test("settings CRUD readers fence reload, stale connection, invalidation and explicit errors", async () => {
  const reader = new SettingsReader<number>(),
    paused = delay<number>();
  const first = reader.load(() => paused.promise);
  expect(reader.state.kind).toBe("loading");
  await reader.load(async () => 2);
  paused.resolve(1);
  await first;
  expect(reader.state).toEqual({ kind: "ready", value: 2 });
  await reader.load(async () => {
    throw Error("offline");
  });
  expect(reader.state.kind).toBe("error");
  const obsolete = reader.load(async () => 3);
  reader.invalidate();
  await obsolete;
  expect(reader.state.kind).toBe("idle");
  let connectionId = "a";
  const models = new ModelsController(
    host({
      connectionIdentity: () => ({ connectionId }),
      workbenchRead: async () => {
        connectionId = "b";
        return { revision: "rev", data: [], definitions: [] };
      },
    }),
    target,
  );
  await fails(() => models.list());
});
test("model template identity, search, overrides, credential problems and dirty discard", async () => {
  const status = {
    definitions: [{ ...draft, id: "custom-compatible", kind: "custom" }, { id: "chatgpt-siwc" }],
    data: [
      { ...draft, id: "one", enabled: true },
      { ...draft, id: "two", enabled: false },
    ],
    effective: {
      sources: {
        "model.id": { kind: "cli" },
        "model.provider": { kind: "env" },
        other: { kind: "env" },
      },
    },
    credentialErrors: { foo: "constructor", bar: "storageLocked" },
  } as unknown as Parameters<typeof providerGroups>[0];
  const groups = providerGroups(status);
  expect(groups.enabled.length).toBe(1);
  expect(groups.disabled.length).toBe(1);
  expect(groups.overrides.length).toBe(2);
  expect(groups.templates.length).toBe(2);
  expect(groups.diagnostics[0].message).toBe(credentialProblems.checkUnavailable);
  expect(Object.keys(credentialProblems).length).toBe(8);
  expect(providerGroups(status, "TWO").enabled.length).toBe(0);
  const value = providerDraft(groups.templates[0]);
  expect(value.id).toBe(undefined);
  await fails(() => providerDraft(groups.templates[1]));
  const editor = new ProviderEditor(value, "revision");
  expect(editor.dirty).toBe(false);
  editor.addDiscovered(
    { models: ["new"], modelParameters: { new: { contextWindowTokens: 123 } } },
    ["new", "new"],
  );
  expect(editor.search("NEW")[0].parameters?.contextWindowTokens).toBe(123);
  editor.changeModel("new", "up");
  editor.changeModel("new", "toggle");
  expect(editor.draft.models[0].enabled).toBe(false);
  editor.changeModel("new", "down");
  editor.changeModel("new", "remove");
  editor.put({ id: "next" }, "first");
  await fails(() => editor.put({ id: "next" }));
  await fails(() => editor.changeModel("next", "up"));
  expect(editor.dirty).toBe(true);
  editor.discard();
  expect(editor.draft).toEqual(value);
  editor.draft.enabled = false;
  await fails(() => editor.addDiscovered({ models: ["late"] }, ["late"]));
  expect(editor.search("late").length).toBe(0);
  editor.discard();
  expect(editor.dirty).toBe(false);
  editor.credentialsChanged = true;
  expect(editor.dirty).toBe(true);
});
test("model editor bounds, capability cleanup, duplicate effort sorting and prototype injection", async () => {
  const capabilities = {
    tools: true,
    vision: false,
    reasoning: true,
    reasoningEffortOptions: ["max", "none", "max"],
  };
  const model = {
    id: " next ",
    displayName: " Next ",
    reportedContextWindowTokens: 123,
    capabilities,
    parameters: { reasoningEffort: "max", reasoningSummary: "auto", contextWindowTokens: 2000000 },
  };
  const next = editModel(model, [], "first");
  expect(next.reportedContextWindowTokens).toBe(undefined);
  expect(next.displayName).toBe("Next");
  expect(next.capabilities?.reasoningEffortOptions).toEqual(["none", "max"]);
  expect(reasoningLevels.length).toBe(7);
  expect(
    editModel({ ...model, capabilities: { ...capabilities, reasoning: false } }).parameters,
  ).toEqual({ contextWindowTokens: 2000000 });
  for (const invalid of [
    { id: " " },
    { id: "x", parameters: { contextWindowTokens: 2000001 } },
    { id: "x", parameters: { maxOutputTokens: 1.1 } },
    { id: "x", capabilities: { ...capabilities, reasoningEffortOptions: ["custom"] } },
    Object.create({ id: "foreign" }),
    JSON.parse('{"id":"x","parameters":{"__proto__":{}}}'),
  ])
    await fails(() => editModel(invalid));
});
test("provider probes validate and forward both model selectors", async () => {
  const sent: unknown[] = [];
  const client = new ModelsController(host({
    workbenchWrite: async (method: string, params: unknown, { commandId }: { commandId: string }) => {
      sent.push(params);
      return { method, commandId, admissionState: "accepted", submissionUnknown: false, receipt: { state: "connected" } };
    },
  }), target);
  const probe = { operation: "probe", id: "provider" } as const;
  await fails(() => client.command({ ...probe, model: " " }));
  await fails(() => client.command({ ...probe, modelId: " " }));
  await client.command({ ...probe, model: "first" });
  await client.command({ ...probe, modelId: "second" });
  expect(sent).toEqual([
    { ...probe, model: "first", sourceId: target.sourceId },
    { ...probe, modelId: "second", sourceId: target.sourceId },
  ]);
});
test("provider reveal delivers only the latest explicit request and never retains the value", async () => {
  const old = delay<{ apiKey: string }>();
  let count = 0;
  const client = new ModelsController(
    host({ localSettings: async () => (++count === 1 ? old.promise : { apiKey: "second" }) }),
    target,
  );
  const shown: string[] = [];
  const first = client.reveal("a", "rev", (v) => shown.push(v));
  client.hide();
  await client.reveal("b", "rev", (v) => shown.push(v));
  old.resolve({ apiKey: "old" });
  await first;
  expect(shown).toEqual(["second"]);
  expect(JSON.stringify(client).includes("second")).toBe(false);
  await fails(() => client.reveal("", "r", () => {}));
  expect(count).toBe(2);
});
test("provider UNKNOWN survives remount, rejects inherited receipts, checks original ID and never replays", async () => {
  for (const input of [
    { operation: "save", provider: draft, expectedRevision: "v", apiKey: "sensitive-fixture" },
    { operation: "remove", id: "id", expectedRevision: "v" },
    { operation: "resetStorage", expectedRevision: "v" },
  ] as const) {
    let sends = 0,
      original = "",
      checks = 0;
    const adapter = host({
      workbenchWrite: async (method: string, _: unknown, { commandId }: { commandId: string }) => {
        sends++;
        original = commandId;
        return Object.create({
          method,
          commandId,
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: { storageReset: true },
        });
      },
      readWorkbenchCommandReceipt: async (id: string, method: string) => {
        expect(id).toBe(original);
        expect(method).toBe("providers.command");
        return ++checks === 1 ? Object.create({ status: "accepted" }) : { status: "accepted" };
      },
    });
    const a = new ModelsController(adapter, target),
      b = new ModelsController(adapter, target);
    const changes: boolean[] = [];
    const off = b.subscribe(() => changes.push(!!b.pending));
    await fails(() => a.command(input));
    expect(b.pending?.sending).toBe(false);
    expect(JSON.stringify(b.pending).includes("sensitive-fixture")).toBe(false);
    await fails(() => b.command(input));
    expect(await b.check()).toBe("unknown");
    expect(await b.check()).toBe("accepted");
    off();
    expect(sends).toBe(1);
    expect(changes).toEqual([true, true, false]);
  }
});
test("definite local rejection unlocks and delayed old receipt cannot clear the next write", async () => {
  let writes = 0,
    checks = 0;
  const late = delay<{ status: string }>();
  const adapter = host({
    workbenchWrite: async () => {
      if (++writes === 1) throw { notDispatched: true };
      throw Error("lost");
    },
    readWorkbenchCommandReceipt: async () =>
      ++checks === 1 ? late.promise : { status: "rejected" },
  });
  const client = new ModelsController(adapter, target);
  const save = () => client.command({ operation: "apply", expectedRevision: "v" });
  await fails(save);
  expect(client.pending).toBe(undefined);
  await fails(save);
  const old = client.check();
  expect(await client.check()).toBe("rejected");
  await fails(save);
  late.resolve({ status: "accepted" });
  expect(await old).toBe("unknown");
  expect(client.pending?.operation).toBe("apply");
  await fails(() => client.command({ operation: "resetStorage", expectedRevision: "" }));
  expect(writes).toBe(3);
});
test("subscription pending login, scoped cancellation, blocked and unknown terminal receipts", async () => {
  const account = {
    sourceId: target.sourceId,
    generation: "g",
    owner: "nativeV1" as const,
    accountRevision: 1,
    transportRevision: 2,
    accountEpoch: 3,
    login: { loginId: "login", authUrl: "https://example.invalid" },
  };
  const ids: string[] = [];
  let code = "outcomeUnknown", message = "";
  const adapter = host({
    localSettings: async (method: string, p: { requestId: string }) => {
      if (method === "subscription.read") return account;
      if (method === "host.operation")
        return {
          operation: {
            requestId: p.requestId,
            method: "subscription.command",
            state: "blocked",
            error: { code, message },
          },
        };
      ids.push(p.requestId);
      return { method, requestId: p.requestId, state: "acceptedPending" };
    },
  });
  const a = new SubscriptionController(adapter, target);
  await a.action(await a.readAccount(), { kind: "begin" });
  const b = new SubscriptionController(adapter, target);
  await fails(() => b.action(account, { kind: "begin" }));
  await fails(() => b.action(account, { kind: "cancel", loginId: "other" }));
  await b.action(account, { kind: "cancel", loginId: "login" });
  expect(ids.length).toBe(2);
  expect(a.pending?.id).toBe(ids[0]);
  expect(a.cancellation.pending?.id).toBe(ids[1]);
  expect(await b.check()).toBe("unknown");
  code = "subscriptionUnavailable";
  message = "outcomeUnknown: credential write helper timed out (stage=read-header)";
  expect(await b.check()).toBe("unknown");
  expect(b.pending?.id).toBe(ids[0]);
  message = "";
  expect(await b.cancellation.check()).toBe("rejected");
  expect(await b.check()).toBe("rejected");
  await fails(() => b.action({ ...account, generation: "stale" }, { kind: "logout" }));
  await fails(() =>
    b.action(account, { kind: "configureNetwork", network: {}, expectedTransportRevision: 1 }),
  );
  await fails(() => b.handoff(account, "id", {}));
});
const skill = { name: "First", description: "Description", id: "one", revision: "v" };
const plugin = {
  id: "one@market",
  name: "Demo",
  installed: true,
  enabled: true,
  installedDigest: "digest",
  revision: 3,
  installedSkills: [skill],
  installedComponentSupport: {
    digest: "digest",
    compatibility: { state: "blocked", reasonCodes: ["reason"] },
  },
};
type Catalog = Parameters<typeof pluginRows>[0];
test("catalog separates trusted markets and installed rows, stale digests and MCP diagnostics", () => {
  const catalog = {
    data: [plugin, { ...plugin, id: "fork@personal", installed: false }],
    marketplaces: [
      { name: "market", sourceUrl: "https://github.com/OpenAI/plugins.git/" },
      { name: "personal", sourceUrl: "https://github.com/openai/plugins-fork" },
    ],
  } as unknown as Catalog;
  expect(pluginRows(catalog, "public", "DEMO")[0].reasons).toEqual(["reason"]);
  expect(pluginRows(catalog, "managed").length).toBe(1);
  expect(pluginRows(catalog, "personal")[0].item.id).toBe("fork@personal");
  expect(connectionLabel("constructor")).toBe(connectionLabel("unknown"));
  expect(diagnosticLabel({ class: "authRequired", serverId: "s" })).toBe("s · Sign in required");
  const states =
    "connected disconnected failed connecting disabled authRequired partial cleanupUnknown authentication startup discovery stale notApplied unknown unsupported missingMapping configuration policy".split(
      " ",
    );
  expect(new Set(states.map(connectionLabel)).size).toBe(18);
  for (const state of [...states, "needsAuth", "ready", "pendingApply"]) {
    const label = connectionLabel(state);
    expect(localizedStatus(label, "zh-CN") === label).toBe(false);
    expect(settingsCopy("en").plugins.mcpHint(label) === settingsCopy("zh-CN").plugins.mcpHint(label)).toBe(false);
  }
  expect(connectionLabel("ready")).toBe("Connected");
  expect(connectionLabel("needsAuth")).toBe("Sign in required");
  expect(connectionLabel("pendingApply")).toBe("Changes not applied");
  const connection = {
    pluginId: plugin.id,
    installedDigest: "digest",
    servers: [{ serverId: "tools", config: { transport: "stdio" }, state: "connecting" }],
    diagnostics: [],
  };
  const live = {
    data: [
      connection,
      { ...connection, installedDigest: "old" },
      { ...connection, pluginId: "test@local-mcp", state: "connected" },
    ],
  } as unknown as Parameters<typeof mcpRows>[2];
  const direct = {
    revision: 1,
    data: [{ id: "test@local-mcp", name: "test", server: { command: "run", args: ["test"] } }],
  };
  const rows = mcpRows(direct, catalog, live);
  expect(rows.length).toBe(2);
  expect(rows[0].summary).toBe("run test");
  expect(rows[0].status).toBe("Connected");
  expect(mcpRows(direct, catalog, live, "Demo")[0].status).toBe("Connecting");
});
test("typed plugin values, secrets, missing required fields, clear and undo", async () => {
  const field = (type: string, sensitive = false) => ({
    definition: { type, required: true, sensitive },
    configured: false,
  });
  const fields = new PluginFields({
    ...plugin,
    userConfiguration: {
      fields: {
        n: field("number"),
        b: field("boolean"),
        s: field("string"),
        secret: field("string", true),
      },
    },
  } as unknown as ConstructorParameters<typeof PluginFields>[0]);
  fields.set("n", 0);
  fields.set("b", false);
  fields.set("s", "value");
  expect(fields.build().missing).toEqual(["secret"]);
  fields.clear("s");
  expect(fields.build().missing).toEqual(["s", "secret"]);
  fields.clear("s", false);
  const { missing, request } = fields.build({ secret: "temporary" });
  expect(missing).toEqual([]);
  expect(request.values).toEqual({
    n: { kind: "number", value: 0 },
    b: { kind: "boolean", value: false },
    s: { kind: "string", value: "value" },
  });
  expect(request.expectedRevision).toBe(3);
  expect(request.expectedDigest).toBe("digest");
  expect(fields.build().request.secrets).toBe(undefined);
  await fails(() => fields.set("secret", "hidden"));
  await fails(() => fields.set("n", NaN));
  await fails(() => fields.set("n", "1"));
  await fails(() => fields.clear("constructor"));
  await fails(() => fields.build({ s: "wrong" }));
  fields.clear("secret");
  await fails(() => fields.build({ secret: "conflict" }));
});
test("pluginSubmission only accepts the original method and requestId after remount", async () => {
  let writes = 0,
    id = "",
    reads = 0;
  const adapter = host({
    settingsDesktop: async (_: string, cmd: string, r: Record<string, string>) => {
      expect(cmd).toBe("manage");
      if (r.operation !== "pluginSubmission") {
        writes++;
        id = r.requestId;
        throw Error("lost");
      }
      expect(r.mutation).toBe("pluginAuthConfigure");
      expect(r.requestId).toBe(id);
      expect(r.projectId).toBe(target.projectId);
      reads++;
      return {
        confirmed: true,
        status: "completed",
        accepted: true,
        result: { pluginId: plugin.id, serverId: "s", state: "configured" },
        operation: {
          method: reads === 1 ? "wrong" : "areal/plugin/auth/configure",
          requestId: reads === 2 ? "wrong" : id,
        },
      };
    },
  });
  const a = new PluginController(adapter, target),
    b = new PluginController(adapter, { ...target, projectId: "other" });
  const input = {
    operation: "pluginAuthCredential" as const,
    id: plugin.id,
    server: "s",
    configuration: {},
    credentials: { apiKey: "transient" },
    expectedDigest: "digest",
  };
  await fails(() => a.manage(input));
  expect(JSON.stringify(b.pending).includes("transient")).toBe(false);
  await fails(() => b.manage(input));
  expect(await b.check()).toBe("unknown");
  expect(await b.check()).toBe("unknown");
  expect(await b.check()).toBe("accepted");
  expect(writes).toBe(1);
});
test("plugin controls reject malformed digests, ZIP paths and unsupported operations before dispatch", async () => {
  let sends = 0;
  const p = new PluginController(
    host({
      settingsDesktop: async () => {
        sends++;
      },
      workbenchWrite: async () => {
        sends++;
      },
    }),
    target,
  );
  await fails(() =>
    p.manage({ operation: "pluginArchiveImport", path: "../file.zip", expectedRevision: 1 }),
  );
  await fails(() =>
    p.manage({
      operation: "pluginComponentConfigure",
      component: { kind: "skill", id: "a" },
      id: "id",
      expectedRevision: 1,
      expectedDigest: "",
      enabled: true,
    }),
  );
  await fails(() =>
    p.manage({ operation: "pluginConnection", connect: true, id: "x", expectedDigest: " " }),
  );
  await fails(() =>
    p.manage({
      operation: "pluginHooksConfigure",
      id: "x",
      enabled: true,
      trusted: true,
      expectedDigest: "d",
      definitionDigest: "",
    }),
  );
  await fails(() => p.manage({ operation: "constructor" } as never));
  await fails(() =>
    p.store(
      { operation: "marketplaceAddGit", url: "https://example.invalid", sparsePaths: ["x/../y"] },
      2,
    ),
  );
  await fails(() =>
    p.store({ operation: "pluginInstall", id: "x", source: "/tmp", expectedDigest: "" }, 1),
  );
  await fails(() => p.store({ operation: "pluginUninstall", id: "one" }, -1));
  expect(sends).toBe(0);
  expect(p.pending).toBe(undefined);
});
test("plugin management binds the active project and supplies a fresh ID for journaled commands", async () => {
  const seen: string[] = [];
  const p = new PluginController(
    host({
      settingsDesktop: async (_: string, cmd: string, r: Record<string, string>) => {
        expect(cmd).toBe("manage");
        expect(r.projectId).toBe(target.projectId);
        if (r.operation === "pluginAuth") {
          expect(r.requestId).toBe(undefined);
          return null;
        }
        seen.push(r.requestId);
        switch (r.operation) {
          case "pluginHooksConfigure":
            return {
              id: r.id,
              installedDigest: r.expectedDigest,
              definitionDigest: r.definitionDigest,
              enabled: r.enabled,
              trusted: true,
              allowReadOnlyCommands: false,
            };
          case "pluginSetup":
            return { requestId: r.requestId, thread: { id: "thread" }, turn: { id: "turn" } };
          case "pluginArchiveImport":
            return plugin;
          default:
            return { data: [] };
        }
      },
    }),
    target,
  );
  const base = { id: "one", expectedDigest: "d" };
  await p.manage({
    operation: "pluginHooksConfigure",
    ...base,
    enabled: true,
    trusted: true,
    definitionDigest: "def",
  });
  await p.manage({ operation: "pluginSetup", id: "one" });
  await p.manage({ operation: "pluginArchiveImport", path: "/fixture.zip", expectedRevision: 1 });
  await p.manage({ operation: "pluginConnection", ...base, connect: false });
  await p.manage({ operation: "pluginAuth", authOperation: "status", server: "s", id: "one" });
  expect(new Set(seen).size).toBe(4);
  expect(seen.every(Boolean)).toBe(true);
});
test("MCP JSON preserves form details and rejects raw credentials, mixed transports and invalid bounds", async () => {
  for (const form of [
    {
      command: "node",
      cwd: "/tmp",
      args: ["a b", ""],
      env_vars: ["PATH", { name: "CUSTOM", source: "local" as const }],
      startup_timeout_ms: 125,
      tool_timeout_sec: 1.75,
    },
    {
      url: "https://example.invalid:3000/abc",
      bearer_token_env_var: "TOKEN",
      env_http_headers: { "X-Test": "TEST" },
    },
  ])
    expect(mcpConfig(mcpJson(form))).toEqual(form);
  for (const data of [
    [],
    { url: "https://x", command: "a" },
    { command: "a", env: {} },
    { command: "a", args: [null] },
    { command: "a", env_vars: ["NOT VAR"] },
    { command: "a", env_vars: Array(65).fill("VAR") },
    { url: "https://x:99999" },
    { url: "file:///tmp" },
    { url: "https://u:p@x" },
    { url: "https://x", oauth: { client_secret: "inline" } },
    { command: "a", startup_timeout_ms: 1, startup_timeout_sec: 2 },
    { command: "a", tool_timeout_sec: 0 },
    '{"command":"a","__proto__":{}}',
    Object.create({ command: "a" }),
  ])
    await fails(() => mcpConfig(data));
  for (const name of ["", "bad/path", "__proto__", "a".repeat(33)])
    await fails(() => mcpName(name));
});
test("zero-thread user/project CRUD uses the resources wire, guards stale revisions and never reissues an uncertain save", async () => {
  const requests: Record<string, unknown>[] = [];
  const adapter = host({
    settingsDesktop: async (source: string, cmd: string, r: Record<string, unknown>) => {
      expect(source).toBe(r.scope === "user" ? "another" : target.sourceId);
      expect(cmd).toBe("resources");
      requests.push(r);
      switch (r.operation) {
        case "skills":
          return { revision: 1, data: [], customDeployment: false };
        case "skillRead":
          return { content: "body", truncated: false };
        case "skillSave":
          return { revision: 2, warning: null };
        default:
          return { revision: 5, warning: null };
      }
    },
  });
  const a = new SkillsController(adapter, target);
  expect(standaloneCapabilities).toEqual({
    create: true,
    toggle: true,
    edit: false,
    remove: false,
  });
  const revision = (await a.list("project")).revision;
  await a.save("project", revision, { id: "one", content: "first" });
  expect(await a.body("project", "one")).toBe("body");
  await fails(() => a.toggle("project", 2, "one", false));
  const b = new SkillsController(adapter, target);
  expect(await b.check()).toBe("unknown");
  await fails(() => b.toggle("project", 2, "one", false));
  // b.check() 真实向 Host 发起了 resources/skills 状态查询（共 5 次，未重发 skillToggle）
  expect(requests.length).toBe(5);
  expect(requests[4].operation).toBe("skills");
  expect(
    requests.every((r) => r.projectId === "project" && !("threadId" in r) &&
      (r.operation === "skillToggle" || r.operation === "skillSave" ? typeof r.requestId === "string" : !("requestId" in r)) &&
      (r.operation !== "skills" || r.includeDefaultSelection === true)),
  ).toBe(true);
  const noProject = new SkillsController(adapter, { sourceId: "another" });
  await fails(() => noProject.list("project"));
  await noProject.list("user");
  expect(requests[5].projectId).toBe(undefined);
  for (const id of ["../a", ".x", "openai-skill-creator", "constructor"])
    await fails(() => noProject.save("user", 0, { id, content: "body" }));
  await fails(() => noProject.save("user", 0, { id: "one", content: "字".repeat(44000) }));
  await fails(() =>
    noProject.save("user", 0, { id: "one", name: "字".repeat(90), content: "body" }),
  );
  expect(requests.length).toBe(6);
});
test("skill reader reassembles split UTF-8, bounds pages and rejects path traversal, stale revision and invalid base64", async () => {
  const scope = { agentProfile: { id: "profile", revision: "version" } };
  const offsets: number[] = [];
  let invalid: Record<string, unknown> = {};
  const client = new SkillsController(
    host({
      workbenchRead: async (_: string, r: { offset: number; resource: string }) => {
        offsets.push(r.offset);
        return {
          ...skill,
          resource: r.resource,
          dataBase64: r.offset ? "rQ==" : "5Lg=",
          nextOffset: r.offset ? 3 : 2,
          sizeBytes: 3,
          eof: !!r.offset,
          text: null,
          ...invalid,
        };
      },
    }),
    target,
  );
  expect(Array.from(await client.readFile(scope, skill, "notes.txt"))).toEqual([228, 184, 173]);
  expect(offsets).toEqual([0, 2]);
  for (const path of ["/root", "a/../b", "./a", "a\\b", "a//b"])
    await fails(() => client.page(scope, skill, path));
  await fails(() => client.page(scope, skill, "SKILL.md", 0, 8193));
  await fails(() => client.page(scope, skill, "SKILL.md", -1));
  expect(offsets.length).toBe(2);
  for (const bad of [
    { revision: "changed" },
    { sizeBytes: 262145 },
    { eof: true },
    { nextOffset: 0, dataBase64: "" },
    { dataBase64: "AA=A" },
    { resource: "wrong" },
    { nextOffset: 1 },
  ]) {
    invalid = bad;
    await fails(() => client.page(scope, skill));
  }
});
test("four skill domains, override badges, disabled components, path errors and draft readiness fencing", async () => {
  const enabled = { ...skill, enabled: true };
  const rows = skillRows({
    projectId: "project",
    user: {
      data: [
        { ...enabled, scope: "user", overridden: true },
        {
          scope: "user",
          name: "Broken",
          id: "broken",
          enabled: false,
          error: "skill reference escapes its root",
        },
      ],
    },
    project: { data: [{ ...enabled, scope: "project" }] },
    plugins: {
      data: [
        {
          ...plugin,
          installedComponentSupport: null,
          componentChoices: { disabledSkills: ["one"] },
        },
      ],
    },
    task: { data: [{ ...skill, available: true }] },
  } as unknown as Parameters<typeof skillRows>[0]);
  expect(rows.map((r) => r.scope)).toEqual(["user", "user", "project", "plugin", "task"]);
  expect(rows[1].error?.includes("trusted")).toBe(true);
  expect(rows[3].enabled).toBe(false);
  let ready = false;
  const client = new SkillsController(
    host({
      workbenchRead: async () => ({ ...plugin, installedComponentSupport: null }),
      settingsDesktop: async () => ({ available: ready }),
    }),
    target,
  );
  const bind = (index: number) => client.binding(rows[index], "Source", "Use skill");
  await fails(() => bind(0));
  await fails(() => bind(1));
  await fails(() => bind(3));
  expect((await bind(2)).standalone?.projectId).toBe("project");
  expect((await bind(4)).skill.id).toBe("one");
  rows[3].enabled = true;
  await fails(() => bind(3));
  ready = true;
  expect((await bind(3)).skill.revision).toBe("v");
  rows[3].digest = "old";
  await fails(() => bind(3));
  rows[2].projectId = "other";
  await fails(() => bind(2));
});
test("skill pagination snapshots mutable selection and rejects a foreign plugin with the same digest", async () => {
  const reference = { id: "one", revision: "rev" };
  const context = { agentProfile: { id: "profile", revision: "v" } };
  const calls: string[] = [];
  const adapter = host({
    workbenchRead: async (
      _: string,
      r: { operation: string; agentProfile: { id: string }; skill: { id: string }; offset: number },
    ) => {
      if (r.operation === "plugin")
        return { ...plugin, id: "another", installedComponentSupport: null };
      calls.push(r.skill.id + "/" + r.agentProfile.id);
      reference.id = "changed";
      context.agentProfile.id = "other";
      return {
        id: "one",
        revision: "rev",
        resource: "SKILL.md",
        sizeBytes: 2,
        nextOffset: r.offset + 1,
        dataBase64: "YQ==",
        text: "a",
        eof: r.offset === 1,
      };
    },
    settingsDesktop: async () => ({ available: true }),
  });
  const client = new SkillsController(adapter, target);
  await client.readFile(context, reference);
  expect(calls).toEqual(["one/profile", "one/profile"]);
  await fails(() =>
    client.binding(
      {
        ...skill,
        enabled: true,
        scope: "plugin",
        projectId: "project",
        pluginId: plugin.id,
        digest: "digest",
      },
      "source",
      "message",
    ),
  );
});

function uncertainSkillSave() {
  const row = { scope: "project", id: "alpha", name: "alpha", description: "", enabled: true };
  let writes = 0;
  let read: "ok" | "failed" | "truncated" = "ok";
  const adapter = host({
    settingsDesktop: async (_source: string, _cmd: string, req: Record<string, unknown>) => {
      if (req.operation === "skillSave") {
        writes++;
        // 修订冲突可能映射为 CORE_UNAVAILABLE，desktop.command 没有 submissionUnknown。
        throw Object.assign(new Error("CORE_UNAVAILABLE"), {
          rpcError: true,
          method: "desktop.command",
          code: "CORE_UNAVAILABLE",
        });
      }
      if (req.operation === "skills") return { revision: 5, data: [row], customDeployment: false };
      if (req.operation !== "skillRead" || read === "failed") throw Error("read failed");
      return {
        content: `---\nname: ${row.name}\ndescription: '${row.description}'\n---\nshared template\n`,
        truncated: read === "truncated",
      };
    },
  });
  return {
    row,
    writes: () => writes,
    setRead: (mode: typeof read) => {
      read = mode;
    },
    controller: () => new SkillsController(adapter, target),
  };
}

for (const field of ["name", "description"] as const) {
  test("R3 skillSave CORE_UNAVAILABLE keeps the original lock for a conflicting " + field, async () => {
    const f = uncertainSkillSave();
    const draft = { id: "alpha", content: "shared template" };
    await fails(() => f.controller().save("project", 4, draft));
    const remount = f.controller();
    const id = remount.pending?.id;
    expect(remount.pending?.operation).toBe("skillSave");
    const proof = remount.pending?.reconcile;
    if (proof?.kind !== "skillSave") throw Error("Missing skill save evidence");
    for (const digest of [proof.bodySha256, proof.nameSha256, proof.descriptionSha256]) {
      expect(/^[a-f0-9]{64}$/.test(digest)).toBe(true);
    }
    f.row[field] = "other client";
    expect(await remount.check()).toBe("unknown");
    expect(remount.pending?.checkNote).toContain("does not match");
    await fails(() => remount.save("project", 4, draft));
    expect(remount.pending?.id).toBe(id);
    expect(f.writes()).toBe(1);
    f.row[field] = field === "name" ? "alpha" : "";
    expect(await remount.check()).toBe("accepted");
    expect(remount.pending).toBe(undefined);
  });
}

test("R3 failed or incomplete skill rereads keep UNKNOWN without reporting a conflict", async () => {
  const f = uncertainSkillSave();
  const client = f.controller();
  await fails(() =>
    client.save("project", 4, {
      id: "alpha",
      name: "  ",
      description: "",
      content: "shared template",
    }),
  );
  for (const mode of ["failed", "truncated"] as const) {
    f.setRead(mode);
    expect(await client.check()).toBe("unknown");
    expect(client.pending?.checkNote).toContain("Could not read");
    expect(client.pending?.checkNote).not.toContain("does not match");
  }
  f.setRead("ok");
  f.row.description = " ";
  expect(await client.check()).toBe("unknown");
  expect(client.pending?.checkNote).toContain("does not match");
  f.row.description = "";
  expect(await client.check()).toBe("accepted");
  expect(f.writes()).toBe(1);
});

test("R1 [P1-5] & R2 [P1-2]: resources write and pluginAuth UNKNOWN locks reconcile by SHA-256 content digest, block duplicate IDs locally, and handle real Host desktop.command error shapes", async () => {
  // 1. resources/skillSave UNKNOWN -> check queries resources/skills + skillRead and verifies SHA-256 content digest
  const skillCalls: Array<{ cmd: string; req: Record<string, unknown> }> = [];
  let skillsRevision = 4;
  let savedSkillPresent = false;
  let savedSkillName = "Alpha";
  let savedSkillContent = "---\nname: Alpha\ndescription: ''\n---\nmy-unique-skill-body\n";
  let saveErrorMode: "realHostCommandFailed" | "timeoutUncertain" | "socketEof" =
    "realHostCommandFailed";
  const skillHost = host({
    settingsDesktop: async (_s: string, cmd: string, req: Record<string, unknown>) => {
      skillCalls.push({ cmd, req });
      if (req.operation === "skillSave") {
        if (saveErrorMode === "realHostCommandFailed") {
          // 单独检查确定拒绝码，不代表修订冲突的错误形状。
          throw Object.assign(new Error("COMMAND_FAILED"), {
            rpcError: true,
            method: "desktop.command",
            code: "COMMAND_FAILED",
          });
        }
        if (saveErrorMode === "timeoutUncertain") {
          throw Object.assign(new Error("CORE_CONNECTION_TIMEOUT"), {
            rpcError: true,
            method: "desktop.command",
            code: "CORE_CONNECTION_TIMEOUT",
          });
        }
        // 模拟写后传输断连（无 rpcError）
        throw new Error("socket_eof_after_send");
      }
      if (req.operation === "skills") {
        return {
          revision: skillsRevision,
          customDeployment: false,
          data: savedSkillPresent
            ? [{ scope: "project", id: "alpha", name: savedSkillName, description: "", enabled: true }]
            : [{ scope: "project", id: "existing-id", name: "Existing", enabled: true }],
        };
      }
      if (req.operation === "skillRead") {
        return {
          content: savedSkillContent,
          truncated: false,
        };
      }
      return {};
    },
  });
  const sCtrl = new SkillsController(skillHost, target);

  // (a) list() 登记已知重名 ID，再次 save 同 ID 在本地拦截（notDispatched=true、0 派发、不锁）
  await sCtrl.list("project");
  const countBeforeDup = skillCalls.length;
  let dupErr: unknown;
  try {
    await sCtrl.save("project", 4, { id: "existing-id", content: "duplicate body" });
  } catch (err) {
    dupErr = err;
  }
  expect((dupErr as { notDispatched?: boolean })?.notDispatched).toBe(true);
  expect(skillCalls.length).toBe(countBeforeDup);
  expect(sCtrl.pending).toBe(undefined);

  // (b) 真实 Host desktop.command 确定拒绝（COMMAND_FAILED，不带 submissionUnknown=false）不滞留锁
  saveErrorMode = "realHostCommandFailed";
  await fails(() => sCtrl.save("project", 4, { id: "alpha", name: "Alpha", content: "my-unique-skill-body" }));
  expect(sCtrl.pending).toBe(undefined);

  // 不确定超时错误码（CORE_CONNECTION_TIMEOUT）保留 UNKNOWN 锁
  saveErrorMode = "timeoutUncertain";
  await fails(() => sCtrl.save("project", 4, { id: "alpha", name: "Alpha", content: "my-unique-skill-body" }));
  expect(sCtrl.pending?.operation).toBe("skillSave");
  // 锁中绝不保留明文正文
  expect(JSON.stringify(sCtrl.pending)).not.toContain("my-unique-skill-body");

  // (c) 并发客户端写入同 ID 不同正文且 revision+1 -> check() 核对内容摘要失败，绝不误判 accepted！
  skillsRevision = 5;
  savedSkillPresent = true;
  savedSkillContent = "---\nname: Alpha\ndescription: ''\n---\nCONCURRENT_OTHER_CLIENT_CONTENT\n";
  const concurrentCheck = await sCtrl.check();
  expect(concurrentCheck).toBe("unknown");
  expect(sCtrl.pending?.operation).toBe("skillSave");
  expect(sCtrl.pending?.checkNote).toContain("does not match");

  // (d) 当实际正文与原保存内容 SHA-256 摘要一致 -> check() 确认 accepted 并解锁！
  savedSkillContent = "---\nname: Alpha\ndescription: ''\n---\nmy-unique-skill-body\n";
  const matchingCheck = await sCtrl.check();
  expect(matchingCheck).toBe("accepted");
  expect(sCtrl.pending).toBe(undefined);

  // (e) 传输断连同样进入 UNKNOWN -> 修订未变时保留锁，修订+内容一致时解锁
  saveErrorMode = "socketEof";
  skillsRevision = 6;
  savedSkillPresent = false;
  await fails(() => sCtrl.save("project", 6, { id: "alpha", name: "Alpha", content: "my-unique-skill-body" }));
  expect(sCtrl.pending?.operation).toBe("skillSave");
  expect(await sCtrl.check()).toBe("unknown");
  expect(sCtrl.pending?.operation).toBe("skillSave");
  skillsRevision = 7;
  savedSkillPresent = true;
  expect(await sCtrl.check()).toBe("accepted");
  expect(sCtrl.pending).toBe(undefined);

  // 2. pluginAuth start UNKNOWN -> check() queries pluginAuth status -> settles accepted/rejected
  const authCalls: Array<Record<string, unknown>> = [];
  let authStatusResp: Record<string, unknown> | null = null;
  const authHost = host({
    settingsDesktop: async (_s: string, _cmd: string, req: Record<string, unknown>) => {
      authCalls.push(req);
      if (req.operation === "pluginAuth" && req.authOperation === "start") {
        throw new Error("socket_eof_after_send");
      }
      if (req.operation === "pluginAuth" && req.authOperation === "status") {
        return authStatusResp;
      }
      return {};
    },
  });
  const pCtrl = new PluginController(authHost, target);
  await fails(() =>
    pCtrl.manage({ operation: "pluginAuth", id: "p@m", server: "srv-1", authOperation: "start" }),
  );
  expect(pCtrl.pending?.operation).toBe("pluginAuth");
  // No active status yet -> still unknown, lock kept, status query WAS dispatched
  expect(await pCtrl.check()).toBe("unknown");
  expect(authCalls.some((r) => r.operation === "pluginAuth" && r.authOperation === "status")).toBe(
    true,
  );
  // Status transitions to pending -> confirmed accepted & unlocked
  authStatusResp = { status: "pending", authorizationUrl: "https://example.invalid/oauth" };
  expect(await pCtrl.check()).toBe("accepted");
  expect(pCtrl.pending).toBe(undefined);
});

test("R1 [P2-3]: settingsDesktop rejects unknown commands and mismatched command/operation pairs locally with zero dispatches", async () => {
  const writes: string[] = [];
  let incomingResolve: ((frame: string) => void) | null = null;
  const inbox: string[] = [];
  const pushFrame = (frame: Record<string, unknown>) => {
    const raw = JSON.stringify({ version: 1, ...frame });
    if (incomingResolve) {
      const r = incomingResolve;
      incomingResolve = null;
      r(raw);
    } else {
      inbox.push(raw);
    }
  };
  const adapter = createOrdinaryHostWsAdapter(
    async () => ({
      origin: "http://127.0.0.1:41909",
      websocketUrl: "ws://127.0.0.1:41909/host/socket",
      hostId: "host-p23",
      generation: "gen-p23",
      ticket: "a".repeat(64),
      principal: "local-desktop",
    }),
    async () => ({
      async write(raw: string) {
        writes.push(raw);
        const msg = JSON.parse(raw) as { id?: string; method?: string };
        if (msg.method === "hello") {
          pushFrame({
            id: msg.id,
            result: {
              version: 1,
              transport: "loopback",
              connectionId: "conn-p23",
              hostId: "host-p23",
              generation: "gen-p23",
              gatewayGeneration: "gen-p23",
              scopes: ["observe", "read", "submit", "manage"],
              methods: ["session.open", "shell.subscribe", "desktop.command"],
              negotiatedCapabilities: [
                "gui-read-v1",
                "gui-write-v1",
                "sessionOpenAutoV1",
                "conversationTextAppendV1",
              ],
              writeMethods: ["desktop.command"],
            },
          });
        } else if (msg.method === "shell.subscribe") {
          pushFrame({
            id: msg.id,
            result: {
              connectionId: "conn-p23",
              gatewayGeneration: "gen-p23",
              subscriptionId: "sub-p23",
              sequence: 1,
              snapshot: { projects: [], navigation: [{ sourceId: "src-1", state: "available" }] },
            },
          });
        }
      },
      async read() {
        if (inbox.length > 0) return inbox.shift()!;
        return await new Promise<string>((resolve) => {
          incomingResolve = resolve;
        });
      },
      async close() {},
    }),
  );
  await adapter.subscribeShell(() => {});
  expect(adapter.authority?.()?.nativeDesktop).toBe(false);
  const before = writes.length;

  const badPairs: Array<[string, Record<string, unknown>]> = [
    ["projectless", { operation: "pluginAuth" }],
    ["unknownCommand", { operation: "pluginConnection" }],
    ["__proto__", { operation: "pluginSetup" }],
    ["resources", { operation: "pluginAuth" }],
    ["manage", { operation: "skills" }],
  ];
  for (const [cmd, req] of badPairs) {
    let caught: unknown;
    try {
      await adapter.settingsDesktop!("src-1", cmd as "resources" | "manage", req, "conn-p23");
    } catch (e) {
      caught = e;
    }
    expect(Boolean(caught)).toBe(true);
    expect((caught as { notDispatched?: unknown }).notDispatched).toBe(true);
  }
  expect(writes.length).toBe(before);
  adapter.close();
});

test("plugin reads recover transient stop admission only on the original connection", async () => {
  for (const reconnect of [false, true]) {
    let calls = 0;
    let connectionId = "first";
    const controller = new PluginController(host({
      connectionIdentity: () => ({ connectionId, generation: "g" }),
      workbenchRead: async (method: string, params: Record<string, string>) => {
        expect(method).toBe("plugins.read");
        expect(params.projectId).toBe(target.projectId);
        if (++calls === 1) {
          if (reconnect) connectionId = "second";
          throw Error("stopInProgress");
        }
        return { revision: 1, data: [], marketplaces: [] };
      },
    }), target);
    if (reconnect) await fails(() => controller.catalog());
    else expect((await controller.catalog()).revision).toBe(1);
    expect(calls).toBe(reconnect ? 1 : 2);
  }
});

test("plugin read failures retain the requested scope", async () => {
  for (const code of ["COMMAND_FAILED", "FORBIDDEN"]) {
    const calls: unknown[] = [];
    const ctrl = new PluginController(host({
      workbenchRead: async (method: string, params: Record<string, string>) => {
        expect(method).toBe("plugins.read");
        expect(params.operation).toBe("plugins");
        calls.push(params.projectId);
        if (params.projectId) throw Error(code);
        return { revision: 2, data: [], marketplaces: [] };
      },
    }), target);
    await fails(() => ctrl.catalogView());
    expect(calls).toEqual([target.projectId]);
  }
});

test("providers.command receipt check tolerates string revision from local command.read", async () => {
  const adapter = host({
    workbenchWrite: async () => {
      throw Object.assign(Error("lost ack"), { submissionUnknown: true });
    },
    readWorkbenchCommandReceipt: async () => ({
      status: "accepted" as const,
      receipt: { revision: "prov-rev-42", data: [], definitions: [] },
    }),
  });
  const models = new ModelsController(adapter, target);
  await fails(() => models.command({ operation: "remove", id: "custom-1", expectedRevision: "prov-rev-41" }));
  expect(models.pending?.method).toBe("providers.command");
  expect(await models.check()).toBe("accepted");
  expect(models.pending).toBe(undefined);
});

test("direct MCP reads and writes use the same project and confirm the reloaded revision", async () => {
  const row = { name: "docs", id: "docs@local-mcp", server: { command: "docs" } };
  const seen: unknown[] = [];
  let revision = 0;
  const ctrl = new PluginController(host({
    workbenchRead: async (_: string, params: Record<string, unknown>) => {
      seen.push(params.projectId);
      return { revision, data: revision === 1 ? [row] : [] };
    },
    workbenchWrite: async (method: string, params: Record<string, unknown>, { commandId }: { commandId: string }) => {
      seen.push(params.projectId);
      return { commandId, method, admissionState: "accepted", submissionUnknown: false,
        receipt: { id: row.id, revision: ++revision, data: [], marketplaces: [] } };
    },
  }), target);
  const before = await ctrl.direct();
  const save = { operation: "mcpSave" as const, name: row.name, server: row.server };
  const remove = { operation: "mcpRemove" as const, name: row.name };
  await ctrl.store(save, before.revision);
  await ctrl.store(remove, revision);
  expect(seen).toEqual(Array(3).fill(target.projectId));
  seen.length = revision = 0;
  const gate = delay<void>(), reading = delay<void>();
  let confirmed = false;
  const pending = ctrl.changeMcp(save, before.revision, async () => {
    reading.resolve();
    await gate.promise;
    return ctrl.direct();
  }).then(() => { confirmed = true; });
  await reading.promise;
  expect(confirmed).toBe(false);
  gate.resolve();
  await pending;
  await ctrl.changeMcp(remove, revision, () => ctrl.direct());
  expect(seen).toEqual(Array(4).fill(target.projectId));
  await fails(() => ctrl.changeMcp(save, revision, () => ctrl.direct()));
  await fails(() => ctrl.changeMcp(remove, revision, async () => null));
  await fails(() => ctrl.changeMcp(save, revision, async () => ({ revision: 1, data: [row] })));
});

test("provider application requires a matching target and saved revision", () => {
  const project = { projectId: "other", root: "/other", connected: true, error: null, applied: true,
    application: { kind: "applied" as const, revision: "r" } };
  const status = { projects: [project], revision: "r", pendingApply: false };
  expect(providerApplyNotice({ ...status, projects: [] })).toEqual({ tone: "success", message: "Provider saved." });
  expect(providerApplyNotice(status, "other").tone).toBe("success");
  expect(providerApplyNotice(status, "project").tone).toBe("warning");
  expect(providerApplyNotice({ ...status, revision: "next" }, "other").tone).toBe("warning");
  expect(providerApplyNotice({ ...status, pendingApply: true }, "project").message).toContain("pending");
  for (const kind of ["saved", "unknown"] as const) {
    const projects = [{ ...project, applied: false, application: { kind, revision: "r" } }];
    expect(providerApplyNotice({ ...status, projects }, "other").tone).toBe("warning");
  }
});

test("provider CRUD supports detectLocal, importLocalSource, Azure fields, keyless detection, and duplicate instances", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const ctrl = new ModelsController(
    host({
      workbenchRead: async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        return {
          revision: "prov-rev-1",
          data: [],
          definitions: [],
          localSources: [
            { providerId: "ollama", source: "server" },
            { providerId: "deepseek", envVar: "DEEPSEEK_API_KEY" },
          ],
        };
      },
      workbenchWrite: async (method: string, params: Record<string, unknown>, { commandId }: { commandId: string }) => {
        calls.push({ method, params });
        return {
          method,
          commandId,
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: { revision: "prov-rev-2", data: [], definitions: [] },
        };
      },
    }),
    target,
  );
  const detected = await ctrl.detectLocal();
  expect(detected.localSources?.length).toBe(2);
  expect(calls[0]).toEqual({
    method: "providers.read",
    params: { operation: "detectLocal", sourceId: target.sourceId },
  });

  await ctrl.command({
    operation: "importLocalSource",
    expectedRevision: "prov-rev-1",
    localSource: "DEEPSEEK_API_KEY",
  });
  expect(calls[1].params).toEqual({
    operation: "importLocalSource",
    expectedRevision: "prov-rev-1",
    localSource: "DEEPSEEK_API_KEY",
    sourceId: target.sourceId,
  });

  const azureDraft = providerDraft({
    id: "azure-openai",
    name: "Azure OpenAI",
    kind: "api",
    baseUrl: "https://demo.openai.azure.com/openai/deployments/gpt4",
    protocol: "chatCompletions",
    billing: "api",
    icon: null,
    protocols: ["chatCompletions", "responses"],
    authMethods: ["apiKey"],
    models: [{ id: "gpt-4o-mini", enabled: true }],
    configurationSchema: {},
    discovery: { strategy: "models", path: "/models", shape: "data" },
    capabilityDefaults: { stream: true, tools: true, usage: true },
    regions: [],
    apiKeyHeader: "api-key",
    apiVersion: "2024-08-01-preview",
  });
  expect(azureDraft.apiKeyHeader).toBe("api-key");
  expect(azureDraft.apiVersion).toBe("2024-08-01-preview");

  expect(isKeylessDefinition({ keyless: true, authMethods: ["none"] })).toBe(true);
  expect(isKeylessDefinition({ authMethods: ["none"] })).toBe(true);
  expect(isKeylessDefinition({ authMethods: ["apiKey"] })).toBe(false);

  const cloned = duplicateProviderDraft(
    {
      id: "openai-api",
      name: "OpenAI",
      endpoint: "https://api.openai.com/v1",
      baseUrl: "https://api.openai.com/v1",
      protocol: "responses",
      enabled: true,
      parameters: { maxOutputTokens: 4096 },
      models: [{ id: "gpt-5.4", enabled: true, parameters: {} }],
      connection: {
        definitionId: "openai-api",
        connectionId: "conn-1",
        billing: "api",
        authentication: "apiKey",
        credentialSource: "stored",
        region: null,
        discovery: { strategy: "models", path: "/models", shape: "data" },
        capabilityDefaults: { stream: true, tools: true, usage: true },
      },
    },
    ["OpenAI", "OpenAI (2)"],
  );
  expect(cloned.id).toBe(undefined);
  expect(cloned.name).toBe("OpenAI (3)");
  expect(cloned.parameters?.maxOutputTokens).toBe(4096);
  expect(cloned.models.length).toBe(1);
});

test("[P1-1] provider CRUD enforces 64 total persisted model rows regardless of enabled state", async () => {
  const models64 = Array.from({ length: 64 }, (_, i) => ({
    id: `m-${i + 1}`,
    enabled: i < 6,
  }));
  const models65 = [...models64, { id: "m-65", enabled: false }];
  const editor = new ProviderEditor(
    { name: "CapTest", protocol: "chatCompletions", baseUrl: "https://example.invalid/v1", models: models64 },
    "rev-1",
  );
  await fails(() => editor.put({ id: "m-65", enabled: false }));
  // Editing an existing persisted model at capacity 64 still succeeds.
  editor.put({ id: "m-1", displayName: "Edited", enabled: true }, "m-1");
  expect(editor.draft.models.length).toBe(64);

  const writes: number[] = [];
  const ctrl = new ModelsController(
    host({
      workbenchWrite: async (method: string, params: Record<string, unknown>, { commandId }: { commandId: string }) => {
        const provider = params.provider as { models: unknown[] };
        writes.push(provider.models.length);
        return {
          method,
          commandId,
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: { revision: "rev-2", data: [], definitions: [] },
        };
      },
    }),
    target,
  );
  await fails(() =>
    ctrl.command({
      operation: "save",
      expectedRevision: "rev-1",
      authentication: "none",
      provider: {
        name: "CapTest",
        protocol: "chatCompletions",
        baseUrl: "https://example.invalid/v1",
        models: models65,
      },
    }),
  );
  expect(writes).toEqual([]);
  await ctrl.command({
    operation: "save",
    expectedRevision: "rev-1",
    authentication: "none",
    provider: {
      name: "CapTest",
      protocol: "chatCompletions",
      baseUrl: "https://example.invalid/v1",
      models: models64,
    },
  });
  expect(writes).toEqual([64]);
});
