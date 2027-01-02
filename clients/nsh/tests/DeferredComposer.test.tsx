import { expect, open, test } from "nsh/test";
const probe = () =>
    open("./DeferredComposerProbe.tsx", { platform: "macos", width: 1120, height: 860 });
const input = "id:composer.input",
    send = "id:composer.send",
    cancel = "id:composer.deferredCancel";
const enabled = [
    send,
    "id:composer.modelMenu",
    "id:composer.effortMenu",
    "id:composer.permissionMenu",
];
test("cold ordinary edits survive live hydration, preserve the first revision and send only edits", async () => {
    const app = await probe();
    await app.type(input, "original");
    for (const id of enabled) expect(app.enabled(id)).toBe(true);
    await app.press("id:composer.modelMenu");
    await app.press("id:composer.modelOption.openai.gpt-5.4-mini");
    await app.keyboard.press("escape");
    await app.press("id:composer.effortMenu");
    await app.press("id:composer.effortOption.high");
    await app.press("id:composer.permissionMenu");
    await app.press("id:composer.permission.ask");
    await app.press("id:composer.permissionMenu");
    expect(app.enabled("id:composer.permission.fullAccess")).toBe(true);
    await app.keyboard.press("escape");
    await app.press("id:warm");
    await app.waitUntil(() => app.count("id:chat.opening") === 0);
    await app.press(send);
    await app.waitFor(cancel);
    expect(app.texts().join(" ")).toContain(
        "sent/parent/proj-composer-1/A/2/gpt-5.4-mini/high/ask/original",
    );
    await app.press("id:rejected");
    await app.waitUntil(() => app.value(input) === "original");
    await app.press(send);
    await app.waitUntil(() => app.texts().join(" ").includes("live-send"));
});
for (const result of ["accepted", "rejected", "cancelled"])
    test("deferred " + result + " settles A while editing B", async () => {
        const app = await probe();
        await app.type(input, "first");
        await app.press(send);
        await app.waitFor(cancel);
        expect(app.texts().join(" ")).toContain("sent/parent/proj-composer-1/A/2////first");
        await app.press("id:B");
        await app.type(input, "second");
        await app.press("id:" + result);
        expect(app.value(input)).toBe("second");
        await app.press("id:A");
        await app.waitUntil(() => app.enabled(send));
        expect(app.value(input) ?? "").toBe(result === "accepted" ? "" : "first");
        expect(app.count(cancel)).toBe(0);
    });
test("cancel preserves the follow-up and recalls the original without a failed row", async () => {
    const app = await probe();
    await app.type(input, "first");
    await app.press(send);
    await app.waitFor(cancel);
    await app.type(input, "second");
    await app.press(cancel);
    await app.waitUntil(() => app.count(cancel) === 0);
    expect(app.value(input)).toBe("second");
    expect(app.texts().join(" ")).toContain("cancel/parent/true");
    expect(app.texts().includes("Message not sent. Review settings and send again.")).toBe(false);
    await app.press("id:composer.recall");
    expect(app.value(input)).toContain("first");
    expect(app.value(input)).toContain("second");
});
test("restart reads a persisted worktree command without submitting twice", async () => {
    const app = await probe();
    await app.type(input, "first");
    await app.press(send);
    await app.waitFor(cancel);
    await app.press("id:restart");
    await app.press("id:connect");
    await app.waitUntil(() => app.texts().join(" ").includes("read/parent/true"));
    await app.waitFor(cancel);
    await app.press(cancel);
    await app.waitUntil(() => app.value(input) === "first");
    expect(app.texts().join(" ").split("sent/").length).toBe(2);
});
test("no revision gates send and quote fallback cannot drop a local permission downgrade", async () => {
    const app = await probe();
    await app.press("id:catalog");
    await app.type(input, "safe");
    await app.press("id:composer.permissionMenu");
    await app.press("id:composer.permission.ask");
    await app.press(send);
    await app.waitFor("id:composer.deferredGate");
    expect(app.value(input)).toBe("safe");
    await app.press("id:A");
    await app.type(input, "safe");
    await app.press("id:composer.permissionMenu");
    await app.press("id:composer.permission.ask");
    await app.press("id:warm");
    await app.waitUntil(() => app.count("id:chat.opening") === 0);
    await app.press("id:quote");
    await app.press("id:chat.quote.toComposer");
    await app.waitFor("id:chat.quote.references");
    await app.press(send);
    await app.waitFor("id:composer.deferredGate");
    expect(app.value(input)).toBe("safe");
    expect(app.texts().join(" ").includes("sent/")).toBe(false);
    expect(app.texts().join(" ").includes("quoted-send")).toBe(false);
});
for (const mode of ["unnegotiated", "archived", "side", "locked"])
    test(mode + " ignores cold composer controls", async () => {
        const app = await probe();
        await app.press("id:" + mode);
        await app.type(input, "blocked");
        for (const id of enabled) expect(app.enabled(id)).toBe(false);
        expect(app.texts().includes("GPT-5.4")).toBe(false);
    });
