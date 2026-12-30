const assert = require("node:assert/strict");
const { randomUUID: uid } = require("node:crypto");
const { once, on } = require("node:events");
const WebSocket = require("ws");

// Host compatibility probe for existing web clients. No NSH transport participates.
exports.checkScopedSettings = async function ({
    call, channel, wait, sockets, expectedGeneration, hostId, pageOrigin, projectId, sourceId,
}) {
    const b = { windowInstanceId: uid(), committedDocumentGeneration: 1 };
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
    const ws = new WebSocket(st.websocketUrl, { origin: pageOrigin });
    sockets.push(() => ws.terminate());
    const stream = on(ws, "message");
    await wait(once(ws, "open"));
    const r = channel(
        "settings",
        (x) => ws.send(x),
        async () => (await stream.next()).value[0],
        true,
    );
    const hello = await r("hello", {
        ticket: st.scopedWsTicket ?? st.ticket,
        expectedGeneration,
        protocolVersions: [1],
        capabilities: ["gui-read-v1", "gui-write-v1", "surface-v2"],
    });
    assert.equal(hello.generation, expectedGeneration);
    assert.equal(hello.hostId, hostId);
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
};
