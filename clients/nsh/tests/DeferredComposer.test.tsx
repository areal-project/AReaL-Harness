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
