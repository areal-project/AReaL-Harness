import { expect, open, test } from "nsh/test";
import { WindowFocusGuard } from "../shared/focusGuard";
import {
    InputQueue,
    Output,
    Session,
    StartRejected,
    reconcile,
} from "../features/terminal/session";
import { terminalOptions } from "../features/terminal/TerminalPane";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
test("terminal tabs retain sessions, cap starts and tear down only their own PTY", async () => {
    const app = await open("./TerminalTabsProbe.tsx", { platform: "macos", width: 680, height: 420 });
    await app.waitFor("start1");
    await app.press("id:terminal.add");
    await app.waitFor("start1,start2");
    await app.press("id:terminal.tab.1");
    await app.press("id:terminal.close");
    await app.waitFor("start1,start2,stop1");
    expect(app.count("id:terminal.tab.2")).toBe(1);
    for (let i = 3; i <= 4; i++) {
        await app.press("id:terminal.add");
        expect(app.count("id:terminal.tab." + i)).toBe(1);
        await app.waitUntil(() => app.texts().some(t => t.endsWith("start" + i)));
    }
    await app.press("id:terminal.add");
    await app.waitFor("id:terminal.tab.1");
    expect(app.enabled("id:terminal.add")).toBe(false);
    await app.press("Terminate");
    await app.waitFor("settling");
    await app.press("Settle");
    await app.waitFor("start1,start2,stop1,start3,start4,reaping,confirmed,start5");
    expect(app.count("id:terminal.failure")).toBe(0);
    await app.press("Unmount");
    await app.waitUntil(() => app.texts().some(t => t.split(",").length === 12));
    const events = app.texts().find(t => t.startsWith("start1"))!.split(",");
    expect(events.filter(e => e.startsWith("stop")).sort()).toEqual(["stop1","stop2","stop3","stop4","stop5"]);
});
test("immediate reuse at the four-tab limit waits for termination, settlement and Core reap", async () => {
    const app = await open("./TerminalTabsProbe.tsx", { platform: "macos", width: 680, height: 420 });
    for (let i = 1; i <= 4; i++) {
        if (i > 1) await app.press("id:terminal.add");
        await app.waitUntil(() => app.texts().some(t => t.endsWith("start" + i)));
    }
    await app.press("id:terminal.tab.1");
    await app.press("id:terminal.close");
    await app.waitFor("start1,start2,start3,start4,stop1");
    await app.press("id:terminal.add");
    await app.waitFor("id:terminal.tab.1");
    await app.press("Terminate");
    await app.waitFor("settling");
    expect(app.texts()).toContain("start1,start2,start3,start4,stop1");
    await app.press("Settle");
    await app.waitFor("start1,start2,start3,start4,stop1,reaping,confirmed,start5");
    expect(app.count("id:terminal.failure")).toBe(0);
});
function fixture() {
    let text = "";
    const output = new Output("g", (s) => (text += s));
    const feed = (bytes: number[], gap = false, closed = false) =>
        output.accept({
            dataBase64: btoa(String.fromCharCode(...bytes)),
            gap,
            truncated: false,
            closed,
            exitCode: null,
            streamGeneration: "g",
            seq: output.cursor.seq + 1,
            byteCursor: output.cursor.byteCursor + bytes.length,
        });
    return { feed, text: () => text };
}
test("terminal streams split UTF-8 without composing keystrokes", () => {
    expect(terminalOptions.sendComposing).toBe(false);
    const f = fixture();
    for (const b of new TextEncoder().encode("中文测试")) f.feed([b]);
    f.feed([], false, true);
    expect(f.text()).toBe("中文测试");
});
test("terminal discards pending bytes on gap and flushes at EOF", () => {
    const f = fixture();
    f.feed([0xe4, 0xb8]);
    f.feed([65], true);
    f.feed([0xe4], false, true);
    expect(f.text()).toBe("\r\n[Output gap]\r\nA�");
});
test("terminal serializes writes and merges only adjacent resize events", async () => {
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let sentB!: () => void;
    const bWritten = new Promise<void>((resolve) => (sentB = resolve));
    const queue = new InputQueue(
        async (value) => {
            calls.push("cols" in value ? String(value.cols) : atob(value.dataBase64));
            if (calls.length === 1) await gate;
            if (calls.at(-1) === "b") sentB();
        },
        () => {
            throw Error("input failed");
        },
    );
    const resize = (cols: number) => queue.resize({ cols, rows: 24 });
    queue.write("一");
    resize(10);
    resize(20);
    queue.write("b");
    resize(30);
    resize(40);
    // Observe dispatch boundaries directly, independent of timer scheduling under load.
    await Promise.resolve();
    expect(calls.length).toBe(1);
    release();
    await bWritten;
    expect(calls.slice(1).join()).toBe("20,b");
    await delay(55);
    expect(calls.slice(1).join()).toBe("20,b,40");
    resize(50);
    queue.close();
    queue.write("c");
    await delay(70);
    expect(calls.length).toBe(4);
});
test("terminal discards queued suffixes on write failure, fences further writes across resize, and resumes only on explicit recovery", async () => {
    const writes: string[] = [];
    const resizes: number[] = [];
    const errors: Array<{ op: string; detail: string }> = [];
    const successes: string[] = [];
    let rejectPrefix!: (error: Error) => void;
    let firstWrite = true;
    const session = new Session(
        { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} },
        "write-fence",
        { projectId: "p", threadId: "t" },
        () => ({
            async call(operation: string, raw: string) {
                const params = JSON.parse(raw);
                if (operation === "processStart") {
                    return JSON.stringify({ leaseId: "l1", streamGeneration: "g1" });
                }
                if (operation === "processRead") {
                    await new Promise<void>(() => {});
                }
                if (operation === "processWrite") {
                    const decoded = atob(params.dataBase64);
                    writes.push(decoded);
                    if (firstWrite) {
                        firstWrite = false;
                        await new Promise<void>((_, reject) => {
                            rejectPrefix = reject;
                        });
                    }
                    return '{"accepted":true}';
                }
                if (operation === "processResize") {
                    resizes.push(params.cols);
                    return '{"accepted":true}';
                }
                return '{"accepted":true}';
            },
            close() {},
        }),
        () => {},
        () => {},
        undefined,
        (operation, detail) => errors.push({ op: operation, detail }),
        (operation) => successes.push(operation ?? "unknown"),
    );

    await session.start();
    // 1. Queue prefix "echo " (in-flight) followed by already-queued suffix "pwd\n"
    session.input.write("echo ");
    session.input.write("pwd\n");
    await delay(10);
    expect(writes).toEqual(["echo "]);

    // Reject only the prefix: queued suffix "pwd\n" must be discarded and never dispatched
    rejectPrefix(new Error("PTY write EPIPE"));
    await delay(20);
    expect(writes).toEqual(["echo "]);
    expect(errors).toEqual([{ op: "processWrite", detail: "PTY write EPIPE" }]);

    // Further writes while fenced must be blocked
    session.input.write("whoami\n");
    await delay(10);
    expect(writes).toEqual(["echo "]);

    // 2. An unrelated successful processResize must NOT lift the input fence
    session.input.resize({ cols: 120, rows: 32 });
    await delay(70);
    expect(resizes).toEqual([120]);
    expect(successes).toEqual(["processResize"]);
    session.input.write("still-blocked\n");
    await delay(10);
    expect(writes).toEqual(["echo "]);

    // 3. Explicit user recovery lifts the fence and allows subsequent fresh input
    session.input.resumeWrites();
    await delay(10);
    expect(writes).toEqual(["echo "]);
    session.input.write("date\n");
    await delay(20);
    expect(writes).toEqual(["echo ", "date\n"]);

    // 4. Multi-chunk (>8192B) paste: if chunk 1 fails, chunk 2 must never dispatch
    const chunkCalls: number[] = [];
    const chunkQueue = new InputQueue(
        async (value) => {
            if ("dataBase64" in value) {
                chunkCalls.push(atob(value.dataBase64).length);
                if (chunkCalls.length === 1) throw new Error("chunk 1 failed");
            }
        },
        () => {},
    );
    chunkQueue.write("x".repeat(9000));
    await delay(20);
    expect(chunkCalls).toEqual([8192]);
    chunkQueue.resumeWrites();
    await delay(20);
    expect(chunkCalls).toEqual([8192]);
    chunkQueue.write("ok");
    await delay(20);
    expect(chunkCalls).toEqual([8192, 2]);
    chunkQueue.close();
    await session.stop();
});
test("terminal persists before dispatch and reconnect only checks original cleanup", async () => {
    const target = { projectId: "p", threadId: "t" };
    let pending: string | null = null;
    const store = {
        getItem: async () => pending,
        setItem: async (_: string, id: string) => {
            pending = id;
        },
        removeItem: async () => {
            pending = null;
        },
    };
    const calls: string[] = [];
    let receipt: object = {};
    const connect = () => ({
        async call(op: string, params: string) {
            const request = JSON.parse(params);
            expect(request.requestId).toBe(pending);
            calls.push(op);
            if (op === "processStart") throw Error("lost reply");
            return JSON.stringify(receipt);
        },
        close() {},
    });
    const session = new Session(
        store,
        "key",
        target,
        connect,
        () => {},
        () => {},
    );
    await session.start().catch(() => session.stop());
    const original = await store.getItem();
    expect(!!original).toBe(true);
    for (receipt of [
        {},
        { confirmed: false, result: { closed: true } },
        { confirmed: true, result: { closed: false } },
        { confirmed: true, result: { closed: true, cleanupConfirmed: false } },
    ]) {
        expect(await reconcile(store, "key", target, connect)).toBe(false);
        expect(await store.getItem()).toBe(original);
    }
    receipt = { confirmed: true, result: { closed: true } };
    expect(await reconcile(store, "key", target, connect)).toBe(true);
    expect(await store.getItem()).toBe(null);
    expect(calls.join()).toBe(
        "processStart,processSubmission,processSubmission,processSubmission,processSubmission,processSubmission",
    );
});

