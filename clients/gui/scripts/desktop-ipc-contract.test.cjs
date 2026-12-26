"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync, mkdtempSync, writeFileSync, rmSync, readdirSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const { createRequire } = require("node:module");
const { spawnSync } = require("node:child_process");
const guiPath = (...parts) => resolve(__dirname, "..", ...parts);
const rendererRequire = createRequire(guiPath("renderer/package.json"));
const ts = rendererRequire("typescript");
const contractPath = guiPath("packages/workbench/client/desktop-contract.ts");
const commandDefinitionPath = guiPath("packages/workbench/client/desktop-contract/transport.ts");
const mainPath = guiPath("app/src/core/main.cjs");
const preloadPath = guiPath("app/src/core/preload.cjs");
const { commandDefinitions } = require("@areal/workbench/desktop-contract");
const source = (path, text = readFileSync(path, "utf8"), kind = ts.ScriptKind.TS) =>
  ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
const visit = (node, accept) => {
  accept(node);
  ts.forEachChild(node, (child) => visit(child, accept));
};
const sorted = (values) => [...values].sort();

function mainSource(text = readFileSync(mainPath, "utf8")) {
  const parts = [
    text,
    readFileSync(guiPath("app/src/core/window-controller.ts"), "utf8"),
    readFileSync(guiPath("app/src/core/quit-coordinator.ts"), "utf8"),
    readFileSync(guiPath("app/src/core/desktop-ipc-handlers.ts"), "utf8"),
    readFileSync(guiPath("app/src/core/snapshots/host.cjs"), "utf8"),
  ];
  return source(mainPath, parts.join("\n"), ts.ScriptKind.TS);
}

function maps(override) {
  const options = {
    allowJs: true,
    checkJs: false,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    types: [],
  };
  const host = ts.createCompilerHost(options),
    original = host.getSourceFile.bind(host);
  host.getSourceFile = (path, ...args) =>
    path === contractPath && override !== undefined
      ? ts.createSourceFile(path, override, args[0], true)
      : original(path, ...args);
  const program = ts.createProgram([contractPath], options, host),
    checker = program.getTypeChecker();
  const file = program.getSourceFile(contractPath),
    module = checker.getSymbolAtLocation(file);
  const exported = checker.getExportsOfModule(module);
  return Object.fromEntries(
    ["DesktopInvokeArguments", "DesktopSendArguments", "DesktopEventArguments"].map((name) => {
      const symbol = exported.find((item) => item.name === name);
      assert.ok(symbol, `missing shared IPC owner ${name}`);
      const properties = checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol));
      return [
        name,
        { keys: new Set(properties.map((property) => property.name)), properties, file },
      ];
    }),
  );
}