test("catalog only plain text can use the observed revision", async () => {
    const app = await probe();
    await app.press("id:catalog");
    await app.type(input, "hello");
    await app.press(send);
    expect(app.texts().join(" ")).toContain("sent/parent/proj-composer-1/catalog/////hello");
});

test("cold IME and blank input never dispatch, review comments cannot drop the cold delta", async () => {
    const app = await probe();
    await app.press(send);
    await app.compose(input, "ni");
    expect(app.enabled(send)).toBe(false);
    await app.compose(input, "");
    expect(app.texts().join(" ").includes("sent/")).toBe(false);
    await app.press("id:composer.permissionMenu");
    await app.press("id:composer.permission.ask");
    await app.press("id:warm");
    await app.waitUntil(() => app.count("id:chat.opening") === 0);
    await app.press("id:review");
    await app.waitFor("id:composer.deferredGate");
    expect(app.texts().join(" ").includes("quoted-send")).toBe(false);
});

test("an early permission choice survives late capabilities without suppressing full access", async () => {
    const app = await probe();
    await app.press("id:slow");
    await app.type(input, "first");
    await app.press("id:composer.permissionMenu");
    expect(app.enabled("id:composer.permission.fullAccess")).toBe(false);
    await app.press("id:composer.permission.ask");
    await app.press("id:models");
    await app.press("id:composer.permissionMenu");
    expect(app.enabled("id:composer.permission.fullAccess")).toBe(true);
    await app.keyboard.press("escape");
    await app.press(send);
    await app.waitFor(cancel);
    expect(app.texts().join(" ")).toContain("sent/parent/proj-composer-1/slow/2///ask/first");
});

test("an explicit retry on a new connection takes a fresh command and current revision", async () => {
    const app = await probe();
    await app.type(input, "retry");
    await app.press("id:composer.permissionMenu");
    await app.press("id:composer.permission.ask");
    await app.press(send);
    await app.waitFor(cancel);
    await app.press("id:rejected");
    await app.waitUntil(() => app.value(input) === "retry");
    await app.press("id:restart");
    await app.press("id:connect");
    await app.waitUntil(() => app.value(input) === "retry");
    await app.press(send);
    await app.waitFor(cancel);
    expect(app.texts().join(" ")).toContain("retry/fresh/true");
    expect(app.texts().join(" ")).toContain("sent/parent/proj-composer-1/A/8////retry");
});

test("missing and pending attachments prevent deferred writes", async () => {
    const app = await probe();
    for (const mode of ["missing", "upload"]) {
        await app.press("id:" + mode);
        await app.waitUntil(() => app.value(input) === "body");
        if (mode === "missing") expect(app.enabled(send)).toBe(false);
        else await app.press(send);
        expect(app.value(input)).toBe("body");
        expect(app.texts().join(" ").includes("sent/")).toBe(false);
    }
});

for (const id of ["child", "side", "thread-stage0-alt"]) {
    test("AppShell checks the full summary while opening " + id, async () => {
        const app = await open("./ForkHandoffProbe.tsx", { platform: "macos", width: 1120, height: 860 });
        await app.waitFor("Stage 0 Host history loaded");
        await app.press("id:open-" + id);
        await app.waitFor("id:chat.opening");
        await app.type(input, "first");
        for (const control of enabled) expect(app.enabled(control)).toBe(id === "thread-stage0-alt");
    });
}