test("terminal keeps a newer request when an old cleanup reply arrives late", async () => {
    let pending = "old";
    const store = {
        getItem: async () => pending,
        setItem: async () => {},
        removeItem: async () => {
            pending = "";
        },
    };
    const connect = () => ({
        async call() {
            pending = "new";
            return JSON.stringify({ confirmed: true, result: { closed: true } });
        },
        close() {},
    });
    expect(await reconcile(store, "race", { projectId: "p", threadId: "t" }, connect)).toBe(false);
    expect(pending).toBe("new");
});

async function consume(push: boolean, gap: boolean, loseReply = false) {
    const calls: string[] = [];
    let text = "";
    let done!: () => void;
    const ended = new Promise<void>((resolve) => (done = resolve));
    let seq = 0;
    let byteCursor = 0;
    const chunks = gap
        ? [
              [0xe4, 0xb8],
              [0xad, 0xe4],
              [0xb8, 0xad, 0xe6, 0x96, 0x87],
          ]
        : [[0xe4], [0xb8], [0xad]];
    const session = new Session(
        { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} },
        "stream",
        { projectId: "p", threadId: "t" },
        () => ({
            async call(operation: string, params: string) {
                const p = JSON.parse(params);
                calls.push(operation);
                if (operation === "processStart")
                    return JSON.stringify({ streamGeneration: "g", leaseId: "l" });
                if (operation === "processTerminate") return '{"accepted":true}';
                if (p.byteCursor !== byteCursor || p.seq !== seq || p.streamGeneration !== "g")
                    throw Error("Watermark mismatch");
                if (operation === "processSubscribe") {
                    if (loseReply) throw Error("Lost response");
                    return JSON.stringify({ accepted: push });
                }
                if (operation === "processAck") {
                    if (!text.includes("[Output gap]") && gap) throw Error("Early ACK");
                    return '{"accepted":true}';
                }
                const bytes = chunks[seq++];
                const skipped = gap && seq === 2;
                byteCursor += bytes.length + (skipped ? 90000 : 0);
                return JSON.stringify({
                    streamGeneration: "g",
                    seq,
                    byteCursor,
                    gap: skipped,
                    truncated: skipped,
                    closed: seq === 3,
                    exitCode: seq === 3 ? 7 : null,
                    dataBase64: btoa(String.fromCharCode(...bytes)),
                });
            },
            close() {},
        }),
        (s) => {
            text += s;
        },
        () => done(),
    );
    await session.start();
    await ended;
    return { text, calls: calls.join() };
}
test("terminal hands the pull watermark to push and acknowledges decoded pages", async () => {
    const result = await consume(true, false);
    expect(result.calls).toBe(
        "processStart,processRead,processSubscribe,nextOutput,processAck,nextOutput,processTerminate",
    );
    expect(result.text).toBe("中\r\n[Exit code 7]\r\n");
});
test("terminal resets incomplete UTF-8 on push overflow then decodes Chinese", async () => {
    const result = await consume(true, true);
    expect(result.text).toBe(
        "\r\n[Output gap]\r\n\r\n[Output truncated]\r\n中文\r\n[Exit code 7]\r\n",
    );
});
test("terminal falls back only on explicit lack of push capability", async () => {
    const result = await consume(false, false);
    expect(result.calls).toBe(
        "processStart,processRead,processSubscribe,processRead,processRead,processTerminate",
    );
    expect(result.text).toBe("中\r\n[Exit code 7]\r\n");
    const lost = await consume(true, false, true);
    expect(lost.calls).toBe("processStart,processRead,processSubscribe,processTerminate");
});