function calls(file, kinds) {
  const result = new Map(kinds.map((kind) => [kind, new Set()]));
  visit(file, (node) => {
    if (!ts.isCallExpression(node)) return;
    const name = ts.isPropertyAccessExpression(node.expression)
      ? node.expression.name.text
      : ts.isIdentifier(node.expression)
        ? node.expression.text
        : "";
    if (!result.has(name)) return;
    const channel = name === "sendDesktopEvent" ? node.arguments[1] : node.arguments[0];
    if (channel && ts.isStringLiteralLike(channel) && channel.text.startsWith("areal-core:"))
      result.get(name).add(channel.text);
  });
  return result;
}
function union(...sets) {
  return new Set(sets.flatMap((set) => [...set]));
}
function assertChannels(contract, main, preload) {
  assert.equal(contract.DesktopInvokeArguments.keys.has("areal-core:terminal-process"), false);
  const registered = calls(main, [
    "handle",
    "handleDesktopIpc",
    "on",
    "onDesktopIpc",
    "send",
    "sendDesktopEvent",
  ]);
  const consumed = calls(preload, [
    "invoke",
    "invokeDesktop",
    "send",
    "sendDesktop",
    "on",
    "onDesktopEvent",
  ]);
  assert.deepEqual(
    sorted(union(registered.get("handle"), registered.get("handleDesktopIpc"))),
    sorted(contract.DesktopInvokeArguments.keys),
    "Main invoke registration differs from shared IPC owner",
  );
  assert.deepEqual(
    sorted(union(consumed.get("invoke"), consumed.get("invokeDesktop"))),
    sorted(contract.DesktopInvokeArguments.keys),
    "preload invoke differs from shared IPC owner",
  );
  assert.deepEqual(
    sorted(union(registered.get("on"), registered.get("onDesktopIpc"))),
    sorted(contract.DesktopSendArguments.keys),
    "Main send registration differs from shared IPC owner",
  );
  assert.deepEqual(
    sorted(union(consumed.get("send"), consumed.get("sendDesktop"))),
    sorted(contract.DesktopSendArguments.keys),
    "preload send differs from shared IPC owner",
  );
  assert.deepEqual(
    sorted(union(registered.get("send"), registered.get("sendDesktopEvent"))),
    sorted(contract.DesktopEventArguments.keys),
    "Main event publication differs from shared IPC owner",
  );
  assert.deepEqual(
    sorted(union(consumed.get("on"), consumed.get("onDesktopEvent"))),
    sorted(contract.DesktopEventArguments.keys),
    "preload subscription differs from shared IPC owner",
  );
}

test("shared IPC types cover Main registration and preload directions without importing Electron", () => {
  assertChannels(maps(), mainSource(), source(preloadPath));
});
test("deleting a contract channel and adding a Main handler both fail the consistency gate", () => {
  const contract = maps(),
    property = contract.DesktopInvokeArguments.properties.find(
      (item) => item.name === "areal-core:file-open",
    );
  assert.ok(property);
  const declaration = property.declarations[0],
    file = contract.DesktopInvokeArguments.file;
  const line = file.getLineAndCharacterOfPosition(declaration.getStart(file)).line;
  const starts = file.getLineStarts(),
    text = file.text.slice(0, starts[line]) + file.text.slice(starts[line + 1]);
  assert.throws(() => assertChannels(maps(text), mainSource(), source(preloadPath)), /IPC owner/);
  const extra = mainSource(
    readFileSync(mainPath, "utf8") +
      '\nhandleDesktopIpc("areal-core:unexpected", () => undefined);\n',
  );
  assert.throws(() => assertChannels(contract, extra, source(preloadPath)), /IPC owner/);
});

