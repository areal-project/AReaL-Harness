import { expect, test } from "nsh/test";
import {
  createAppearanceController,
  createGeneralController,
  createLabsController,
  createSessionController,
  createHooksController,
  createCloudController,
  createMobileController,
  createDiagnosticsController,
  createBrowserController,
  createWorktreeController,
  createTrajectoryController,
  createUsageController,
  createSnapShotsController,
  settingsPreviewHook,
  settingsPreviewCapture,
  settingsPreviewSession,
  settingsPreviewEnvironment,
  validateSessionDraft,
  validateHooks,
  parseSettingsTheme,
  checkSnapShotShortcut,
  type SettingsContext,
} from "../features/settings/controls";
import { settingsRoute, type SettingsCall, type Fields } from "../features/settings/controls/wire";

function fixture(
  name: string,
  send: (call: SettingsCall) => Promise<unknown> = async () => {
    throw Error("Unexpected request");
  },
) {
  const target = {
    hostId: name,
    generation: "one",
    connectionId: "a",
    sourceId: "src",
    projectId: "p",
    aliasProjectId: "alias",
    threadId: "thread",
    serviceGeneration: "service",
  };
  const stored = new Map<string, string>();
  const ctx: SettingsContext = {
    target,
    host: { connectionIdentity: () => target, settingsRequest: (_, call) => send(call) },
    storage: {
      async getItem(k) {
        return stored.get(k);
      },
      async setItem(k, v) {
        stored.set(k, v);
      },
    },
  };
  return ctx;
}
const accepted = (call: SettingsCall, receipt: Fields) => ({
  commandId: call.commandId,
  method: call.method,
  admissionState: "accepted",
  submissionUnknown: false,
  receipt,
});
test("late reads across remounts cannot replace newer status or a committed write", async () => {
  let release!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  let count = 0;
  const ctx = fixture("late", async () =>
    ++count === 1 ? pending : { baseURL: "wss://new", tokenConfigured: true },
  );
  const before = createCloudController(ctx);
  let events = 0;
  const off = before.subscribe(() => events++);
  const first = before.refresh();
  off();
  const after = createCloudController(ctx);
  expect(await after.refresh()).toBe(true);
  release({ baseURL: "wss://old", tokenConfigured: false });
  expect(await first).toBe(false);
  expect(after.snapshot().values.baseURL).toBe("wss://new");
  expect(events).toBe(1);
  const snapshot = after.snapshot();
  snapshot.values.baseURL = "mutated";
  expect(before.snapshot().values.baseURL).toBe("wss://new");
});
test("UNKNOWN cannot replay after remount or settle on wrong ID, method or incomplete evidence", async () => {
  let writes = 0,
    id = "",
    attempt = 0;
  const ctx = fixture("unknown", async (call) => {
    if (call.method === "library.command") {
      writes++;
      id = call.commandId!;
      throw Error("lost");
    }
    expect(call.method).toBe("command.read");
    expect(call.params.commandId).toBe(id);
    const valid = {
      commandId: id,
      method: "library.command",
      admissionState: "accepted",
      submissionUnknown: false,
      receipt: { settings: {} },
    };
    return [
      { ...valid, commandId: "wrong" },
      { ...valid, method: "manage.command" },
      { ...valid, receipt: null },
      { ...valid, submissionUnknown: true },
      valid,
    ][attempt++];
  });
  expect(await createGeneralController(ctx).save("betaUpdates", true)).toBe(false);
  const c = createGeneralController(ctx);
  expect(c.snapshot().operation?.state).toBe("unknown");
  await expect(c.save("betaUpdates", false)).rejects.toThrow();
  await expect(createSnapShotsController(ctx).save(settingsPreviewCapture)).rejects.toThrow();
  for (let i = 0; i < 4; i++) expect(await c.checkReceipt()).toBe(false);
  expect(await c.checkReceipt()).toBe(true);
  expect(writes).toBe(1);
  expect(c.snapshot().operation).toBe(null);
});
test("older receipt cannot release replacement operation, generations do not share state", async () => {
  let resolve!: (v: unknown) => void;
  const ctx = fixture("old", async (call) => {
    if (call.method === "command.read")
      return new Promise((r) => {
        resolve = r;
      });
    throw Error("lost");
  });
  const c = createGeneralController(ctx);
  await c.save("betaUpdates", true);
  const id = c.snapshot().operation!.requestId;
  const pending = c.checkReceipt();
  expect(c.abandon(id)).toBe(true);
  await c.save("betaUpdates", false);
  resolve({
    commandId: id,
    method: "library.command",
    admissionState: "accepted",
    submissionUnknown: false,
    receipt: {},
  });
  expect(await pending).toBe(false);
  expect(c.snapshot().operation?.requestId === id).toBe(false);
  expect(
    createGeneralController({ ...ctx, target: { ...ctx.target, generation: "two" } }).snapshot()
      .operation,
  ).toBe(null);
});
test("session edits survive storage and conflict; reload, force with new revision and adopt", async () => {
  let revision = 4;
  const sent: Fields[] = [];
  const ctx = fixture("session", async (call) => {
    const r = call.params.request as Fields;
    if (call.params.command === "configure") {
      sent.push(r);
      revision++;
      return { projects: [], library: {} };
    }
    return {
      configuration: {
        ...settingsPreviewSession,
        revision,
        options: { ...settingsPreviewSession.options, automaticSessionName: true },
      },
    };
  });
  const session = createSessionController(ctx);
  await session.refresh();
  session.edit({
    options: { maxModelRounds: 1024 },
    parameters: { temperature: 2, maxOutputTokens: 8 },
  });
  await session.flushed();
  revision++;
  const c = createSessionController(ctx);
  await c.restore();
  await c.reload();
  expect(c.snapshot().values.conflict).toBe(true);
  await expect(c.save()).rejects.toThrow();
  expect(sent.length).toBe(0);
  expect(await c.forceResubmit()).toBe(true);
  expect(sent[0].expectedRevision).toBe(5);
  expect((sent[0].options as Fields).maxModelRounds).toBe(1024);
  expect((sent[0].options as Fields).automaticSessionName).toBe(undefined);
  expect(sent[0].selectedSkills).toEqual(settingsPreviewSession.selectedSkills);
  c.edit({ model: null });
  revision++;
  await c.reload();
  c.adoptLatest();
  expect(c.snapshot().values.dirty).toBe(false);
  await c.restoreDefaults();
  expect(sent[1].model).toBe(null);
  expect(sent[1].selectedSkills).toEqual([]);
  expect(sent[1].parameters).toEqual({});
});
test("session lost response never resolves by matching visible configuration", async () => {
  let id = "",
    reads = 0;
  const ctx = fixture("session-lost", async (call) => {
    const r = call.params.request as Fields;
    if (call.params.command === "configure") {
      id = String(r.requestId);
      throw Error("lost");
    }
    if (call.params.command === "reconcile") {
      expect(r.requestId).toBe(id);
      expect(r.projectId).toBe("alias");
      return {
        outcomes: {
          [id]: {
            method: "areal/thread/configure",
            threadId: ++reads === 1 ? "another" : "thread",
            accepted: true,
            status: "completed",
          },
        },
      };
    }
    return { configuration: { ...settingsPreviewSession, revision: 4 } };
  });
  const c = createSessionController(ctx);
  await c.refresh();
  await c.save();
  expect(await c.checkReceipt()).toBe(false);
  expect(c.snapshot().operation?.state).toBe("unknown");
  expect(await c.checkReceipt()).toBe(true);
});
test("session numeric bounds, references and custom skill requirements", () => {
  for (const rounds of [0, 1.1, 1025])
    expect(() =>
      validateSessionDraft({
        ...settingsPreviewSession,
        options: { ...settingsPreviewSession.options, maxModelRounds: rounds },
      }),
    ).toThrow();
  for (const temperature of [-1, NaN, 2.01])
    expect(() =>
      validateSessionDraft({ ...settingsPreviewSession, parameters: { temperature } }),
    ).toThrow();
  expect(() => validateSessionDraft({ ...settingsPreviewSession, selectedSkills: [] })).toThrow();
  expect(() =>
    validateSessionDraft({ ...settingsPreviewSession, parameters: { maxOutputTokens: 0 } }),
  ).toThrow();
  validateSessionDraft({
    ...settingsPreviewSession,
    parameters: { temperature: 0, maxOutputTokens: 1 },
  });
});
test("hooks preserve ordering and unsaved edits after revision drift", async () => {
  let revision = "a";
  const ctx = fixture("hooks", async () => ({
    revision,
    hooks: [settingsPreviewHook],
    projects: [],
  }));
  const c = createHooksController(ctx);
  await c.refresh();
  c.stage([settingsPreviewHook, { ...settingsPreviewHook, name: "two" }]);
  c.move(1, 0);
  await c.flushed();
  revision = "b";
  const next = createHooksController(ctx);
  await next.restore();
  await next.refresh();
  expect((next.snapshot().values.draft as Fields[])[0].name).toBe("two");
  expect(() => next.save()).toThrow();
  next.discard();
  expect(next.snapshot().values.dirty).toBe(false);
  const hooks = Array.from({ length: 64 }, (_, n) => ({ ...settingsPreviewHook, name: String(n) }));
  validateHooks(hooks);
  expect(() => validateHooks([...hooks, settingsPreviewHook])).toThrow();
  for (const bad of [{ argv: [] }, { matcher: ".*" }, { timeoutMs: 0 }, { name: "" }])
    expect(() => validateHooks([{ ...settingsPreviewHook, ...bad }])).toThrow();
  expect(() => validateHooks([settingsPreviewHook, settingsPreviewHook])).toThrow();
});
test("preferences persist, validate colors, contrast, font and shortcuts, reset independently", async () => {
  const ctx = fixture("prefs"),
    a = createAppearanceController(ctx);
  const theme = a.exportTheme("dark");
  const data = parseSettingsTheme(theme, "dark");
  data.palette.foreground = data.palette.background;
  a.update({ dark: data, contentSize: 24, diffMarkers: "signs" });
  expect(a.preview("dark").warning).toBe(true);
  expect(() => a.importTheme("light", theme)).toThrow();
  expect(() => a.importTheme("dark", theme.replace(/#[a-f0-9]{6}/, "bad"))).toThrow();
  expect(() => a.importTheme("dark", theme.replace("system", "unknown"))).toThrow();
  expect(() => a.update({ fontSizePx: 9 })).toThrow();
  a.resetTheme("dark");
  expect(a.exportTheme("dark")).toBe(theme);
  const g = createGeneralController(ctx);
  const generalKey = 'areal:nsh:settings:v1:["prefs","src",null,null,"general"]';
  await ctx.storage!.setItem(generalKey, JSON.stringify({
    preferences: { sendShortcut: "modifier", terminalLocation: "bottom" },
  }));
  await g.restore();
  expect((g.snapshot().values.preferences as Fields).terminalLocation).toBe("bottom");
  g.recordShortcut("pinSummary", { key: "j", metaKey: true });
  g.update({ nextPromptSuggestions: false });
  expect(() => g.recordShortcut("threadFind", { key: "j", metaKey: true })).toThrow();
  g.resetShortcut("pinSummary");
  await g.flushed();
  expect((await ctx.storage!.getItem(generalKey))?.includes("sendShortcut")).toBe(false);
  await g.restore();
  expect((g.snapshot().values.preferences as Fields).pinSummary).toBe("⌘+⇧+S");
  expect(() => g.save("httpProxy", "http://secret@localhost")).toThrow();
  expect(() => g.save("httpProxy", "direct")).toThrow();
  expect(() => g.retryNetworkPolicy()).toThrow();
  const labs = createLabsController(ctx);
  expect(labs.snapshot().values.preferences).toEqual({ bots: false });
  labs.update({ bots: true });
  expect(createLabsController(ctx).snapshot().values.preferences).toEqual({ bots: true });
});
test("cloud and gateway do not leak secrets through status, failures, or remount", async () => {
  const secret = "fixture-password";
  const ctx = fixture("mask", async (call) => {
    if (call.method === "bots.read") return { user: { password: secret }, apiToken: secret };
    if (call.params.command === "remoteControl") return { payload: secret, expiresAt: 10000 };
    return { baseURL: "wss://example.invalid", tokenConfigured: true, token: secret };
  });
  const c = createCloudController(ctx);
  await c.save("wss://example.invalid", secret);
  expect(JSON.stringify(c.snapshot()).includes(secret)).toBe(false);
  expect(c.snapshot().values.tokenConfigured).toBe(true);
  expect(() => c.save("wss://other.invalid")).toThrow();
  const mobile = createMobileController(ctx);
  let invite = "";
  await mobile.control({ operation: "pair" }, (value) => {
    invite = value;
  });
  await mobile.bots();
  expect(invite).toBe(secret);
  expect(mobile.secondsRemaining(5000)).toBe(5);
  expect(JSON.stringify(mobile.snapshot()).includes(secret)).toBe(false);
});
test("browser binds cancellation to listed operation and confirms destructive actions", async () => {
  const calls: SettingsCall[] = [];
  const c = createBrowserController(
    fixture("browser", async (call) => {
      calls.push(call);
      return { phase: "installing", bytes: 100, received: 30, operationId: "active" };
    }),
  );
  await c.refresh();
  expect(c.snapshot().values.progress).toBe(0.3);
  await c.cancel();
  expect(calls[1].params.operationId).toBe("active");
  expect(() => c.clear("clearAll")).toThrow();
  expect(() =>
    checkSnapShotShortcut({
      key: "F",
      ctrlKey: false,
      altKey: false,
      metaKey: true,
      modKey: false,
      shiftKey: false,
    }),
  ).toThrow();
  await expect(
    createDiagnosticsController(fixture("gc")).reclaim("serverGc", false),
  ).rejects.toThrow();
});
test("worktree constraints and blockers never report a deletion", async () => {
  const c = createWorktreeController(
    fixture("work", async (call) =>
      call.method === "worktree.read"
        ? { settings: {}, revision: 1 }
        : accepted(call, {
            requestId: "id",
            projectId: "p",
            deleted: false,
            deletion: { blockers: ["busy"] },
          }),
    ),
  );
  await c.refresh();
  c.stage({
    keepCount: 1001,
    branchPrefix: "topic",
    worktreeRoot: "",
    autoCleanup: true,
    fetchBeforeCreate: true,
  });
  expect(() => c.save()).toThrow();
  c.editEnvironment("p", 1, {
    ...settingsPreviewEnvironment,
    actions: Array(51).fill(settingsPreviewEnvironment.actions[0]),
  });
  expect(() => c.saveEnvironment()).toThrow();
  await expect(c.deleteWorktree("p", "id", false)).rejects.toThrow();
  expect(await c.deleteWorktree("p", "id", true)).toBe(false);
  expect(c.snapshot().values.deletion).toEqual({
    requestId: "id",
    projectId: "p",
    deleted: false,
    deletion: { blockers: ["busy"] },
  });
});
test("trajectory keeps the current page on refresh and clamps on shrink", async () => {
  let count = 31;
  const c = createTrajectoryController(
    fixture("tr", async () => ({ records: Array.from({ length: count }, (_, i) => i) })),
  );
  await c.refresh();
  c.selectPage(3);
  await c.refresh();
  expect(c.snapshot().values.rows).toEqual([30]);
  count = 15;
  await c.refresh();
  expect(c.snapshot().values.page).toBe(1);
  expect((c.snapshot().values.rows as number[]).length).toBe(15);
  const u = createUsageController(
    fixture("usage", async () => ({
      skills: [
        { name: "Code", calls: 5 },
        { name: "other", calls: 1 },
      ],
      days: {},
    })),
  );
  await u.refresh();
  expect(u.details("today", "CODE").skills.length).toBe(1);
});
test("wire routes reject mismatched capabilities and unrecognized desktop operations", () => {
  expect(
    settingsRoute({
      method: "desktop.command",
      params: { command: "resources", request: { operation: "save" } },
    }),
  ).toBe(undefined);
  expect(
    settingsRoute({
      method: "browser.profile.command",
      params: { op: "importChrome" },
      commandId: "x",
    }),
  ).toBe(undefined);
  expect(
    settingsRoute({ method: "worktree.command", params: { operation: "worktreeDelete" } }),
  ).toBe(undefined);
  expect(settingsRoute({ method: "remote.read", params: {} })).toBe("local");
});

test("gateway replacement checks normalized method, source and previous revision", async () => {
  let id = "",
    checks = 0;
  const c = createMobileController(
    fixture("remote", async (call) => {
      if (call.method === "remote.gateway.replace") {
        id = String(call.params.requestId);
        throw Error("lost");
      }
      expect(call.method).toBe("host.operation");
      expect(call.params.requestId).toBe(id);
      const operation = {
        requestId: id,
        method: "remote.replace",
        sourceId: "src",
        previousRevision: 4,
        state: "completed",
      };
      return {
        operation: [
          { ...operation, sourceId: "another" },
          { ...operation, previousRevision: 3 },
          operation,
        ][checks++],
      };
    }),
  );
  expect(await c.replaceGateway(4, {})).toBe(false);
  expect(await c.checkReceipt()).toBe(false);
  expect(await c.checkReceipt()).toBe(false);
  expect(await c.checkReceipt()).toBe(true);
});
test("stale storage restore cannot override a newer local choice", async () => {
  let finish!: (v: string) => void;
  const ctx = fixture("storage");
  ctx.storage!.getItem = () =>
    new Promise((r) => {
      finish = r;
    });
  const c = createLabsController(ctx);
  const read = c.restore();
  await Promise.resolve();
  c.update({ bots: true });
  finish(JSON.stringify({ preferences: { bots: false } }));
  expect(await read).toBe(false);
  expect(c.snapshot().values.preferences).toEqual({ bots: true });
});
test("pre-dispatch rejection releases busy state and cannot be confused with lost response", async () => {
  const ctx = fixture("reject", async () => {
    throw Object.assign(Error("not connected"), { notDispatched: true });
  });
  const c = createCloudController(ctx);
  expect(await c.save("https://example.invalid", "fixture")).toBe(false);
  expect(c.snapshot().operation?.state).toBe("settled");
  expect(await c.save("https://example.invalid", "fixture")).toBe(false);
});
test("mobile gatewayStatus tolerates null response from unconfigured local Host", async () => {
  const ctx = fixture("null-gw", async (call) => {
    if (call.method === "remote.gateway.status") return null;
    return {};
  });
  const mobile = createMobileController(ctx);
  expect(await mobile.gatewayStatus()).toBe(true);
  expect(mobile.snapshot().values.gatewayStatus).toBe(null);
  expect(mobile.snapshot().errors).toEqual({});
});

test("browser prefetch follows Host policy, is attempted once and stays distinct from user installs", async () => {
  const calls: SettingsCall[] = [];
  let canPrefetch = false;
  const controller = createBrowserController(fixture("prefetch", async call => {
    calls.push(call);
    return {phase:"missing", received:0, bytes:100, digest:"a".repeat(64), canManage:true, canPrefetch};
  }));
  await controller.refresh();
  await controller.prefetch();
  expect(calls.length).toBe(1);
  canPrefetch = true;
  await controller.refresh();
  controller.preferences.update({browserPrefetch:false});
  await controller.prefetch();
  expect(calls.length).toBe(2);
  controller.preferences.update({browserPrefetch:true});
  await controller.prefetch();
  await controller.prefetch();
  expect(calls.length).toBe(3);
  expect(calls[2].params).toEqual({trigger:"desktopPrefetch"});
  await controller.install();
  expect(calls[3].params).toEqual({userIntent:true});
});

test("inspect retries a stale live project once, never retries unrelated errors", async () => {
  for (const code of ["RESOURCE_UNAVAILABLE", "FORBIDDEN"]) {
    let reads = 0, activations = 0;
    const ctx = fixture("inspect-" + code, async () => {
      ++reads;
      throw Object.assign(Error(code), { code });
    });
    ctx.host.activateProject = async (id) => {
      expect(id).toBe("p");
      activations++;
      return { connectionId: "a", serviceGeneration: "service" };
    };
    const controller = createSessionController(ctx);
    expect(await controller.refresh()).toBe(false);
    expect(activations).toBe(code === "RESOURCE_UNAVAILABLE" ? 1 : 0);
    expect(reads).toBe(1 + activations);
    expect(controller.snapshot().errors.inspect).toBe(code);
  }
});

test("pair timeout checks Host pending operation and original receipt before explicit retry", async () => {
  let writes = 0;
  let requestId = "";
  let pending = true;
  const mobile = createMobileController(fixture("pair-timeout", async call => {
    if (call.method === "host.operation") {
      expect(call.params.requestId).toBe(requestId);
      return { operation: null };
    }
    const request = call.params.request as Fields;
    if (request.operation === "status")
      return { enabled: false, directEnabled: false, pending: [], ...(pending && { pendingOperation: { requestId } }) };
    requestId = String(request.requestId);
    if (++writes === 1) throw Object.assign(Error("credentialWriteTimeout"), { code: "outcomeUnknown", rpcError: true });
    return { payload: "new", expiresAt: 10000 };
  }));
  let invite = "";
  const pair = () => mobile.control({ operation: "pair" }, v => { invite = v; });
  expect(await pair()).toBe(false);
  expect(await mobile.checkReceipt()).toBe(false);
  pending = false;
  expect(await mobile.checkReceipt()).toBe(true);
  expect([mobile.snapshot().operation?.state, writes, invite]).toEqual(["settled", 1, ""]);
  expect(await pair()).toBe(true);
  expect([writes, invite]).toEqual([2, "new"]);
});

test("absent pair receipt during transport loss is not proof of rejection", async () => {
  const mobile = createMobileController(fixture("pair-disconnect", async call => {
    if (call.method === "host.operation") return { operation: null };
    if ((call.params.request as Fields).operation === "status")
      return { enabled: false, directEnabled: false, pending: [] };
    throw Error("Host timeout");
  }));
  expect(await mobile.control({ operation: "pair" }, () => {})).toBe(false);
  expect(await mobile.checkReceipt()).toBe(false);
  expect(mobile.snapshot().operation?.state).toBe("unknown");
});

for (const operation of ["enable", "enableDirect"] as const) {
  for (const timeout of [true, false]) {
    test(operation + (timeout ? " reconciles a Host credential timeout" : " stays locked after transport loss"), async () => {
      let writes = 0;
      let requestId = "";
      let checked = "";
      let pending = true;
      const mobile = createMobileController(fixture(operation + timeout, async call => {
        if (call.method === "host.operation") {
          checked = String(call.params.requestId);
          return { operation: null };
        }
        const request = call.params.request as Fields;
        if (request.operation === "status")
          return { enabled: false, directEnabled: false, pending: [], ...(pending && { pendingOperation: { requestId } }) };
        writes++;
        requestId = String(request.requestId);
        if (!timeout) throw Error("Host timeout");
        throw Object.assign(Error("credentialWriteTimeout"), { code: "outcomeUnknown", rpcError: true });
      }));
      expect(await mobile.control({ operation })).toBe(false);
      expect(await mobile.checkReceipt()).toBe(false);
      expect(checked).toBe("");
      pending = false;
      expect(await mobile.checkReceipt()).toBe(timeout);
      expect([checked, writes, mobile.snapshot().operation?.state]).toEqual([requestId, 1, timeout ? "settled" : "unknown"]);
    });
  }
}

test("enable settles only its own completed control replacement after a lost response", async () => {
  let receipt: Fields = {};
  let requestId = "";
  const mobile = createMobileController(fixture("control-receipt", async call => {
    if (call.method === "host.operation") return { operation: receipt };
    const request = call.params.request as Fields;
    if (request.operation === "status") return { enabled: true, directEnabled: false, pending: [] };
    requestId = String(request.requestId);
    throw Error("Disconnected");
  }));
  expect(await mobile.control({ operation: "enable" })).toBe(false);
  receipt = { requestId, method: "remote.replace", state: "completed", sourceId: "src" };
  expect(await mobile.checkReceipt()).toBe(false);
  receipt.controlDigest = "b".repeat(64);
  receipt.sourceId = "other";
  expect(await mobile.checkReceipt()).toBe(false);
  receipt.sourceId = "src";
  receipt.state = "acceptedPending";
  expect(await mobile.checkReceipt()).toBe(false);
  receipt.state = "completed";
  expect(await mobile.checkReceipt()).toBe(true);
});