test("terminal rejects duplicate, foreign and silently skipped output", () => {
    const output = new Output("g", () => {});
    const page = {
        seq: 1,
        byteCursor: 1,
        streamGeneration: "g",
        gap: false,
        truncated: false,
        closed: false,
        exitCode: null,
        dataBase64: btoa("a"),
    };
    output.accept(page);
    for (const invalid of [
        page,
        { ...page, seq: 2, byteCursor: 3 },
        { ...page, seq: 2, byteCursor: 1, gap: true },
        { ...page, seq: 2, byteCursor: 2, streamGeneration: "other" },
    ]) {
        let rejected = false;
        try {
            output.accept(invalid);
        } catch {
            rejected = true;
        }
        expect(rejected).toBe(true);
    }
    expect(output.cursor.seq).toBe(1);
});

function pendingStart() {
    let pending: string | null = null;
    return {
        getItem: async () => pending,
        setItem: async (_: string, id: string) => {
            pending = id;
        },
        removeItem: async () => {
            pending = null;
        },
    };
}

test("terminal frees only a definitely unstarted request and explains why", async () => {
    const store = pendingStart();
    for (const reason of ["connect", "NOT_SENT", "FORBIDDEN", "COMMAND_FAILED"]) {
        const session = new Session(
            store,
            "rejected",
            { projectId: "p", threadId: "t" },
            () => {
                if (reason === "connect") throw Error("offline");
                return {
                    async call() {
                        return JSON.stringify({ startRejected: reason });
                    },
                    close() {},
                };
            },
            () => {},
            () => {},
        );
        const error = await session.start().catch((e: Error) => e);
        session.stop();
        expect(await store.getItem()).toBe(null);
        expect(error instanceof StartRejected && error.code).toBe(
            reason === "connect" ? "NOT_SENT" : reason,
        );
        expect(error instanceof StartRejected && !!error.message).toBe(true);
    }
});

