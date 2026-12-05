"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { resolve, join } = require("node:path");
const { mkdtempSync, writeFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { execFileSync, spawnSync } = require("node:child_process");
// 暂存快照只有源码和已安装的依赖，在快照中构建本次待验证的解码器。
const { createRequire } = require("node:module");
const gui = resolve(__dirname, "..");
const workbenchRequire = createRequire(join(gui, "packages/workbench/package.json"));
execFileSync(
  process.execPath,
  [join(gui, "node_modules/vite-plus/bin/vp"), "run", "workbench-build"],
  {
    cwd: gui,
  },
);
const { commandDefinitions, validateCommandResponse } = workbenchRequire(
  "@areal/workbench/desktop-contract",
);

test("retired shell operations reject generic IPC and validate their named requests", () => {
  const { readCommandInvocation } = workbenchRequire("@areal/workbench/desktop-contract");
  const { readShellRequest, validateShellResponse } = workbenchRequire(
    "@areal/workbench/shell-ipc",
  );
  for (const [name, shell, request] of [
    ["serviceLifecycle", "hostLifecycle", { operation: "check" }],
    ["hostInstallation", "hostInstallation", { operation: "status" }],
    [
      "hostUpdate",
      "hostUpdate",
      {
        operation: "apply",
        requestId: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa",
        targetVersion: "1.0",
      },
    ],
    ["bugReport", "bugReport", { operation: "list" }],
    ["browserData", "browserData", { operation: "status" }],
    ["exportDiagnostics", "exportDiagnostics", {}],
    ["manage", "pluginArchive", { operation: "pluginArchivePick", projectId: "project" }],
    [
      "manage",
      "pluginArchive",
      {
        operation: "pluginArchiveImport",
        projectId: "project",
        selectionToken: "token",
        expectedRevision: 1,
        requestId: "original",
      },
    ],
    [
      "providers",
      "revealProviderKey",
      { operation: "revealKey", id: "provider", expectedRevision: "revision" },
    ],
  ]) {
    assert.throws(() => readCommandInvocation(name, request, { serviceOnly: false }));
    assert.deepEqual(readShellRequest(shell, request), request);
    assert.throws(() => validateShellResponse(shell, request, {}));
  }
  assert.throws(() =>
    readShellRequest("pluginArchive", {
      operation: "pluginArchiveImport",
      projectId: "project",
      expectedRevision: 1,
      path: "/unauthorized",
    }),
  );
});

const cases = [
  [
    "serviceStatus",
    {},
    {
      canStop: false,
      connected: true,
      busy: false,
      starting: 0,
      providerUpdating: false,
      projects: [],
    },
    {
      canStop: false,
      connected: true,
      busy: "unknown",
      starting: 0,
      providerUpdating: false,
      projects: [],
    },
  ],
  ["recovery", { operation: "inspect" }, { kind: "none" }, { kind: "none", projects: [] }],
  [
    "recovery",
    {
      operation: "importProvider",
      requestId: "original",
      providerId: "old",
      templateDigest: "digest",
    },
    {
      requestId: "original",
      providerId: "restored",
      templateDigest: "digest",
      state: "admissionUnknown",
    },
    { requestId: "original", providerId: "restored", state: "failed" },
  ],
  [
    "recovery",
    { operation: "history", projectId: "project", threadId: "thread" },
    {
      projectId: "project",
      threadId: "thread",
      snapshotId: "digest",
      serviceGeneration: "old",
      capturedAt: 1,
      readOnly: true,
      attachments: "unavailable",
      page: {},
    },
    { readOnly: false },
  ],
  [
    "recovery",
    { operation: "openWorkspace" },
    { projectId: "space-project" },
    { workspace: "/arbitrary" },
  ],
  [
    "recovery",
    { operation: "inspect" },
    {
      kind: "space",
      spaceId: "space",
      manifestDigest: "digest",
      workspace: "/new",
      hasExistingData: true,
      providerCatalogState: "available",
      scheduledTasks: [],
      taskCatalogUnavailable: [],
      tasksTruncated: false,
      history: [],
      historyTruncated: false,
      previousHost: { hostId: null, generation: null, stopState: "admissionUnknown" },
      projects: [],
      providers: [],
      tasks: "notImported",
    },
    { tasks: "imported" },
  ],
  [
    "prepareCreator",
    { projectId: "project" },
    {
      projectId: "project",
      profile: { id: "profile", revision: "1" },
      skill: { id: "openai-skill-creator", revision: "1", name: "Creator", description: "" },
      provenance: { upstream: "source", revision: "1", contentDigest: "a".repeat(64) },
    },
    { projectId: "project" },
  ],
  [
    "continue",
    { projectId: "project", threadId: "thread", expectedTurnId: "turn" },
    { queueRevision: 1, configRevision: 1, queueItemId: null },
    { queueRevision: "1" },
  ],
  [
    "fork",
    {
      projectId: "project",
      sourceThreadId: "source",
      workspaceMode: "sharedCurrent",
      anchor: { turnId: "turn", boundary: "before" },
    },
    { threadId: "thread", requestId: "request" },
    { threadId: "thread" },
  ],
  [
    "configure",
    {
      projectId: "project",
      threadId: "thread",
      model: { providerId: "provider", modelId: "model" },
    },
    {
      projects: [],
      backendUpdate: { state: "pending", kind: "busy", hostManaged: true, targetDigest: "build" },
      library: {
        projects: {},
        threads: {},
        projectOrder: [],
        sections: [],
        sidebarThreadOrder: [],
        sidebarRevision: 0,
        settings: {},
      },
    },
    { projects: {} },
  ],
  [
    "side",
    { projectId: "project", operation: "close", threadId: "thread", requestId: "request" },
    { threadId: "thread", requestId: "request", accepted: true, cleanupConfirmed: false },
    { threadId: "thread", requestId: "request", accepted: true, cleanupConfirmed: "unknown" },
  ],
  [
    "cloudSession",
    { operation: "stop", projectId: "project", threadId: "thread", turnId: "turn" },
    {},
    null,
  ],
  [
    "remoteControl",
    { operation: "status" },
    {
      enabled: true,
      connected: true,
      relay: "http://192.168.1.39:47820",
      relayError: "",
      relayUrl: "http://192.168.1.39:47820/#host=peer&room=room&local=1",
      directEnabled: false,
      directUrl: "",
      directHostId: "",
      directError: "",
      migrationError: "",
      pushSupported: false,
      deviceGrants: [],
      devices: [],
      pending: [],
      pendingOperation: {
        requestId: "req-1",
        method: "remote.gateway.control",
        operation: "relayServiceStartLocal",
        expectedRevision: 3,
      },
      network: {
        kind: null,
        scope: null,
        reconciliation: null,
        publicOrigin: "",
        diagnostic: "",
        policy: "unknown",
        phoneAccess: "unknown",
        inspection: null,
      },
      relayService: {
        local: {
          phase: "running",
          address: "http://192.168.1.39:47820",
          version: "0.1.21",
          error: "",
          suggestedOrigin: "http://192.168.1.39:47820",
        },
        deployment: null,
        job: null,
        botGateway: {
          available: true,
          relayBase: "https://gateway.example.org/app/bot/relay",
        },
        profiles: [
          { origin: "http://192.168.1.39:47820", kind: "local", active: true },
          { origin: "https://gateway.example.org/app/bot/relay", kind: "bot", active: false },
        ],
      },
    },
    {
      enabled: true,
      connected: true,
      relay: "http://192.168.1.39:47820",
      relayError: "",
      relayUrl: "",
      directEnabled: false,
      directUrl: "",
      directHostId: "",
      directError: "",
      migrationError: "",
      deviceGrants: [],
      devices: [],
      pending: [],
      network: {
        kind: null,
        scope: null,
        reconciliation: null,
        publicOrigin: "",
        diagnostic: "",
        policy: "unknown",
        phoneAccess: "unknown",
        inspection: null,
      },
      relayService: {
        local: {
          phase: "running",
          address: "http://192.168.1.39:47820",
          version: "0.1.21",
          error: "",
          suggestedOrigin: 123,
        },
        deployment: null,
        job: null,
        profiles: [],
      },
    },
  ],
  [
    "remoteControl",
    { operation: "relayRoomsList" },
    {
      rooms: [
        {
          room: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          ownerUserId: "u-1",
          label: "Office Mac",
          status: "active",
          maxChannels: 16,
          createdAtMs: 1700000000000,
          online: true,
        },
      ],
      pushSupported: true,
    },
    { rooms: [], pushSupported: "yes" },
  ],
  [
    "remoteControl",
    {
      operation: "relayRoomRevoke",
      room: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    },
    {
      revoked: true,
      room: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    },
    {
      revoked: false,
      room: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    },
  ],
];

test("command response type examples agree with runtime rejection", () => {
  for (const [name, params, valid, invalid] of cases) {
    const validate =
      name === "serviceStatus"
        ? workbenchRequire("@areal/workbench/desktop-contract/desktop-control").validateResponse
        : validateCommandResponse;
    assert.equal(validate(name, params, valid), undefined, name);
    assert.throws(() => validate(name, params, invalid), undefined, name);
  }
});

test("the desktop handoff ownership flag is optional and strictly boolean", () => {
  const [, request, snapshot] = cases.find(([name]) => name === "configure");
  for (const hostManaged of [undefined, false, true, "true", null]) {
    const validate = () =>
      validateCommandResponse("configure", request, {
        ...snapshot,
        backendUpdate: { state: "pending", kind: "busy", hostManaged },
      });
    if (hostManaged === undefined || typeof hostManaged === "boolean")
      assert.doesNotThrow(validate);
    else assert.throws(validate);
  }
});

test("the contract accepts typed examples and rejects invalid requests and responses without suppressions", () => {
  const rows = cases.flatMap(([name, params, valid, invalid], index) => [
    `const request${index}: CommandParams<'${name}'> = ${JSON.stringify(params)};`,
    `const response${index}: CommandResponse<'${name}', typeof request${index}> = ${JSON.stringify(valid)};`,
    `const invalidResponse${index}: CommandResponse<'${name}', typeof request${index}> = ${JSON.stringify(invalid)};`,
  ]);
  const invalidRequests = [
    `const namedShellOnly: CommandName = "bugReport";`,
    `const badCreator: CommandParams<'prepareCreator'> = {projectId:'p',profile:{id:'id',revision:1}};`,
    `const badContinue: CommandParams<'continue'> = {projectId:'p',threadId:'t'};`,
    `const badFork: CommandParams<'fork'> = {projectId:'p',sourceThreadId:'t',workspaceMode:'sharedCurrent',anchor:{turnId:'turn',boundary:'middle'}};`,
    `const badConfigure: CommandParams<'configure'> = {projectId:'p',threadId:'t',model:{providerId:'p',modelId:1}};`,
    `const badSide: CommandParams<'side'> = {projectId:'p',operation:'close',threadId:'t'};`,
  ];
  const directory = mkdtempSync(join(tmpdir(), "areal-command-types-"));
  const filename = join(directory, "fixture.mts");
  const unsupportedResponses = Object.keys(commandDefinitions).map(
    // Cloud stop 的回执允许扩展对象，但和运行时一样拒绝 null。
    (name) =>
      `const unsupported_${name}: CommandResponse<'${name}'> = ${name === "cloudSession" ? "null" : "{opaque:true}"};`,
  );
  const source = `import type { CommandName, CommandParams, CommandResponse } from ${JSON.stringify(resolve("packages/workbench/client/desktop-contract.js"))};\n${rows.join("\n")}\n${invalidRequests.join("\n")}\nconst known: CommandName = 'fork';\n${unsupportedResponses.join("\n")}\n`;
  try {
    writeFileSync(filename, source);
    const config = join(directory, "tsconfig.json");
    writeFileSync(
      config,
      JSON.stringify({ extends: resolve("app/tsconfig.json"), include: [], files: [filename] }),
    );
    const result = spawnSync(
      process.execPath,
      [
        resolve("renderer/node_modules/@typescript/native/bin/tsc"),
        "--ignoreConfig",
        "-p",
        config,
        "--pretty",
        "false",
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const expectedLines = [
      ...cases.map((_, index) => 4 + index * 3),
      ...invalidRequests.map((_, index) => 2 + rows.length + index),
      ...unsupportedResponses.map((_, index) => 3 + rows.length + invalidRequests.length + index),
    ];
    const diagnostics = result.stdout
      .trim()
      .split("\n")
      .filter((line) => !line.startsWith(" "))
      .map((line) => {
        const match = line.match(/fixture\.mts\((\d+),\d+\): error TS\d+:/);
        assert.ok(match, line);
        return Number(match[1]);
      });
    assert.deepEqual(diagnostics, expectedLines, result.stdout);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("validated preview requests narrow required fields by operation without asserting raw payloads", () => {
  const directory = mkdtempSync(join(tmpdir(), "areal-preview-types-"));
  try {
    const fixture = join(directory, "fixture.mts"),
      config = join(directory, "tsconfig.json");
    writeFileSync(
      fixture,
      `import {validatePreview} from ${JSON.stringify(resolve("packages/workbench/client/desktop-contract.js"))};
let request: unknown = JSON.parse('{}');
validatePreview(request);
if (request.operation === 'selectElement') { const x: number = request.x; const page: string = request.pageId; const capture: string = request.captureId; }
if (request.operation === 'applyStyleTrial') { const trial: string = request.trialId; const property: string = request.property; const value: string = request.value; }
if (request.operation === 'navigate') { const url: string = request.url; }
if (request.operation === 'cancelDownload') { const id: string = request.downloadId; const intent: true = request.userIntent; }
if (request.operation === 'hide' && request.captureId !== undefined) { const project: string = request.projectId; const thread: string = request.threadId; }
`,
    );
    writeFileSync(
      config,
      JSON.stringify({ extends: resolve("app/tsconfig.json"), include: [], files: [fixture] }),
    );
    const result = spawnSync(
      process.execPath,
      [
        resolve("renderer/node_modules/@typescript/native/bin/tsc"),
        "--ignoreConfig",
        "-p",
        config,
        "--pretty",
        "false",
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the shared preload bridge leaves unvalidated invoke and event responses unknown", () => {
  const directory = mkdtempSync(join(tmpdir(), "areal-preload-types-"));
  try {
    const fixture = join(directory, "fixture.mts"),
      config = join(directory, "tsconfig.json");
    writeFileSync(
      fixture,
      `import type {DesktopBridge} from ${JSON.stringify(resolve("packages/workbench/client/desktop-contract.js"))};
declare const bridge: DesktopBridge;
const opaque: unknown = await bridge.nativeState();
const unsafe: string = await bridge.nativeState();
bridge.onNativeState(value => { const unchecked: {serviceSummary:unknown} = value; });
await bridge.bugReport({operation:"read"});
await bridge.pluginArchive({operation:"pluginArchiveImport", projectId:"p", path:"raw",expectedRevision:1});
await bridge.revealProviderKey({operation:"revealKey",id:"p",expectedRevision:"rev"});
await bridge.nativeState();
await bridge.snapshot();
await bridge.command("send", {});
`,
    );
    writeFileSync(
      config,
      JSON.stringify({ extends: resolve("app/tsconfig.json"), include: [], files: [fixture] }),
    );
    const result = spawnSync(
      process.execPath,
      [
        resolve("renderer/node_modules/@typescript/native/bin/tsc"),
        "--ignoreConfig",
        "-p",
        config,
        "--pretty",
        "false",
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const lines = result.stdout
      .trim()
      .split("\n")
      .filter((line) => !line.startsWith(" "))
      .map((line) => {
        const match = line.match(/fixture\.mts\((\d+),\d+\): error TS\d+:/);
        assert.ok(match, line);
        return Number(match[1]);
      });
    assert.match(result.stdout, /fixture\.mts\(10,\d+\): error TS2339/);
    assert.match(result.stdout, /fixture\.mts\(11,\d+\): error TS2339/);
    assert.deepEqual(lines, [4, 5, 6, 7, 10, 11], result.stdout);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("only resetStorage accepts a caller-supplied provider command ID", () => {
  const { readCommandInvocation } = workbenchRequire("@areal/workbench/desktop-contract");
  const reset = { operation: "resetStorage", expectedRevision: "revision-A" };
  const commandId = "df150392-1a00-46eb-98db-646ed7b704ad";
  assert.doesNotThrow(() => validateCommandResponse("providers", reset, { storageReset: true }));
  assert.throws(() => validateCommandResponse("providers", reset, { storageReset: false }));
  assert.throws(() =>
    validateCommandResponse("providers", { operation: "list" }, { storageReset: true }),
  );
  assert.doesNotThrow(() => readCommandInvocation("providers", reset));
  assert.doesNotThrow(() => readCommandInvocation("providers", { ...reset, commandId }));
  for (const invalid of [
    { ...reset, commandId: 1 },
    { ...reset, commandId: "" },
    { ...reset, commandId, extra: true },
    { ...reset, commandId, operation: "apply" },
  ]) {
    assert.throws(() => readCommandInvocation("providers", invalid));
  }
});

test("execution trace reads cross the real desktop request validator as read operations", () => {
  const { readCommandInvocation, commandSemantics } = workbenchRequire(
    "@areal/workbench/desktop-contract",
  );
  for (const request of [
    { operation: "executionTrace", projectId: "project", threadId: "parent" },
    {
      operation: "executionTraceResult",
      projectId: "project",
      threadId: "parent",
      executionId: "execution",
      workerThreadId: "child",
      uri: "areal://blob/" + "a".repeat(64),
    },
  ]) {
    assert.doesNotThrow(() => readCommandInvocation("manage", request));
    assert.equal(commandSemantics("manage", request).effect, "read");
  }
});