test("native TypeScript rejects wrong invoke arity and keeps raw replies unknown", () => {
  const root = mkdtempSync(join(tmpdir(), "areal-ipc-types-"));
  try {
    const fixture = join(root, "fixture.mts");
    const imports = `import type { DesktopInvoke } from ${JSON.stringify(contractPath)};\ndeclare const invoke: DesktopInvoke;\n`;
    const valid =
      'await invoke("areal-core:file-open", {});\nawait invoke("areal-core:native-state");\n';
    const config = join(root, "tsconfig.json");
    writeFileSync(
      config,
      JSON.stringify({ extends: guiPath("app/tsconfig.json"), include: [], files: [fixture] }),
    );
    const native = guiPath("renderer/node_modules/@typescript/native/bin/tsc");
    const compile = (text) => {
      writeFileSync(fixture, imports + text);
      return spawnSync(
        process.execPath,
        [native, "--ignoreConfig", "-p", config, "--pretty", "false"],
        { encoding: "utf8" },
      );
    };
    const accepted = compile(valid);
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
    const rejected = compile(
      valid +
        'await invoke("areal-core:file-open");\n(await invoke("areal-core:native-state")).projects;\nawait invoke("areal-core:bug-report");\nawait invoke("areal-core:choose-project");\nawait invoke("areal-core:snapshot");\nawait invoke("areal-core:command", "list", {});\n',
    );
    assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
    assert.match(rejected.stdout, /fixture\.mts\(5,7\): error TS2554/);
    assert.match(rejected.stdout, /fixture\.mts\(6,1\): error TS2571/);
    assert.match(rejected.stdout, /fixture\.mts\(7,7\): error TS2554/);
    assert.match(rejected.stdout, /fixture\.mts\(8,\d+\): error TS2345/);
    assert.match(rejected.stdout, /fixture\.mts\(9,\d+\): error TS2345/);
    assert.match(rejected.stdout, /fixture\.mts\(10,\d+\): error TS2345/);
    assert.equal(rejected.stdout.trim().split("\n").length, 6, rejected.stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("retired lifecycle actions cannot be dispatched by generic IPC", () => {
  const { readCommandInvocation } = require("@areal/workbench/desktop-contract");
  for (const [name, request] of Object.entries({
    connectService: {},
    serviceStatus: {},
    recoverResources: {},
    stopService: {},
    hostInstallation: { operation: "status" },
    serviceLifecycle: { operation: "check" },
  }))
    assert.throws(() => readCommandInvocation(name, request, { serviceOnly: false }), {
      code: "INVALID_DESKTOP_REQUEST",
    });
});

function commandBranches(file) {
  const names = new Set();
  visit(file, (node) => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
      ts.isIdentifier(node.left) &&
      node.left.text === "name" &&
      ts.isStringLiteralLike(node.right)
    )
      names.add(node.right.text);
    if (
      ts.isSwitchStatement(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "name"
    )
      for (const clause of node.caseBlock.clauses)
        if (ts.isCaseClause(clause) && ts.isStringLiteralLike(clause.expression))
          names.add(clause.expression.text);
  });
  return names;
}

function commandNames(file) {
  let definitions;
  visit(file, (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "commandDefinitions"
    ) {
      assert.ok(ts.isCallExpression(node.initializer));
      const argument = node.initializer.arguments[0];
      definitions = ts.isSatisfiesExpression(argument) ? argument.expression : argument;
    }
  });
  assert.ok(definitions && ts.isObjectLiteralExpression(definitions));
  return definitions.properties;
}
function hostCommandBranches() {
  const route = readFileSync(guiPath("../../core/host/src/workbench_route.rs"), "utf8");
  const command = route.match(/fn desktop_command_name\([^{}]*\{[^{}]*match command \{([^{}]+)\}/);
  assert.ok(command, "Host desktop.command dispatch table missing");
  const dispatch = route.match(/fn desktop_command_negotiated\b([\s\S]*?)\n\}/);
  assert.ok(dispatch, "Host desktop.command dispatcher missing");
  assert.match(
    dispatch[1],
    /let command = desktop_command_name\(params\.command\);[\s\S]*?match command \{/,
    "Host desktop.command dispatcher must use the command table",
  );
  const domains = route.match(/const METHODS: &\[&str\] = &\[([\s\S]*?)\];/);
  assert.ok(domains, "Host domain dispatch table missing");
  return union(
    [...command[1].matchAll(/Cmd::Value\d+ => "(\w+)"/g)].map((entry) => entry[1]),
    [
      ...domains[1].matchAll(/"(analytics|feedback|library|manage|providers|tasks|trajectory)\./g),
    ].map((entry) => entry[1]),
  );
}
function rendererCommandBranches() {
  const file = source(guiPath("renderer/src/host-services.ts"));
  const commands = commandBranches(file);
  visit(file, (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "client" &&
      node.expression.name.text === "history"
    )
      commands.add("history");
  });
  return commands;
}
function assertCommands(file) {
  const declared = commandNames(file).map((property) => property.name.text);
  const dispatched = union(
    commandBranches(mainSource()),
    hostCommandBranches(),
    rendererCommandBranches(),
  );
  assert.deepEqual(
    sorted(declared),
    sorted(dispatched),
    "Desktop command owner differs from actual dispatch branches",
  );
}
test("deleting a command from the validator owner fails the actual dispatch consistency gate", () => {
  const file = source(commandDefinitionPath);
  assertCommands(file);
  const property = commandNames(file).find((item) => item.name.text === "prepareCreator");
  assert.ok(property);
  const changed =
    file.text.slice(0, property.getStart(file)) + file.text.slice(property.getEnd() + 1);
  assert.throws(
    () => assertCommands(source(commandDefinitionPath, changed)),
    /Desktop command owner/,
  );
});

// Parse the Rust catalog macro's literal grammar, not a second list of Core methods.
function rustCatalog(path) {
  const scan = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    readFileSync(path, "utf8"),
  );
  const tokens = [];
  for (let kind = scan.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scan.scan())
    tokens.push({ kind, text: scan.getTokenText(), value: scan.getTokenValue() });
  const at = tokens.findIndex(
    (token, index) =>
      token.text === "method_catalog" &&
      tokens[index + 1]?.text === "!" &&
      tokens[index + 2]?.text === "{",
  );
  assert.ok(at >= 0, "Core method catalog macro missing");
  const methods = new Set();
  let index = at + 3;
  while (tokens[index]?.text !== "}") {
    const method = tokens[index++];
    assert.equal(method.kind, ts.SyntaxKind.StringLiteral);
    assert.equal(tokens[index++].text, "=>");
    assert.ok(["Read", "Subscription", "Mutation"].includes(tokens[index++].text));
    if (tokens[index].text === ",") {
      index++;
      assert.ok(["Thread", "Task", "Management"].includes(tokens[index++].text));
    }
    assert.equal(tokens[index++].text, ";");
    assert.ok(!methods.has(method.value));
    methods.add(method.value);
  }
  return methods;
}
function coreTargets(file, checker) {
  const methods = new Set(),
    templates = [];
  const seen = new Set();
  const strings = (node) => {
    if (seen.has(node)) return;
    seen.add(node);
    visit(node, (child) => {
      if (ts.isStringLiteralLike(child) && child.text.includes("/")) methods.add(child.text);
      if (
        ts.isTemplateExpression(child) &&
        child.templateSpans.length === 1 &&
        child.head.text.includes("/")
      )
        templates.push({ prefix: child.head.text, suffix: child.templateSpans[0].literal.text });
      if (ts.isIdentifier(child)) {
        const declaration = checker.getSymbolAtLocation(child)?.valueDeclaration;
        if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer)
          strings(declaration.initializer);
        if (
          declaration &&
          ts.isBindingElement(declaration) &&
          ts.isVariableDeclaration(declaration.parent.parent) &&
          declaration.parent.parent.initializer
        )
          strings(declaration.parent.parent.initializer);
      }
    });
  };
  visit(file, (node) => {
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression;
    if (
      ts.isParenthesizedExpression(callee) &&
      ts.isBinaryExpression(callee.expression) &&
      callee.expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
      ts.isCallExpression(callee.expression.right) &&
      ts.isPropertyAccessExpression(callee.expression.right.expression) &&
      callee.expression.right.expression.name.text === "bind" &&
      ts.isPropertyAccessExpression(callee.expression.right.expression.expression) &&
      callee.expression.right.expression.expression.name.text === "request" &&
      node.arguments[0]
    )
      strings(node.arguments[0]);
    if (!ts.isPropertyAccessExpression(node.expression)) return;
    if (node.expression.name.text === "request" && node.arguments[0]) strings(node.arguments[0]);
    if (["submit", "readSubmission"].includes(node.expression.name.text) && node.arguments[1])
      strings(node.arguments[1]);
  });
  return { methods, templates };
}

test("Core target scanner recognizes a bound request without collecting unrelated callbacks", () => {
  const root = mkdtempSync(join(tmpdir(), "areal-ipc-targets-"));
  try {
    const path = join(root, "fixture.cjs");
    writeFileSync(
      path,
      'const method = "areal/thread/read";\n' +
        "(terminalRequest ?? current.request.bind(current))(method);\n" +
        'unrelated("areal/unrelated/read");\n' +
        '(callback ?? current.other.bind(current))("areal/other/read");\n',
    );
    const program = ts.createProgram([path], { allowJs: true, noResolve: true, noLib: true });
    assert.deepEqual(
      sorted(coreTargets(program.getSourceFile(path), program.getTypeChecker()).methods),
      ["areal/thread/read"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Desktop commands map to native dispatch and the Core method catalog", () => {
  const main = commandBranches(mainSource()),
    backend = union(hostCommandBranches(), rendererCommandBranches());
  for (const [name, [owner]] of Object.entries(commandDefinitions))
    assert.ok(
      (owner === "main" ? main : backend).has(name),
      `${owner} command lacks a dispatch branch: ${name}`,
    );
  const directory = guiPath("app/src/core");
  const files = readdirSync(directory)
    .filter((name) => /\.(cjs|ts)$/.test(name))
    .map((name) => resolve(directory, name));
  const program = ts.createProgram(files, {
      allowJs: true,
      noResolve: true,
      noLib: true,
      types: [],
    }),
    checker = program.getTypeChecker();
  const targets = new Set(),
    templates = [];
  for (const path of files) {
    const found = coreTargets(program.getSourceFile(path), checker);
    for (const method of found.methods) targets.add(method);
    templates.push(...found.templates);
  }
  const host = guiPath("../../core/host/src");
  for (const path of readdirSync(host, { recursive: true })) {
    if (!path.endsWith(".rs") || /(?:^|[/_])tests?(?:[/_.]|$)/.test(path)) continue;
    for (const match of readFileSync(join(host, path), "utf8").matchAll(/"([\w-]+\/[\w/-]+)"/g))
      targets.add(match[1]);
  }
  const core = rustCatalog(guiPath("../../core/app-server/src/desktop.rs"));
  assert.ok(
    !core.has("create") && !Object.hasOwn(commandDefinitions, "areal/thread/start"),
    "Desktop and Core namespaces must remain distinct",
  );
  const unmapped = [...core].filter(
    (method) =>
      // Web 经 Core 查询 Host；GUI Main 直接调用 Host，不经过此 Core 代理。
      method !== "areal/host/status" &&
      !targets.has(method) &&
      !templates.some(({ prefix, suffix }) => method.startsWith(prefix) && method.endsWith(suffix)),
  );
  // 模型详情由列表提供。
  assert.deepEqual(unmapped, ["areal/provider/read"]);
});

test("native notices use current settings and never replay a suppressed event", () => {
  const { nativeNotificationDelivery } = require("@areal/workbench/node/native-notifications");
  const { defaultMainOsSettings } = require("@areal/workbench/desktop-contract/library-media");
  const deliver = nativeNotificationDelivery();
  const accept = (notice, overrides, focused) =>
    deliver(notice, { ...defaultMainOsSettings, ...overrides }, focused);
  const completion = {
    id: "turn-original",
    projectId: "logical",
    threadId: "thread",
    kind: "completion",
    body: "Task completed",
  };
  assert.equal(accept(completion, {}, true), undefined);
  assert.equal(accept(completion, { turnNotifications: "always" }, false), undefined);
  const scheduled = {
    id: "run-original",
    projectId: "logical",
    taskId: "task",
    runId: "run",
    kind: "completion",
    body: "Run completed",
  };
  assert.deepEqual(accept(scheduled, { notificationSound: "silent" }, false), {
    ...scheduled,
    silent: true,
  });
  assert.equal(accept(scheduled, {}, false), undefined);
  assert.equal(
    accept(
      { ...completion, id: "permission", kind: "approval" },
      { permissionNotifications: false },
      false,
    ),
    undefined,
  );
  assert.equal(
    accept(
      { ...completion, id: "question", kind: "question" },
      { taskNotifications: false },
      false,
    ),
    undefined,
  );
});

test("window close confirmation belongs to the original frame and request", async () => {
  const { EventEmitter } = require("node:events");
  const { runInNewContext } = require("node:vm");
  const compiled = ts.transpileModule(
    readFileSync(guiPath("app/src/ipc/window-close.ts"), "utf8"),
    {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    },
  ).outputText;
  const exports = {};
  runInNewContext(compiled, { exports, setTimeout, clearTimeout });
  const owner = Object.assign(new EventEmitter(), {
    mainFrame: { url: "areal-ui://app/" },
    isDestroyed: () => false,
  });
  const sent = [];
  const gate = new exports.WindowCloseGate((_owner, id) => sent.push(id), 30);
  const first = gate.request(owner);
  assert.equal(gate.request(owner), first);
  gate.decide({ sender: {}, senderFrame: owner.mainFrame }, { id: sent[0], allowed: true });
  gate.decide({ sender: owner, senderFrame: {} }, { id: sent[0], allowed: true });
  owner.emit("did-start-navigation", {}, "areal-ui://app/", false, true);
  assert.equal(await first, false);
  const second = gate.request(owner);
  gate.decide({ sender: owner, senderFrame: owner.mainFrame }, { id: sent[0], allowed: true });
  gate.decide({ sender: owner, senderFrame: owner.mainFrame }, { id: sent[1], allowed: true });
  assert.equal(await second, true);
  assert.deepEqual(owner.eventNames(), []);
  assert.equal(await gate.request(owner), false, "an unacknowledged window stays open");
  assert.deepEqual(owner.eventNames(), []);
});

test("preload window close rejects detached listeners and ignores their late success", async () => {
  const { EventEmitter } = require("node:events");
  const { runInNewContext } = require("node:vm");
  const ipc = new EventEmitter();
  const replies = [];
  ipc.send = (channel, value) => replies.push({ channel, ...value });
  let bridge;
  runInNewContext(readFileSync(preloadPath, "utf8"), {
    process: { env: {} },
    require: (name) => {
      assert.equal(name, "electron");
      return {
        ipcRenderer: ipc,
        contextBridge: {
          exposeInMainWorld(_name, api) {
            bridge = api;
          },
        },
      };
    },
  });
  assert.equal(bridge.hostBrowser, true);
  for (const key of ["preview", "onPreviewEvent", "browserData"])
    assert.equal(key in bridge, false);
  let complete;
  const stop = bridge.onWindowClosing(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  ipc.emit("areal-core:window-closing", {}, 1);
  await Promise.resolve();
  stop();
  complete(true);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(replies, [
    { channel: "areal-core:window-close-decision", id: 1, allowed: false },
  ]);
  bridge.onWindowClosing(() => true);
  ipc.emit("areal-core:window-closing", {}, 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(replies.at(-1), {
    channel: "areal-core:window-close-decision",
    id: 2,
    allowed: true,
  });
});

test("sandboxed preload exposes only the desktop preparation policy", () => {
  const { EventEmitter } = require("node:events");
  const { runInNewContext } = require("node:vm");
  for (const disabled of [false, true]) {
    let bridge;
    runInNewContext(readFileSync(preloadPath, "utf8"), {
      process: { argv: disabled ? ["--disable-browser-prefetch"] : [] },
      require: () => ({
        ipcRenderer: new EventEmitter(),
        contextBridge: { exposeInMainWorld: (_name, value) => (bridge = value) },
      }),
    });
    assert.equal(bridge.browserPrefetchAllowed, !disabled);
  }
});

test("recovery notices bypass task preferences and isolate OS failures", () => {
  const {
    nativeNotificationDelivery,
    showCoreNotification,
  } = require("@areal/workbench/node/native-notifications");
  const notice = { id: "inventory-1", projectId: "local", kind: "recovery", body: "Recovered" };
  class Notification {
    static isSupported() {
      return true;
    }
    on(event, callback) {
      assert.equal(event, "failed");
      callback(null, "unavailable");
    }
    show() {
      throw new Error("display failed");
    }
  }
  assert.doesNotThrow(() => showCoreNotification(Notification, null, notice, assert.fail));
  const deliver = nativeNotificationDelivery();
  assert.equal(deliver(notice, { taskNotifications: false }, true)?.id, notice.id);
  assert.equal(deliver(notice, {}, false), undefined);
});