test("terminal refuses ambiguous start responses even after remount", async () => {
    const target = { projectId: "p", threadId: "t" };
    for (const result of [
        { startRejected: "SUBMISSION_UNKNOWN" },
        { startRejected: "internalError" },
        { startRejected: "COMMAND_FAILED", leaseId: "l" },
    ]) {
        const store = pendingStart();
        const calls: string[] = [];
        const connect = () => ({
            async call(op: string) {
                calls.push(op);
                return JSON.stringify(op === "processStart" ? result : { confirmed: false });
            },
            close() {},
        });
        const create = () =>
            new Session(
                store,
                "unknown",
                target,
                connect,
                () => {},
                () => {},
            );
        const first = create();
        await first.start().catch(() => first.stop());
        const original = await store.getItem();
        expect(!!original).toBe(true);
        expect(await reconcile(store, "unknown", target, connect)).toBe(false);
        const second = create();
        await second.start().catch(() => second.stop());
        expect(await store.getItem()).toBe(original);
        expect(calls.join()).toBe("processStart,processSubmission");
    }
});

test("terminal only clears a structured retry when dispatch was never possible", async () => {
    for (const [response, shouldClear] of [
        [
            {
                startRejected: "NOT_SENT",
                enteredPossibleDispatchZone: false,
                stage: "connect",
                code: "NOT_SENT",
            },
            true,
        ],
        [
            {
                startRejected: "NOT_SENT",
                enteredPossibleDispatchZone: true,
                stage: "processStart",
                code: "NOT_SENT",
            },
            false,
        ],
        [
            {
                startRejected: "SUBMISSION_UNKNOWN",
                enteredPossibleDispatchZone: true,
                stage: "processStart",
                code: "SUBMISSION_UNKNOWN",
                hostSubcode: "TRANSPORT_LOST_AFTER_DISPATCH",
            },
            false,
        ],
    ] as const) {
        const store = pendingStart();
        const session = new Session(
            store,
            "structured",
            { projectId: "p", threadId: "t" },
            () => ({
                async call() {
                    return JSON.stringify(response);
                },
                close() {},
            }),
            () => {},
            () => {},
        );
        const error = await session.start().catch((e: Error) => e);
        session.stop();
        expect(error instanceof StartRejected).toBe(true);
        if (shouldClear) expect(await store.getItem()).toBe(null);
        else expect(await store.getItem()).not.toBe(null);
    }
});

test("terminal waits for Core cleanup after terminate and checks only the original start", async () => {
    const store = pendingStart();
    const target = { projectId: "p", threadId: "t" };
    const calls: string[] = [];
    let checks = 0;
    let closeCount = 0;
    const connect = () => ({
        async call(op: string, raw: string) {
            expect(JSON.parse(raw).requestId).toBe(await store.getItem());
            calls.push(op);
            if (op === "processStart") return '{"leaseId":"l","streamGeneration":"g"}';
            if (op === "processRead")
                return '{"streamGeneration":"g","seq":1,"byteCursor":0,"closed":true,"dataBase64":"","exitCode":0}';
            if (op === "processTerminate") return '{"accepted":true}';
            return JSON.stringify({ confirmed: true, result: { closed: ++checks === 3 } });
        },
        close() {
            closeCount++;
        },
    });
    let finish!: (value: boolean | PromiseLike<boolean>) => void;
    const settled = new Promise<boolean>((resolve) => (finish = resolve));
    const session = new Session(
        store,
        "async",
        target,
        connect,
        () => {},
        (id) => {
            finish(reconcile(store, "async", target, connect, undefined, id));
        },
    );
    await session.start();
    expect(await settled).toBe(true);
    expect(await store.getItem()).toBe(null);
    expect(closeCount).toBe(2);
    expect(calls.join()).toBe(
        "processStart,processRead,processTerminate,processSubmission,processSubmission,processSubmission",
    );
});

