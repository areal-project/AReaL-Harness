const assert = require("node:assert/strict");
const { randomUUID: uid } = require("node:crypto");
const { connect } = require("node:net");
const { spawn, execFile } = require("node:child_process");
const { once, on } = require("node:events");
const fs = require("node:fs/promises");
const { resolve, join } = require("node:path");
const { createInterface } = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");
const { promisify } = require("node:util");
const { createServer } = require("node:http");
const WebSocket = require("ws");
const Ajv = require("ajv/dist/2020").default;
const schema = require("../../../schemas/areal-host-protocol-v1.json");
const ajv = new Ajv({ strict: false, allErrors: true, logger: false });
ajv.addFormat("uuid", /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
require("../../gui/scripts/host-protocol-schema-registry.cjs").addHostProtocolSchemas(
    ajv,
    schema,
    require("../../../schemas/areal-core-v1.json"),
);

ajv.addKeyword({
    keyword: "x-maxUtf8Bytes",
    type: "string",
    schemaType: "number",
    validate: (n, s) => Buffer.byteLength(s) <= n,
});
const { local, loopback, remote } = schema["x-current"],
    defs = schema.$defs;
let failures = 0,
    checks = 0,
    calls = 0,
    events = [],
    which = "";
function check(ref, x) {
    const validate = ajv.getSchema(schema.$id + ref);
    ++checks;
    if (!validate(x)) {
        failures++;
        let es = validate.errors.filter((e) => e.keyword !== "required");
        console.log(
            "INVALID",
            which,
            ref,
            JSON.stringify(
                (es.length ? es : validate.errors)
                    .slice(0, 8)
                    .map((e) => [
                        e.instancePath,
                        e.schemaPath,
                        e.params.additionalProperty ?? e.params.missingProperty ?? e.keyword,
                    ]),
            ),
            Object.keys(x ?? {})
                .slice(0, 20)
                .join(","),
        );
    }
}
function validate(method, value, result = false) {
    const spec = loopback.methods[method] ?? remote.methods[method];
    assert(spec, method);
    which = "NSH " + method;
    if (result) {
        check(spec.result, value);
        return;
    }
    const shape = defs[spec.request.split("/").pop()];
    const frame = { ...value };
    if (!shape.properties?.version && shape.properties) delete frame.version;
    check(spec.request, frame);
}
const bin = resolve(process.env.AREAL_TEST_BIN_DIR ?? "target/debug", "areal");
async function wait(p) {
    let timer;
    try {
        return await Promise.race([
            p,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(Error("timeout")), 20000);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}
async function main(mode = "desktop") {
    const update = mode === "updates";
    const root = await fs.realpath(await fs.mkdtemp("/tmp/gnsh-"));
    const home = join(root, "registry"),
        workspace = join(root, "workspace");
    const env = {
        HOME: root,
        PATH: process.env.PATH,
        LANG: "C.UTF-8",
        SHELL: "/bin/sh",
        AREAL_CORE_USER_HOME: root,
        OTEL_SDK_DISABLED: "true",
        NO_PROXY: "127.0.0.1,localhost",
    };
    for (const [k, d] of Object.entries({
        AREAL_GUI_USER_DATA: "gui",
        AREAL_HARNESS_SERVICE_HOME: "registry",
        AREAL_HARNESS_HOME: "home",
        AREAL_CORE_HOME: "core",
        TMPDIR: "tmp",
        XDG_CONFIG_HOME: "config",
        XDG_CACHE_HOME: "cache",
    })) {
        env[k] = join(root, d);
        await fs.mkdir(env[k], { mode: 0o700 });
    }
    await fs.mkdir(workspace, { mode: 0o700 });
    const cli = async (...args) => {
        const run = promisify(execFile)(bin, args, { cwd: workspace, env, timeout: 40000 });
        run.child.stdin.end();
        return JSON.parse((await run).stdout);
    };
    const model = createServer(async (req, res) => {
        for await (const _ of req) {
        }
        if (req.method === "GET") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, data: [{ id: "discovered" }] }));
            return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
            'data: {"choices":[{"index":0,"delta":{"content":"Fixture result."},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        );
    });
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const config = join(home, "config.toml");
    await fs.writeFile(
        config,
        'schema_version=1\n[model]\ncatalog_version=1\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\napi_key_env="FIXTURE_MODEL_API_KEY"\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:' +
            model.address().port +
            '/v1/chat/completions"\nmodels=[{id="fixture",enabled=true},{id="two",enabled=true}]\n[trajectory]\nenabled=false\nendpoint="http://127.0.0.1:1/ingest"\nspool_dir="' +
            root +
            '/spool"\n',
        { mode: 0o600 },
    );

    env.AREAL_CORE_SANDBOX_PROFILE = "native";
    env.TMPDIR = root;
    env.AREAL_HARNESS_HOME = home;
    env.AREAL_CORE_BIN = bin;
    env.FIXTURE_MODEL_API_KEY = uid();
    const git = async (...args) => promisify(execFile)("git", args, { cwd: workspace, env });
    await git("init", "-q");
    await git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        "fixture",
    );
    let targetVersion;
    if (update) {
        const { stdout } = await promisify(execFile)(bin, ["--version"], { cwd: workspace, env });
        const match = /^areal ((\d+\.\d+)\.(\d+)(?:-beta\.[1-9]\d*)?)$/.exec(stdout.trim());
        assert(match, "Unexpected areal version");
        const [, currentVersion, majorMinor, patch] = match;
        targetVersion = `${majorMinor}.${BigInt(patch) + 1n}`;
        const arch = process.arch === "x64" ? "x86_64" : process.arch;
        const suffix = (process.platform === "darwin" ? "macos" : process.platform) + "-" + arch;
        const current = join(root, `lib/areal/${currentVersion}-${suffix}/bin`),
            future = join(root, `lib/areal/${targetVersion}-${suffix}`);
        await fs.mkdir(current, { recursive: true });
        await fs.mkdir(join(root, "bin"));
        env.AREAL_CORE_BIN = join(current, "areal");
        await fs.copyFile(bin, env.AREAL_CORE_BIN, require("node:fs").constants.COPYFILE_FICLONE);
        const files = {};
        for (const [f, content] of Object.entries({
            "bin/areal": `#!/bin/sh\necho 'areal ${targetVersion}'\n`,
            "libexec/areal/areal-runtime": "fixture",
            "libexec/areal/areal-runtime-fs": "fixture",
            LICENSE: "fixture",
        })) {
            await fs.mkdir(resolve(future, f, ".."), { recursive: true });
            await fs.writeFile(join(future, f), content, { mode: 0o700 });
            files[f] = require("node:crypto").createHash("sha256").update(content).digest("hex");
        }
        await fs.writeFile(
            join(future, "manifest.json"),
            JSON.stringify({
                manifestVersion: 1,
                productVersion: `areal ${targetVersion}`,
                platform: `${process.platform}/${arch}`,
                files,
            }),
        );
        await fs.symlink(join(future, "bin/areal"), join(root, "bin/areal"));
    }
    const vault = mode === "vault";
    const exe = vault
        ? (await fs.readFile(join(__dirname, "../.nsh/host-build.log"), "utf8"))
              .trim()
              .split("\n")
              .map((x) => JSON.parse(x))
              .find((x) => x.target?.name === "areal_host" && x.executable && x.profile.test)
              .executable
        : env.AREAL_CORE_BIN;
    const host = spawn(
        exe,
        vault
            ? ["--exact", "server::tests::isolated_remote_host", "--ignored", "--nocapture"]
            : ["host", "run"],
        { cwd: root, env, stdio: "ignore" },
    );
    let client, wf;
    const exited = once(host, "exit");
    const sockets = [];
    let expectedGeneration;
    try {
        const file = join(home, "host/auth-binding.json");
        for (let i = 0; i < 300; i++) {
            try {
                await fs.access(file);
                break;
            } catch (e) {
                if (e.code !== "ENOENT") throw e;
            }
            assert.equal(host.exitCode, null);
            await delay(40);
        }
        const desc = JSON.parse(await fs.readFile(file, "utf8")).identity;
        assert.equal(desc.pid, host.pid);
        expectedGeneration = desc.generation;

        function channel(name, send, next, scoped = false) {
            const unix = name === "unix";
            return async (method, p = {}, extra = {}) => {
                const sc = scoped && loopback.scopedSettings.methods[method];
                const spec = unix
                    ? local.methods[method]
                    : sc || loopback.methods[method] || remote.methods[method];
                which =
                    name +
                    " " +
                    method +
                    " " +
                    [
                        p.operation,
                        p.key,
                        p.scope,
                        p.purpose,
                        p.request?.operation,
                        ...Object.entries(p)
                            .filter(
                                ([k, v]) =>
                                    typeof v === "boolean" ||
                                    [
                                        "method",
                                        "workspaceAccess",
                                        "mode",
                                        "filter",
                                        "view",
                                        "surface",
                                        "limit",
                                    ].includes(k),
                            )
                            .map(([k, v]) => k + "=" + v),
                    ]
                        .filter(Boolean)
                        .join("/");
                const shape = defs[spec.request.split("/").pop()];
                const params =
                    spec.capability === "nativeDesktopV2" || spec.request.includes("/Native")
                        ? { expectedGeneration, ...p }
                        : p;
                const req = { id: uid(), method, params, ...extra };
                if (shape.properties?.version || spec.request.endsWith("ScopedSettingsReadRequest"))
                    req.version = 1;
                check(spec.request, req);
                send(JSON.stringify({ version: 1, ...req }));
                for (;;) {
                    const r = JSON.parse(await wait(next()));
                    if (r.method) {
                        const event = (unix ? local : loopback).events[r.method];
                        check(event?.schema || event, r);
                        events.push(r);
                        console.log("EVENT", name, r.method);
                        continue;
                    }
                    assert.equal(r.id, req.id);
                    check("#/$defs/" + (unix ? "Local" : "Loopback") + "Response", r);
                    if (r.error) throw Object.assign(Error(r.error.code), { code: r.error.code });
                    check(spec.result, r.result);
                    calls++;
                    assert(!r.result?.error);
                    if (r.result?.admissionState) assert.equal(r.result.admissionState, "accepted");
                    assert(!r.result?.submissionUnknown);
                    return r.result;
                }
            };
        }
        const s = connect(desc.socketPath);
        sockets.push(() => s.destroy());
        const lines = createInterface({ input: s })[Symbol.asyncIterator]();
        const call = channel(
            "unix",
            (x) => s.write(x + "\n"),
            async () => (await lines.next()).value,
        );
        const { ownerNonce, generation } = await call("hello", {
            authToken: JSON.parse(await fs.readFile(desc.authFile, "utf8")),
            protocolVersions: [1],
            capabilities: ["nativeDesktopV2", "lifecycleV2", "browserRuntimeV1"],
        });
        assert.equal(generation, expectedGeneration);

        async function child(origin, binding = {}, ticket) {
            const t = ticket || (await call("web.ticket", { origin, ownerNonce, ...binding }));
            const ws = new WebSocket(t.websocketUrl, { origin });
            sockets.push(() => ws.terminate());
            const stream = on(ws, "message");
            await wait(once(ws, "open"));
            const rpc = channel(
                ticket ? "settings" : origin,
                (x) => ws.send(x),
                async () => (await stream.next()).value[0],
                !!ticket,
            );
            const capabilities = ticket
                ? ["gui-read-v1", "gui-write-v1", "surface-v2"]
                : defs.LoopbackHelloResult.properties.negotiatedCapabilities.items.enum;
            const hello = await rpc("hello", {
                ticket: t.scopedWsTicket ?? t.ticket,
                expectedGeneration,
                protocolVersions: [1],
                capabilities,
            });
            assert.equal(hello.generation, expectedGeneration);
            assert.equal(hello.hostId, desc.hostId);
            return rpc;
        }
        if (mode === "desktop")
            await fs.writeFile(join(home, "host/inventory-recovered.json"), '{"at":123}', {
                mode: 0o600,
            });
        client = await (await import("./gate0-bridge.mjs")).clients(root, env, validate);
        await client.start();
        if (mode === "desktop") {
            const binding = JSON.parse(await fs.readFile(file, "utf8"));
            try {
                await fs.writeFile(file, JSON.stringify({ ...binding, uid: binding.uid + 1 }));
                assert.throws(() => client.connect(), /invalid binding/);
            } finally {
                await fs.writeFile(file, JSON.stringify(binding));
            }
            const bad = connect(desc.socketPath);
            sockets.push(() => bad.destroy());
            const denied = createInterface({ input: bad })[Symbol.asyncIterator]();
            const wrong = channel(
                "unix",
                (x) => bad.write(x + "\n"),
                async () => {
                    const reply = await denied.next();
                    if (reply.done) throw Error("Unauthenticated socket closed");
                    return reply.value;
                },
            );
            await assert.rejects(
                wrong("hello", {
                    authToken: require("node:crypto").randomBytes(32).toString("hex"),
                    protocolVersions: [1],
                    capabilities: ["nativeDesktopV2"],
                }),
                /Unauthenticated socket closed/,
            );
            console.log("PASS wrong UID binding and token");
        }
        const { app } = client;
        const { connectionId, generation: gen } = app.connectionIdentity();
        const target = {
            connectionId,
            hostId: desc.hostId,
            generation: gen,
            sourceId: client.settings[0].sourceId,
        };
        const localRequest = (method, params = {}) =>
            app.settingsRequest(target, { method, params });
        if (update) {
            await localRequest("host.updateStatus");
            const requestId = uid();
            const receipt = await localRequest("host.update", {
                action: "prepare",
                requestId,
                targetVersion,
                expectedGeneration,
            });
            assert.equal(receipt.state, "prepared");
            assert.equal(receipt.targetVersion, targetVersion);
            const status = await localRequest("host.updateStatus");
            assert.equal(status.prepareRequestId, requestId);
            assert.equal(status.targetVersion, targetVersion);
            assert.equal(
                (await localRequest("host.operation", { requestId })).operation.requestId,
                requestId,
            );
            console.log("PASS Updates", targetVersion);
            return;
        }
        const { sourceId } = await call("host.shellSettings.read");
        assert.equal(target.sourceId, sourceId);
        const ctx = () => ({ host: app, target: { ...target } });
        const endpoint = "http://127.0.0.1:" + model.address().port;
        const request = (method, params = {}, commandId) =>
            app.settingsRequest(target, { method, params, commandId });
        const settingsWrite = (method, params) => request(method, params, uid());
        const desktop = (command, requestBody, commandId) =>
            request("desktop.command", { sourceId, command, request: requestBody }, commandId);
        if (vault) {
            await desktop("remoteControl", { operation: "disable", requestId: uid() });
            assert.equal((await desktop("remoteControl", { operation: "status" })).enabled, false);
            await localRequest("remote.read");
            await localRequest("remote.gateway.state", { sourceId });
            console.log("PASS Remote");

            const cloud = client.services.createCloudController(ctx());
            assert(await cloud.refresh());
            assert(await cloud.save(endpoint, uid()));
            assert.equal((await desktop("cloud", { operation: "status" })).tokenConfigured, true);
            console.log("PASS Cloud");
            await request("bots.read", { operation: "status" });
            for (const clearApiToken of [false, true]) {
                await settingsWrite("bots.command", {
                    operation: "configureGateway",
                    gatewayUrl: endpoint,
                    clearApiToken,
                    ...(clearApiToken ? {} : { apiToken: uid() }),
                });
                const status = await request("bots.read", { operation: "status" });
                assert.equal(status.hasApiToken, !clearApiToken);
                await request("bots.read", { operation: "probe", gatewayUrl: endpoint });
            }
            console.log("PASS Bots");
            assert.deepEqual(client.errors, []);
            return;
        }
        const eventually = async (f) => {
            for (let i = 0; i < 100; i++) {
                if (await f()) return;
                await delay(100);
            }
            throw Error("Missing expected state");
        };
        const staleId = uid();
        await assert.rejects(
            app.localSettings("subscription.command", {
                expectedGeneration: uid(), requestId: staleId,
            }, connectionId),
            { code: "generationMismatch", rpcError: true, submissionUnknown: false, commandId: staleId },
        );
        console.log("PASS Unix settings stale generation rejection");
        const snapshot = await app.localSettings(
            "lifecycle.read",
            { operation: "snapshot" },
            connectionId,
        );
        assert(Array.isArray(snapshot.ownedRequestIds));
        assert(snapshot.desktopGeneration);
        const preferences = {
            hardwareAcceleration: !client.settings[0].hardwareAcceleration,
            betaUpdates: true,
            terminalFontFamily: "Mono",
            browserFullAddress: true,
        };
        const pref = (key, value) =>
            settingsWrite("library.command", { sourceId, operation: "settings", key, value });
        for (const [key, value] of Object.entries(preferences)) await pref(key, value);
        await app.refreshShell();
        const stored = client.view.navigation.find((v) => v.sourceId === sourceId).settings;
        for (const [key, value] of Object.entries(preferences))
            assert.equal(stored[key], value, key);
        await eventually(
            () =>
                client.settings.at(-1).hardwareAcceleration === preferences.hardwareAcceleration &&
                client.notices.length,
        );
        console.log("PASS General Appearance Labs Browser lifecycle notices");
        const commandId = uid();
        await app.setProjectlessDirectory(workspace, connectionId);
        assert((await app.workbenchRead("projectless.summary")).directoryConfigured);
        const { projectId } = await app.settingsRequest(target, {
            method: "worktree.project.add",
            commandId,
            params: { root: workspace },
        });
        assert(projectId);
        assert.equal((await call("native.receipt", { commandId })).receipt.projectId, projectId);
        console.log("PASS NSH zero-project add");
        const { serviceGeneration } = await app.activateProject(projectId);
        Object.assign(target, { projectId, serviceGeneration });

        const read = (method, params = {}) => app.workbenchRead(method, params);
        const write = (method, params) =>
            app.workbenchWrite(method, params, {
                commandId: uid(),
                expectedConnectionId: connectionId,
            });
        const worktree = () => request("worktree.read", { sourceId, operation: "worktreeList" });
        await settingsWrite("worktree.command", {
            sourceId,
            projectId,
            operation: "worktreeSettings",
            branchPrefix: "fixture",
            expectedRevision: (await worktree()).revision,
            autoCleanup: false,
            keepCount: 5,
        });
        assert.equal((await worktree()).settings.branchPrefix, "fixture");
        console.log("PASS Worktrees");
        const runtime = client.services.createBrowserController(ctx());
        assert(await runtime.refresh());
        const browser = runtime.snapshot().values.runtime;
        assert.equal(browser.phase, "missing");
        assert.equal(browser.received, 0);
        console.log("PASS Browser runtime", browser.phase, browser.canPrefetch);
        const usage = client.services.createUsageController(ctx());
        assert(await usage.activity(true, 0));
        assert(await usage.sync());
        assert(await usage.refresh());
        console.log("PASS Usage");
        assert(await request("diagnostics.healthSummary"));
        assert(await request("diagnostics.collect"));
        assert(await desktop("resources", { operation: "status" }));
        console.log("PASS Diagnostics");
        delete target.serviceGeneration;
        for (const enabled of [true, false]) {
            await settingsWrite("feedback.command", { sourceId, operation: "preference", enabled });
            assert.equal(
                (await request("feedback.read", { sourceId, operation: "status" })).opted_in,
                enabled,
            );
            const trajectory = () => request("trajectory.read", { sourceId, operation: "status" });
            await settingsWrite("trajectory.command", {
                sourceId,
                operation: "setEnabled",
                expectedRevision: (await trajectory()).config_revision,
                enabled,
            });
            assert.equal((await trajectory()).enabled, enabled);
        }
        console.log("PASS Feedback Trajectory");
        const schedule = structuredClone(defs.SchedulesCreateParams.examples[0]);
        schedule.requestId = uid();
        schedule.schedule.rule.at = Math.floor(Date.now() / 1000) + 86400;
        const { taskId, revision } = await app.schedules.call("schedules.create", schedule);
        assert(taskId);
        assert(
            JSON.stringify(
                await app.schedules.call("schedules.receipt", {
                    requestId: schedule.requestId,
                    method: "create",
                }),
            ).includes(taskId),
        );
        assert((await app.schedules.call("schedules.read", { taskId })).task);
        await app.schedules.call("schedules.delete", {
            requestId: uid(),
            taskId,
            expectedRevision: revision,
        });
        assert(!JSON.stringify(await app.schedules.call("schedules.list", {})).includes(taskId));
        console.log("PASS Schedules");
        const hooks = [
            {
                name: "test",
                event: "PreToolUse",
                matcher: "Bash",
                argv: ["/usr/bin/true"],
                timeoutMs: 1000,
            },
        ];
        const hookList = () => desktop("resources", { operation: "hooks" });
        const hookUI = client.editors.createHooksController(ctx());
        assert(await hookUI.refresh());
        hookUI.stage(hooks);
        assert(await hookUI.save());
        assert.deepEqual((await hookList()).hooks, hooks);
        console.log("PASS Hooks");
        const getMcp = () => read("plugins.read", { operation: "mcp" });
        await write("plugins.command", {
            operation: "mcpSave",
            name: "docs",
            server: { url: endpoint + "/mcp", auth: "oauth" },
            expectedRevision: (await getMcp()).revision,
        });
        const mcp = await getMcp();
        assert(JSON.stringify(mcp).includes("/mcp"));
        await write("plugins.command", {
            operation: "mcpRemove",
            name: "docs",
            expectedRevision: mcp.revision,
        });
        assert(!JSON.stringify(await getMcp()).includes("/mcp"));
        console.log("PASS MCP");
        for (const operation of ["default", "defaultAndApply"]) {
            const model = {
                providerId: "fixture",
                modelId: operation === "default" ? "two" : "fixture",
            };
            const get = () => read("providers.read", { operation: "list" });
            await write("providers.command", {
                operation,
                expectedRevision: (await get()).revision,
                model,
            });
            assert.deepEqual((await get()).defaultModel, model);
        }
        console.log("PASS Models");
        const archive = join(root, "plugin.zip");
        await promisify(execFile)(
            "python3",
            [
                "-c",
                `import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr(".codex-plugin/plugin.json",'{"name":"parity","version":"1.0.0"}');z.close()`,
                archive,
            ],
            { env, cwd: root },
        );
        const plugins = new client.PluginController(app, target);
        const before = await plugins.catalog();
        const detail = await plugins.manage({
            operation: "pluginArchiveImport",
            path: archive,
            expectedRevision: before.revision,
        });
        const after = await plugins.catalog();
        assert(after.revision > before.revision && after.data.some((r) => r.id === detail.id));
        console.log("PASS archive");
        const skills = new client.SkillsController(app, target);
        const initial = await skills.list("project");
        assert(Array.isArray(initial.defaultSelection));
        await skills.save("project", initial.revision, {
            id: "example",
            name: "Example",
            description: "test",
            content: "Use this fixture.",
        });
        assert((await skills.list("project")).defaultSelection.some((r) => r.id === "example"));
        console.log("PASS skills");
        const models = new client.ModelsController(app, target);
        const catalog = await read("providers.read", { operation: "list" });
        let revealed = false;
        await models.reveal("fixture", catalog.revision, (value) => {
            revealed = value === env.FIXTURE_MODEL_API_KEY;
        });
        assert(revealed);
        console.log("PASS reveal");
        const liveProject = await app.activateProject(projectId);
        const createId = uid();
        const created = await app.command("session.create", {
            projectId,
            serviceGeneration: liveProject.serviceGeneration,
            commandId: createId,
            firstMessage: {
                text: "Say hello.",
                model: { providerId: "fixture", modelId: "fixture" },
            },
        });
        const threadId = created.threadId;
        assert(threadId);
        const scope = { projectId, threadId };
        assert.equal(await app.resolveWorkspace(projectId, threadId), workspace);
        const files = await read("desktop.command", {
            sourceId,
            command: "workspace",
            request: { projectId, operation: "list", path: "", showAll: true },
        });
        assert(Array.isArray(files.entries));
        assert(client.requests.includes("workspace.command"));
        console.log("PASS resolve and list");

        wf = new client.ExistingThreadWorkflow(app, projectId, threadId);
        let latest;
        const observe = (value) => {
            latest = value;
        };
        await wf.open(observe);
        const first = () =>
            latest.turns
                .flatMap((turn) => turn.items)
                .find(
                    (item) => item.type === "agentMessage" && item.text.includes("Fixture result."),
                );
        await eventually(() => first());
        const original = first().id;
        // 使用实际菜单命令和资料库别名，在新的 shell 快照核对改名、归档和恢复。
        const sidebarProject = () => client.view.projects.find((p) => p.projectId === projectId);
        const summary = () => sidebarProject()?.summaries?.items?.find((item) => item.id === threadId);
        await eventually(async () => {
            await app.refreshShell();
            return sidebarProject()?.alias && summary();
        });
        const alias = sidebarProject().alias;
        const title = "Renamed fixture";
        const key = alias.projectId + ":" + threadId;
        for (const operation of ["renameThread", "archive", "unarchive"]) {
            const rename = operation === "renameThread";
            const method = rename ? "library.command" : "manage.command";
            const commandId = uid();
            const result = await app.command(method, {
                ...alias, threadId, operation, commandId, serviceGeneration: sidebarProject().serviceGeneration,
                ...(rename && { title }),
            });
            assert.equal(result.commandId, commandId);
            assert.equal(result.method, method);
            assert.equal(result.admissionState, "accepted");
            assert.equal(result.submissionUnknown, false);
            if (rename) assert.equal(result.receipt.threads[key].title, title);
            await eventually(async () => {
                await app.refreshShell();
                const nav = client.view.navigation.find((n) => n.sourceId === alias.sourceId);
                return nav?.threads?.[key]?.title === title && summary() &&
                    Boolean(summary().desktop?.archived) === (operation === "archive");
            });
            console.log("PASS NSH thread", operation, "receipt and projection");
        }
        const inspect = async () =>
            (
                await request("desktop.command", {
                    sourceId,
                    command: "manage",
                    request: { ...scope, operation: "inspect" },
                })
            ).configuration;
        await app.refreshShell();
        target.serviceGeneration = app.liveServiceGeneration(projectId);
        assert.equal(target.serviceGeneration, wf.sessionIdentity().serviceGeneration);
        const sessionUI = client.editors.createSessionController({
            host: app,
            target: { ...target, threadId },
        });
        assert(await sessionUI.refresh());
        sessionUI.edit({ options: { appendInstructions: "Gate check" } });
        assert(await sessionUI.save());
        assert.equal((await inspect()).options.appendInstructions, "Gate check");
        console.log("PASS Session");
        const terminal = app.openTerminalWindow(projectId);
        const other = app.openTerminalWindow(projectId);
        const tty = { ...scope, guiOwned: true };
        const startId = uid();
        const started = await terminal.write({
            ...tty,
            operation: "processStart",
            requestId: startId,
            tty: true,
            terminal: true,
            lifetime: "thread",
            cols: 80,
            rows: 24,
        });
        const id = started.id;
        assert(id);
        await terminal.reconnect();
        const lookup = { ...tty, operation: "processSubmission", requestId: startId };
        assert.equal((await terminal.read(lookup)).result.id, id);
        for (const params of [
            lookup,
            { ...tty, operation: "process", id },
            { ...tty, operation: "processOutput", id, maxBytes: 4096, waitMs: 1 },
        ]) {
            await assert.rejects(other.read(params), { code: "FORBIDDEN" });
            assert.deepEqual(client.errors.pop(), ["manage.read", "FORBIDDEN"]);
        }
        await terminal.write({
            ...tty,
            id,
            operation: "processResize",
            requestId: uid(),
            cols: 100,
            rows: 30,
        });
        await terminal.write({
            ...tty,
            id,
            operation: "processWrite",
            requestId: uid(),
            dataBase64: Buffer.from("echo gate-zero\n").toString("base64"),
        });
        let afterCursor,
            output = "";
        await eventually(async () => {
            const page = await terminal.read({
                ...tty,
                id,
                operation: "processOutput",
                after: afterCursor,
                maxBytes: 4096,
                waitMs: 300,
            });
            output += page.chunks
                .map((c) => Buffer.from(c.dataBase64, "base64").toString())
                .join("");
            afterCursor = page.nextCursor;
            return output.includes("gate-zero");
        });
        const proof = await terminal.settle();
        assert.equal(proof.terminals, 1);
        await assert.rejects(
            client.local("terminals.settle", {
                projectId,
                windowEpoch: proof.windowEpoch,
                clientInstanceId: proof.clientInstanceId,
            }),
            /FORBIDDEN/,
        );
        assert.equal((await other.settle()).terminals, 0);
        const second = app.openTerminalWindow(projectId);
        const next = await second.write({
            ...tty,
            operation: "processStart",
            requestId: uid(),
            tty: true,
            terminal: true,
        });
        assert.equal(
            (
                await second.write({
                    ...tty,
                    operation: "processTerminate",
                    id: next.id,
                    requestId: uid(),
                })
            ).accepted,
            true,
        );
        assert.equal((await second.settle()).terminals, 0);
        console.log("PASS PTY reconnect ownership output settlement close");
        let currentGeneration = target.serviceGeneration;
        for (const action of ["side", "compact", "goal"]) {
            const stop = await call("project.stop", {
                requestId: uid(),
                strategy: "cancel",
                projectId,
                expectedGeneration,
                serviceGeneration: currentGeneration,
                suppressScheduling: true,
            });
            assert.equal(stop.state, "completed");
            await app.refreshShell();
            await wf.open(observe);
            assert.equal(app.composerLive(wf.sessionIdentity()), false);
            assert.equal(first()?.id, original);
            assert(await wf.ensureLive(observe));
            const identity = wf.sessionIdentity();
            assert.notEqual(identity.serviceGeneration, currentGeneration);
            currentGeneration = target.serviceGeneration = identity.serviceGeneration;
            assert.equal(first()?.id, original);
            const composer = new client.Composer(app, identity);
            if (action === "side") assert((await composer.side("Explain this")).turnId);
            if (action === "compact")
                assert.equal((await composer.compact()).admissionState, "accepted");
            if (action === "goal")
                assert(await composer.goal(latest.goals?.revision ?? 0, "Say hello"));
            console.log("PASS cold", action);
        }
        wf.dispose();
        wf = undefined;
        assert.deepEqual(client.errors, []);
        console.log(
            "PASS NSH WS",
            client.requests.length,
            "happy path INVALID_PARAMS=0 COMMAND_FAILED=0",
        );
        const b = { windowInstanceId: uid(), committedDocumentGeneration: 1 },
            pageOrigin = "http://127.0.0.1:" + model.address().port;
        const g = await call("web.mintSurfaceBootstrap", {
            ...b,
            pageOrigin,
            surface: "settings",
            readOnly: true,
        });
        const st = await call("web.redeemSurfaceBootstrap", {
            ...b,
            bootstrapGrant: g.bootstrapGrant,
        });
        const cookie = new WebSocket(st.websocketUrl, {
            origin: pageOrigin,
            headers: { Cookie: "test=1" },
        });
        await assert.rejects(wait(once(cookie, "open")), /403/);
        const r = await child(pageOrigin, {}, st);
        const { revision: worktreeRevision } = await r("worktree.read", {
            operation: "worktreeList",
            sourceId,
        });
        const cat = await r("providers.read", { operation: "list", sourceId });
        const tr = await r("trajectory.read", { operation: "status", sourceId });
        for (const [method, args] of [
            ["library.command", { operation: "settings", key: "preventSleep", value: true }],
            [
                "worktree.command",
                {
                    operation: "worktreeSettings",
                    projectId,
                    expectedRevision: worktreeRevision,
                    branchPrefix: "scoped",
                },
            ],
            ...["default", "defaultAndApply"].map((operation) => [
                "providers.command",
                {
                    operation,
                    expectedRevision: cat.revision,
                    model: { providerId: "fixture", modelId: "two" },
                },
            ]),
            [
                "trajectory.command",
                { operation: "setEnabled", enabled: true, expectedRevision: tr.config_revision },
            ],
            ["trajectory.command", { operation: "retry" }],
        ])
            await assert.rejects(r(method, { sourceId, ...args }, { commandId: uid() }), {
                code: "FORBIDDEN",
            });
        await call("web.revokeSurfaceBootstrap", b);
        const current = await call("providers.read", { operation: "list" });
        await assert.rejects(
            call("providers.revealKey", { id: "fixture", ownerNonce, expectedRevision: "stale" }),
            { code: "TARGET_CHANGED" },
        );
        await assert.rejects(
            call("providers.revealKey", {
                id: "fixture",
                ownerNonce: uid(),
                expectedRevision: current.revision,
            }),
            { code: "FORBIDDEN" },
        );
        await assert.rejects(call("host.shellSettings.read", { expectedGeneration: uid() }), {
            code: "generationMismatch",
        });
        await assert.rejects(
            call("lifecycle.read", {
                operation: "read",
                requestId: uid(),
                desktopGeneration: uid(),
                ownerNonce,
            }),
            { code: "FORBIDDEN" },
        );
        await Promise.all([
            pref("hardwareAcceleration", !preferences.hardwareAcceleration),
            pref("terminalFontFamily", "Mono2"),
        ]);
        await pref("hardwareAcceleration", preferences.hardwareAcceleration);
        await eventually(() => client.settings.at(-1).revision >= client.settings[0].revision + 3);
        let gapReads = 0,
            restored;
        const recover = client.desktopEvents(
            client.settings[0],
            () => {
                gapReads++;
                return client.local("host.shellSettings.read", {});
            },
            (s) => (restored = s),
            () => {},
        );
        await recover([{ method: "host.shellSettings.changed", params: client.settings.at(-1) }]);
        assert.equal(gapReads, 1);
        assert.deepEqual(restored, await client.local("host.shellSettings.read", {}));
        async function useTicket(ticket, origin, denied) {
            const ws = new WebSocket(ticket.websocketUrl, { origin });
            sockets.push(() => ws.terminate());
            await wait(once(ws, "open"));
            const result = new Promise((resolve) => {
                ws.once("message", (d) => resolve(JSON.parse(d)));
                ws.once("close", () => resolve(null));
            });
            ws.send(
                JSON.stringify({
                    version: 1,
                    id: uid(),
                    method: "hello",
                    params: {
                        ticket: ticket.ticket,
                        expectedGeneration,
                        protocolVersions: [1],
                        capabilities: ["gui-read-v1"],
                    },
                }),
            );
            const reply = await wait(result);
            if (denied) assert(!reply || reply.error);
            else assert.equal(reply.result.hostId, desc.hostId);
            return ws;
        }
        const origin = "areal-nsh://app";
        const mint = () => call("web.ticket", { origin, ownerNonce });
        await useTicket(await mint(), "areal-ui://app", true);
        const ticket = await mint();
        const session = await useTicket(ticket, origin, false);
        await useTicket(ticket, origin, true);
        const close = once(session, "close");
        const unused = await mint();
        await call("web.nativeRevoke");
        await wait(close);
        await useTicket(unused, origin, true);
        console.log("PASS cookie foreign origin replay revoked parent");
        const prior = app.connectionIdentity();
        client.streams[0].terminate();
        await eventually(() => !app.connectionIdentity());
        await client.start();
        assert.notEqual(app.connectionIdentity().connectionId, prior.connectionId);
        assert.deepEqual(client.settings.at(-1), await client.local("host.shellSettings.read", {}));
        await assert.rejects(
            app.settingsRequest(target, { method: "analytics.read", params: {} }),
            { notDispatched: true },
        );
        const newId = app.connectionIdentity().connectionId;
        assert.equal(
            (await app.readNativeReceipt(commandId, "worktree.project.add", newId)).receipt
                .projectId,
            projectId,
        );
        assert.equal(
            (await app.readNativeReceipt(commandId, "plugins.importArchive", newId)).status,
            "stillUnknown",
        );
        assert.equal(client.requests.filter((m) => m === "worktree.project.add").length, 1);
        console.log("PASS reconnect fresh snapshot stale target refusal and original receipt");
        await fs.writeFile(config, "broken = [\n");
        assert.equal((await client.local("native.refreshEnv", {})).configurationError, true);
        console.log(
            "PASS scoped denial stale revision generation nonce lifecycle resync configurationError",
        );
    } finally {
        wf?.dispose();
        if (client) await client.close();
        for (const close of sockets) close();
        model.close();
        model.closeAllConnections();
        try {
            if (expectedGeneration && host.exitCode === null)
                await cli(
                    "host",
                    "stop",
                    "--expected-generation",
                    expectedGeneration,
                    "--cancel",
                    "--json",
                );
            else if (!expectedGeneration) host.kill();
            console.log("host exit", await wait(exited));
        } finally {
            if (host.exitCode === null && !host.signalCode) {
                host.kill();
                await wait(exited);
            }
            await promisify(execFile)("chmod", ["-R", "u+rwX", root]);
            await fs.rm(root, { recursive: true, force: true });
        }
    }
}

main()
    .then(() => main("vault"))
    .then(() => main("updates"))
    .then(() => {
        console.log("TOTAL", { calls, checks, events: events.length, failures });
        assert.equal(failures, 0);
    })
    .catch((e) => {
        console.error(e.stack.split("\n").slice(0, 8).join("\n"));
        process.exitCode = 1;
    });