test("persisted child is blocked only until opening and sends through live activation", async () => {
    const app = await probe();
    await app.press("id:child");
    await app.type(input, "hello");
    expect(app.enabled(send)).toBe(false);
    await app.press("id:warm");
    await app.waitUntil(() => app.count("id:chat.opening") === 0);
    expect(app.enabled(send)).toBe(true);
    await app.press(send);
    await app.waitUntil(() => app.texts().join(" ").includes("activate live-send"));
    expect(app.texts().join(" ").includes("sent/")).toBe(false);
});

test("a disconnected pending send hides Cancel and keeps status recovery", async () => {
    const app = await probe();
    await app.type(input, "first");
    await app.press(send);
    await app.waitFor(cancel);
    await app.press("id:drop");
    await app.waitFor("id:composer.deferredCheck");
    expect(app.count(cancel)).toBe(0);
});

for (const effort of ["high", "xhigh", "default"]) {
    test("cold model change keeps only supported or default effort " + effort, async () => {
        const app = await probe();
        await app.type(input, "switch");
        await app.press("id:composer.effortMenu");
        await app.press("id:composer.effortOption." + effort);
        await app.press("id:composer.modelMenu");
        await app.press("id:composer.modelOption.openai.gpt-5.4-mini");
        await app.keyboard.press("escape");
        await app.press(send);
        await app.waitFor(cancel);
        expect(app.texts().join(" ")).toContain("parameters/" + (effort !== "xhigh"));
    });
}

test("Retry loads a failed model catalog before session.open completes", async () => {
    const app = await probe();
    await app.press("id:retry");
    await app.press("id:composer.modelMenu");
    await app.waitFor("id:composer.modelCatalog.error");
    await app.press("text:Retry");
    expect(app.count("id:composer.modelGroup.openai")).toBe(1);
    expect(app.count("id:chat.opening")).toBe(1);
});

test("warm mode controls stay disabled during deferred dispatch", async () => {
    const app = await probe();
    await app.type(input, "busy");
    await app.press(send);
    await app.waitFor(cancel);
    await app.press("id:warm");
    await app.waitUntil(() => !app.count("id:chat.opening"));
    expect(app.enabled("id:composer.modeMenu")).toBe(false);
    await app.press("id:accepted");
    await app.waitUntil(() => app.enabled("id:composer.modeMenu"));
});

test("cold base permissions show effective policy", async () => {
    const app = await probe();
    expect(app.texts()).toContain("Unsupported");
    expect(app.accessibility("id:composer.permissionMenu")?.label).toContain("Permission mode unsupported");
});

test("unsaved cold edits gate live Plan changes after hydration", async () => {
    const app = await probe();
    await app.press("id:composer.permissionMenu");
    await app.press("id:composer.permission.ask");
    await app.press("id:warm");
    await app.waitUntil(() => !app.count("id:chat.opening"));
    await app.press("id:composer.modeMenu");
    await app.press("id:composer.mode.planToggle");
    expect(app.count("id:composer.deferredGate")).toBe(1);
    expect(app.texts().join(" ").includes("live-control")).toBe(false);
});

test("cold send omits absent attachment names", async () => {
    const app = await probe();
    await app.press("id:unnamed");
    await app.waitUntil(() => app.value(input) === "file");
    await app.press(send);
    await app.waitFor(cancel);
    expect(app.texts().join(" ")).toContain("name/false");
});

test("Stop before deferred acceptance follows the receipt through live hydration", async () => {
    const app = await probe();
    await app.type(input, "cold first");
    await app.press(send);
    await app.waitFor(cancel);
    await app.press("id:composer.interrupt");
    expect(app.accessibility("id:composer.interrupt")?.disabled).toBe(true);
    await app.press("id:accepted");
    await app.press("id:warm");
    await app.waitUntil(() => app.texts().join(" ").includes("stopped/turn"));
    expect(app.count(send)).toBe(0);
    await app.type(input, "wait for Stop");
    expect(app.enabled(send)).toBe(false);
    await app.keyboard.press("enter");
    expect(app.value(input)).toBe("wait for Stop");
});