test("terminal disposal cancels scheduled and in-flight cleanup without reconnecting", async () => {
    const store = pendingStart();
    await store.setItem("dispose", "original");
    for (const phase of ["before", "during", "backoff"]) {
        const lifetime = new AbortController();
        let attempts = 0;
        let closes = 0;
        const connect = () => ({
            async call() {
                attempts++;
                setTimeout(() => lifetime.abort(), 5);
                if (phase === "during") return new Promise<string>(() => {});
                return '{"confirmed":false}';
            },
            close() {
                closes++;
            },
        });
        if (phase === "before") lifetime.abort();
        const check = reconcile(
            store,
            "dispose",
            { projectId: "p", threadId: "t" },
            connect,
            lifetime.signal,
            "original",
        );
        expect(await check).toBe(false);
        expect(attempts).toBe(phase === "before" ? 0 : 1);
        expect(closes).toBe(attempts);
        expect(await store.getItem()).toBe("original");
    }
});

test("terminal bounded retries leave unresolved cleanup pending", async () => {
    const store = pendingStart();
    await store.setItem("timeout", "original");
    let count = 0;
    const connect = () => ({
        async call() {
            count++;
            return '{"confirmed":false,"result":{"closed":true}}';
        },
        close() {},
    });
    const target = { projectId: "p", threadId: "t" };
    expect(await reconcile(store, "timeout", target, connect, undefined, "original")).toBe(false);
    expect(count).toBe(6);
    expect(await store.getItem()).toBe("original");
});

test("terminal focus respects responder, IME and thread changes while starting", () => {
    const guard = new WindowFocusGuard("main", {
        keyWindowId: () => "main",
        isAppActive: () => true,
    });
    guard.setActiveThread("t");
    const token = guard.captureToken();
    let focused = 0;
    const restore = () => guard.restoreIfSafe(token, () => focused++, "terminal");
    for (const area of ["find", "composer", "palette", "side"] as const) {
        guard.setFirstResponder(area);
        restore();
    }
    guard.setFirstResponder("other");
    guard.setComposing(true);
    restore();
    expect(focused).toBe(0);
    guard.setComposing(false);
    restore();
    guard.setActiveThread("next");
    restore();
    expect(focused).toBe(1);
});

test("attach stage code survives the bridge without clearing ambiguous starts", async () => {
    for (const [stage, code] of [
        ["connect", "SOCKET_UNAVAILABLE"],
        ["hello", "IDENTITY_MISMATCH"],
        ["capability", "LOCAL_TERMINAL_UNAVAILABLE"],
        ["attach", "ATTACH_FAILED"],
        ["secret", "ATTACH_FAILED"],
    ]) {
        const store = pendingStart();
        const session = new Session(
            store,
            "rejected",
            { projectId: "p", threadId: "t" },
            () => ({
                async call() {
                    return JSON.stringify({ startRejected: "NOT_SENT", stage, code });
                },
                close() {},
            }),
            () => {},
            () => {},
        );
        const error = await session.start().catch((e) => String(e.message));
        expect(String(error).includes(`${stage}/${code}`)).toBe(stage !== "secret");
        expect((await store.getItem()) === null).toBe(stage !== "secret");
        session.stop();
    }
});

test("terminal accepts older Host preflight and all settled codes, and rejects untrusted metadata", async () => {
    for (const [stage, code] of [
        ["connect", "SOCKET_UNAVAILABLE"], ["hello", "HELLO_FAILED"],
        ["hello", "IDENTITY_MISMATCH"], ["capability", "LOCAL_TERMINAL_UNAVAILABLE"],
        ["attach", "ATTACH_FAILED"],
    ]) {
        const result = await rejectedStart({ startRejected: "NOT_SENT", stage, code });
        expect(result.error.code).toBe("NOT_SENT");
        expect(result.error.enteredPossibleDispatchZone).toBe(false);
        expect(result.pending).toBe(null);
    }
    for (const code of ["FORBIDDEN", "INVALID_PARAMS", "CORE_INCOMPATIBLE", "CAPACITY_EXCEEDED", "RESOURCE_UNAVAILABLE", "COMMAND_FAILED"]) {
        for (const value of [{ startRejected: code }, { startRejected: code, stage: "processStart", enteredPossibleDispatchZone: true, code }]) {
            const result = await rejectedStart(value);
            expect(result.pending).toBe(null);
            expect(result.error.code).toBe(code);
            expect(result.error.enteredPossibleDispatchZone).toBe(true);
        }
    }
    for (const extra of [{ hostSubcode: "/private/secret" }, { hostSubcode: "INVALID_TERMINAL_ARGS" }, { stage: "secret" }, { code: "NOT_SENT" }, { env: "secret" }]) {
        const result = await rejectedStart({ startRejected: "COMMAND_FAILED", stage: "processStart", code: "COMMAND_FAILED", enteredPossibleDispatchZone: true, ...extra });
        expect(result.error.message.includes("secret")).toBe(false);
        expect(result.error.code).toBe("SUBMISSION_UNKNOWN");
        expect(result.pending).not.toBe(null);
    }
});

async function rejectedStart(value: object) {
    const store = pendingStart();
    const session = new Session(store, "rejected", { projectId: "p", threadId: "t" },
        () => ({ async call() { return JSON.stringify(value); }, close() {} }), () => {}, () => {});
    const error = await session.start().catch((e: Error) => e);
    session.stop();
    if (!(error instanceof StartRejected)) throw Error("expected start rejection");
    return { error, pending: await store.getItem() };
}

test("pane recovery: pending terminal shows progress then offers retry on service rejection", async () => {
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos", width: 680, height: 480, storage: { hold: "1", reject: "1" },
  });
  await app.waitFor("start1");
  expect(app.texts()).toContain("Starting terminal…");
  await app.press("Ready");
  await app.waitFor("Terminal service unavailable");
  await app.press("id:terminal.start");
  await app.waitFor("start1,ready1,start2");
  await app.waitFor("id:terminal.statusDot");
});

test("pane recovery: unexpected storage error gives explicit terminal retry", async () => {
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos", width: 680, height: 480, storage: { storageError: "1" },
  });
  await app.waitFor("write blocked");
  await app.waitFor("id:terminal.diagnostic");
  await app.press("id:terminal.start");
  await app.waitFor("write blocked,start1");
  await app.waitFor("id:terminal.statusDot");
});

test("rapid plus queues the second start until the first window has a lease", async () => {
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos", width: 680, height: 420, storage: { hold: "1" },
  });
  await app.waitFor("start1");
  await app.press("id:terminal.add");
  await app.waitFor("id:terminal.tab.2");
  await delay(50);
  expect(app.texts()).toContain("start1");
  await app.press("Ready");
  await app.waitFor("start1,ready1,start2");
  await app.waitUntil(() => app.count("id:terminal.statusDot") === 2);
  expect(app.count("id:terminal.failure")).toBe(0);
});

test("an unknown terminal start is retried only on user action after checking the original cleanup", async () => {
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos", width: 680, height: 480, storage: { unknown: "1" },
  });
  await app.waitFor("start1,unconfirmed");
  await app.press("id:terminal.check");
  await app.waitFor("start1,unconfirmed,unconfirmed");
  expect(app.count("id:terminal.start")).toBe(0);
  await app.press("Confirm cleanup");
  await app.press("id:terminal.check");
  await app.waitFor("id:terminal.start");
  expect(app.texts()).toContain("start1,unconfirmed,unconfirmed,confirmed");
  await app.press("id:terminal.start");
  await app.waitFor("id:terminal.statusDot");
  expect(app.texts()).toContain("start1,unconfirmed,unconfirmed,confirmed,start2");
});

test("closing a queued tab never dispatches its start", async () => {
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos", width: 680, height: 480, storage: { hold: "1" },
  });
  await app.waitFor("start1");
  await app.press("id:terminal.add");
  await app.waitFor("id:terminal.tab.2");
  await app.press("id:terminal.close");
  await app.press("Ready");
  await app.waitFor("id:terminal.statusDot");
  expect(app.texts()).toContain("start1,ready1");
});

test("Check again after an exited terminal and unconfirmed cleanup allows explicit restart", async () => {
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos", width: 680, height: 480, storage: { exit: "1" },
  });
  await app.waitFor("start1,stop1");
  await app.press("Terminate");
  await app.waitFor("settling");
  await app.press("Settle");
  await app.waitFor("Check again");
  expect(app.count("id:terminal.start")).toBe(0);
  await app.press("Confirm cleanup");
  await app.press("id:terminal.check");
  await app.waitFor("id:terminal.exit.label");
  expect(app.count("id:terminal.start")).toBe(1);
  expect(app.texts().join("").includes("start2")).toBe(false);
  await app.press("id:terminal.start");
  await app.waitFor("id:terminal.statusDot");
  expect(app.texts().join("")).toContain("confirmed,start2");
});