for (const burst of ["cold", "live", "busy", "unknown"]) {
    test("ten text sends reach the Host in order before admission on " + burst, async () => {
        const app = await open("./DeferredComposerProbe.tsx", {
            platform: "macos", width: 1120, height: 860, host: { params: { burst } },
        });
        if (burst !== "cold") {
            await app.press("id:warm");
            await app.waitUntil(() => !app.count("id:chat.opening"));
        }
        const messages = ["same", "same", "3", "4", "5", "6", "7", "8", "9", "10"];
        for (const text of messages) {
            await app.type(input, text);
            await app.keyboard.press("enter");
            expect(app.value(input) ?? "").toBe("");
            expect(app.texts().includes("Syncing…")).toBe(false);
        }
        expect(app.texts("id:submitted").join("")).toBe(messages.join(",") + "/10");
        expect(app.count("id:composer.local.waiting")).toBe(burst === "busy" ? 10 : 9);
        const warning = "Checking whether your previous message was delivered.";
        if (burst === "unknown") await app.waitFor("text:" + warning);
        else expect(app.texts().includes(warning)).toBe(false);
    });
}

const raceProbe = (race: string) =>
    open("./DeferredComposerProbe.tsx", { platform: "macos", width: 1120, height: 860, host: { params: { race } } });

for (const race of ["active", "unknown"]) {
    test("plain text waits behind a quoted send that is " + race, async () => {
        const app = await raceProbe(race);
        await app.press("id:warm");
        await app.waitUntil(() => !app.count("id:chat.opening"));
        await app.press("id:quote");
        await app.press("id:chat.quote.toComposer");
        await app.waitFor("id:chat.quote.references");
        await app.type(input, "first");
        await app.keyboard.press("enter");
        await app.waitUntil(() => app.texts().join(" ").includes("live/first"));
        if (race === "unknown") await app.waitFor("id:composer.local.unknown");
        await app.type(input, "second");
        await app.keyboard.press("enter");
        expect(app.value(input) ?? "").toBe("");
        expect(app.texts().join(" ").includes("sent/")).toBe(false);
        expect(app.texts().join(" ").includes("live/second")).toBe(false);
        expect(app.count("id:composer.local.waiting")).toBe(1);
        if (race === "active") {
            await app.press("id:resume");
            await app.waitUntil(() => app.texts().join(" ").includes("live/first live/second"));
        }
    });
}

test("steer stays in the editor during a deferred send on a running turn", async () => {
    const app = await raceProbe("steer");
    await app.type(input, "first");
    await app.press(send);
    await app.waitFor(cancel);
    await app.press("id:warm");
    await app.waitUntil(() => !app.count("id:chat.opening"));
    await app.type(input, "second");
    expect(app.enabled(send)).toBe(false);
    await app.keyboard.press("enter");
    expect(app.value(input)).toBe("second");
    await app.press("id:accepted");
    await app.waitUntil(() => app.enabled(send));
});

test("late cancellation leaves no accepted queue row", async () => {
    const app = await raceProbe("lateCancel");
    await app.press("id:warm");
    await app.waitUntil(() => !app.count("id:chat.opening"));
    await app.type(input, "first");
    await app.press(send);
    await app.waitFor(cancel);
    expect(app.count("id:composer.local.waiting")).toBe(1);
    await app.press("id:accepted");
    expect(app.count("id:composer.local.queued")).toBe(0);
    expect(app.count("id:composer.local.waiting")).toBe(0);
});

for (const race of ["fail", "reject"]) {
    test("typing during draft storage preserves both messages on " + race, async () => {
        const app = await raceProbe(race);
        await app.type(input, "first");
        await app.keyboard.press("enter");
        if (race === "reject") {
            await app.waitFor(cancel);
            await app.press("id:rejected");
        }
        await app.waitUntil(() => app.texts().join(" ").includes("saving"));
        await app.type(input, "second");
        if (race === "fail") await app.keyboard.press("enter");
        await app.press("id:resume");
        const log = app.texts().join(" ");
        if (race === "fail") {
            expect(log.includes("////first")).toBe(false);
            expect(log).toContain("sent/parent/proj-composer-1/A/2////second");
            expect(app.value(input) ?? "").toBe("");
        } else expect(app.value(input)).toBe("second");
        expect(app.count("id:composer.recall")).toBe(1);
        await app.press("id:restart");
        await app.press("id:connect");
        await app.waitFor("id:composer.recall");
        if (race === "fail") await app.waitFor(cancel);
        else expect(app.value(input)).toBe("second");
        await app.press("id:composer.recall");
        expect(app.value(input)).toBe(race === "fail" ? "first" : "first\nsecond");
    });
}