test("switching projects with the same thread ID isolates tabs and restores the original lock", async () => {
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos", width: 680, height: 580, storage: { unknown: "1" },
  });
  await app.waitFor("start1,unconfirmed");
  await app.press("id:terminal.add");
  await app.waitFor("start1,unconfirmed,start2");
  await app.press("id:terminal.tab.1");
  await app.press("Switch project");
  expect(app.count("id:terminal.tab.2")).toBe(0);
  await app.waitUntil(() => app.texts().some(t => t.includes("other3")));
  await app.waitFor("id:terminal.statusDot");
  expect(app.count("id:terminal.failure")).toBe(0);
  await app.press("Switch project");
  await app.waitFor("id:terminal.check");
  const events = app.texts().find(t => t.startsWith("start1"))!;
  expect(events.split(",").filter(e => e === "unconfirmed").length).toBe(2);
  expect(events.includes("start4")).toBe(false);
});

test("checking a pending start shows progress, Host refusal and only unlocks on closed proof", async () => {
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos", width: 680, height: 580, storage: { unknown: "1", holdCheck: "1" },
  });
  await app.waitFor("start1,unconfirmed");
  await app.press("id:terminal.check");
  await app.waitFor("start1,unconfirmed,checking");
  expect(app.texts()).toContain("Checking terminal…");
  await app.press("Deny check");
  await app.waitUntil(() => app.texts().some(t => t.includes("Permission denied by Host.")));
  expect(app.count("id:terminal.start")).toBe(0);
  await app.press("Confirm cleanup");
  await app.press("id:terminal.check");
  await app.waitFor("Cleanup confirmed");
  expect(app.texts()).toContain("start1,unconfirmed,checking,confirmed");
  expect(app.count("id:terminal.start")).toBe(1);
});

test("AppShell returns to a persisted lock and a successful manual check does not replay start", async () => {
  const key = JSON.stringify(["areal:nsh", "host-native-test", "local-desktop", "terminal", "proj-areal", "thread-main"]);
  const app = await open("./StandaloneShellProbe.tsx", {
    platform: "macos", width: 1120, height: 860, storage: { scene: "terminal", [key]: "prior" },
  });
  await app.waitFor("Loaded thread thread-main");
  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.tab.terminal");
  await app.press("id:workbench.tab.terminal");
  await app.waitFor("id:terminal.check");
  await app.press("id:sidebar.thread/B/thread-beta");
  const check = "check/prior/proj-areal/thread-main";
  const switched = check + ",start/B/thread-beta";
  await app.waitFor(switched);
  expect(app.count("id:terminal.check")).toBe(0);
  await app.press("id:sidebar.thread/proj-areal/thread-main");
  await app.waitFor(switched + "," + check);
  await app.press("id:release");
  await app.press("id:terminal.check");
  await app.waitFor("id:terminal.start");
  expect(app.texts()).toContain(switched + "," + check + "," + check);
  await app.press("id:terminal.start");
  await app.waitUntil(() => app.texts().some(t => t.endsWith("start/proj-areal/thread-main")));
});

test("Check submission retries owner settlement before history and waits for explicit restart", async () => {
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos", width: 680, height: 580, storage: { unknown: "1", retrySettle: "1" },
  });
  await app.waitFor("start1,pending");
  await app.press("id:terminal.check");
  await app.waitFor("start1,pending,retry");
  expect(app.count("id:terminal.start")).toBe(0);
  await app.press("Confirm cleanup");
  await app.press("id:terminal.check");
  await app.waitFor("Cleanup confirmed");
  expect(app.texts()).toContain("start1,pending,retry,retry,confirmed");
  await app.press("id:terminal.start");
  await app.waitFor("id:terminal.statusDot");
  expect(app.texts()).toContain("start1,pending,retry,retry,confirmed,start2");
});

test("focusRequest refocuses an already-visible running TerminalPane without restarting PTY", async () => {
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos", width: 680, height: 520, storage: { recordWrite: "1" },
  });
  await app.waitFor("start1");
  await app.waitFor("id:terminal.statusDot");

  // Move focus to sibling input and type into it.
  await app.type("id:probe.siblingInput", "abc");
  expect(app.value("id:probe.siblingInput")).toBe("abc");

  // Increment focusRequest while TerminalPane is already visible -> focuses terminal without restarting PTY.
  await app.press("id:probe.refocusTerminal");
  await app.keyboard.press("z");
  await app.waitUntil(() => app.texts().some((t) => t.includes("write1:z")));
  expect(app.value("id:probe.siblingInput")).toBe("abc");
  const events = app.texts().find((t) => t.startsWith("start1"))!.split(",");
  expect(events.filter((e) => e.startsWith("start")).length).toBe(1);
});

test("terminal creation receiving settled RESOURCE_UNAVAILABLE never traps in reconciliation and retries cleanly", async () => {
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos",
    width: 680,
    height: 480,
    storage: { throwResourceUnavailable: "1" },
  });
  await app.waitFor("id:terminal.start");
  expect(app.count("id:terminal.reconcile-hint")).toBe(0);
  expect(app.count("id:terminal.check")).toBe(0);
  expect(app.texts()).toContain("Terminal service unavailable");
  await app.press("id:terminal.start");
  await app.waitFor("start1,start2");
  await app.waitFor("id:terminal.statusDot");
  expect(app.count("id:terminal.failure")).toBe(0);
});

test("stale terminal request hitting read-only RESOURCE_UNAVAILABLE preserves stored request and lets user open another slot", async () => {
  const key = JSON.stringify(["areal:nsh", "h", "u", "terminal", "p", "t"]);
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos",
    width: 680,
    height: 480,
    storage: { [key]: "stale-req-1", checkResourceUnavailable: "1" },
  });
  await app.waitFor("checkUnavailable");
  await app.waitFor("id:terminal.check");
  expect(app.count("id:terminal.reset")).toBe(0);
  expect(app.count("id:terminal.start")).toBe(0);
  expect(app.texts()).toContain("The requested resource is unavailable.");
  await app.press("id:probe.readStored");
  await app.waitFor("text:stored:stale-req-1");
  // Opening another slot starts cleanly while slot 1 stays tracked.
  await app.press("id:terminal.add");
  await app.waitFor("checkUnavailable,start1");
  await app.waitFor("id:terminal.statusDot");
  await app.press("id:probe.readStored");
  await app.waitFor("text:stored:stale-req-1");
});

test("reconcile clears stale terminal request when processSubmission confirms definite rejection", async () => {
  const key = JSON.stringify(["areal:nsh", "h", "u", "terminal", "p", "t"]);
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos",
    width: 680,
    height: 480,
    storage: { [key]: "stale-rejected-1", checkConfirmedRejected: "1" },
  });
  await app.waitFor("checkRejected");
  await app.waitFor("id:terminal.start");
  expect(app.count("id:terminal.reconcile-hint")).toBe(0);
  expect(app.count("id:terminal.check")).toBe(0);
  await app.press("id:terminal.start");
  await app.waitFor("checkRejected,start1");
  await app.waitFor("id:terminal.statusDot");
});

test("live terminal confirmation during reconciliation blocks reset across repeated live checks", async () => {
  const key = JSON.stringify(["areal:nsh", "h", "u", "terminal", "p", "t"]);
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos",
    width: 680,
    height: 480,
    storage: { [key]: "live-req-1", checkLive: "1" },
  });
  await app.waitFor("checkLive");
  await app.waitFor("id:terminal.check");
  expect(app.count("id:terminal.reset")).toBe(0);
  expect(app.count("id:terminal.start")).toBe(0);
  await app.press("id:terminal.check");
  await app.waitFor("checkLive,checkLive");
  expect(app.count("id:terminal.reset")).toBe(0);
  expect(app.count("id:terminal.start")).toBe(0);
});

test("live terminal followed by inconclusive check preserves stored request UUID and blocks duplicate start", async () => {
  const key = JSON.stringify(["areal:nsh", "h", "u", "terminal", "p", "t"]);
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos",
    width: 680,
    height: 480,
    storage: { [key]: "live-req-inconclusive", checkSequence: "live,unconfirmed" },
  });
  await app.waitFor("checkLive");
  await app.waitFor("id:terminal.check");
  expect(app.count("id:terminal.reset")).toBe(0);
  expect(app.count("id:terminal.start")).toBe(0);
  await app.press("id:terminal.check");
  await app.waitFor("checkLive,checkUnconfirmed");
  expect(app.count("id:terminal.reset")).toBe(0);
  expect(app.count("id:terminal.start")).toBe(0);
  await app.press("id:probe.readStored");
  await app.waitFor("text:stored:live-req-inconclusive");
  const events = app.texts().find((t) => t.startsWith("checkLive"))!.split(",");
  expect(events.filter((e) => e.startsWith("start")).length).toBe(0);
});

test("live terminal followed by RESOURCE_UNAVAILABLE read error preserves stored request UUID and blocks duplicate start", async () => {
  const key = JSON.stringify(["areal:nsh", "h", "u", "terminal", "p", "t"]);
  const app = await open("./TerminalTabsProbe.tsx", {
    platform: "macos",
    width: 680,
    height: 480,
    storage: { [key]: "live-req-unavailable", checkSequence: "live,unavailable" },
  });
  await app.waitFor("checkLive");
  await app.waitFor("id:terminal.check");
  expect(app.count("id:terminal.reset")).toBe(0);
  expect(app.count("id:terminal.start")).toBe(0);
  await app.press("id:terminal.check");
  await app.waitFor("checkLive,checkUnavailable");
  expect(app.count("id:terminal.reset")).toBe(0);
  expect(app.count("id:terminal.start")).toBe(0);
  await app.press("id:probe.readStored");
  await app.waitFor("text:stored:live-req-unavailable");
  const events = app.texts().find((t) => t.startsWith("checkLive"))!.split(",");
  expect(events.filter((e) => e.startsWith("start")).length).toBe(0);
});
