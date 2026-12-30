import { expect, open, test } from "nsh/test";
import { surfacePalette } from "../ui-kit/desktopTokens";

test("Swarm is absent without negotiation", async () => {
    const app = await open("./visual/ProdChatApp.tsx", {
        platform: "macos",
        width: 1440,
        height: 900,
    });
    await app.waitFor("id:workbench.toggle");
    await app.press("id:workbench.toggle");
    expect(app.count("id:workbench.tab.swarm")).toBe(0);
    for (const id of ["toggle", "strip", "breadcrumb", "sidecar"])
        expect(app.count("id:swarm." + id)).toBe(0);
});
test("Swarm sidecar, explicit reply through live member Composer and diff", async () => {
    const app = await open("./visual/SwarmApp.tsx", {
        platform: "macos",
        width: 1440,
        height: 900,
    });
    await app.waitFor("id:workbench.toggle");
    await app.press("id:workbench.toggle");
    await app.waitFor("id:workbench.tab.swarm");
    await app.press("id:workbench.tab.swarm");
    await app.press("id:swarm.start");
    await app.waitFor("id:swarm.overview");
    await app.waitFor("id:swarm.needsUser");
    await app.press("id:swarm.tab.Board");
    await app.waitUntil(() => app.texts().includes("Checked both routes."));
    expect(app.accessibility("id:swarm.tab.Board")?.name).toBe("Board 1");
    // Topic-filtered Board views must keep the authoritative snapshot.boardSeq count.
    await app.type("label:Topic", "other");
    await app.press("text:Filter");
    await app.waitFor("text:No messages");
    expect(app.accessibility("id:swarm.tab.Board")?.name).toBe("Board 1");
    await app.press("id:swarm.reply");
    await app.waitFor("id:swarm.cancelReply");
    await app.waitFor("id:composer.input");
    await app.type("id:composer.input", "Ship it");
    await app.press("id:composer.send");
    await app.waitUntil(() => app.count("id:swarm.cancelReply") === 0);
    await app.press("id:swarm.parent");
    await app.waitUntil(() => app.count("id:swarm.breadcrumb") === 0);
    await app.press("id:swarm.tab.Members");
    await app.waitFor("id:swarm.member.reader");
    expect(app.texts().some((t) => t.includes("local / small"))).toBe(true);
    expect(app.texts().some((t) => t.includes("local / large"))).toBe(true);
    await app.press("id:swarm.changes.reader");
    await app.waitFor("id:swarm.patch");
    expect(app.texts().includes("Partial diff")).toBe(true);
    await app.press("id:swarm.collapse");
    await app.waitFor("id:swarm.quiet");
    expect(app.spanStyle("text:No open asks").color.slice(0,7)).toBe(surfacePalette("light").muted);
    await app.hover("id:swarm.strip");
    expect(app.viewStyle("id:swarm.strip")?.backgroundColor?.slice(0, 7)).toBe(surfacePalette("light").pillBg);
    await app.press("id:swarm.strip");
    await app.waitFor("id:swarm.patch");
});
test("Swarm read-only settings cannot clear policy or restore defaults", async () => {
    const app = await open("./visual/SwarmSettingsApp.tsx", {
        platform: "macos",
        width: 1120,
        height: 860,
    });
    await app.waitFor("id:settings.session.readOnly.switch");
    expect(app.accessibility("id:settings.session.readOnly.switch")?.disabled).toBe(true);
    expect(app.accessibility("id:settings.session.restoreDefaults")?.disabled).toBe(true);
    expect(app.texts().includes("This Swarm member is read only until retirement.")).toBe(true);
});

async function sidecar(scene: string, start = true) {
    const app = await open("./visual/SwarmApp.tsx", {
        platform: "macos", width: 1440, height: 900, storage: { scene },
    });
    await app.waitFor("id:workbench.toggle");
    await app.press("id:workbench.toggle");
    await app.waitFor("id:workbench.tab.swarm");
    await app.press("id:workbench.tab.swarm");
    if (start) {
        await app.press("id:swarm.start");
        await app.waitFor("id:swarm.overview");
    }
    return app;
}

for (const status of ["closed", "closing"]) {
    test("View by ID restores retired members before routing a " + status + " Swarm", async () => {
        const app = await sidecar(status, false);
        if (status === "closed") await app.press("id:sidebar.thread/proj-areal/thread-bench");
        await app.type("label:Swarm ID", "audit");
        await app.press("text:View Swarm");
        await app.waitUntil(() => !!app.count("id:swarm.overview") || !!app.count("id:swarm.error"));
        expect(app.count("id:swarm.error")).toBe(0);
        await app.press("id:swarm.tab.Members");
        await app.press("text:Retired (2)");
        await app.waitFor("id:swarm.member.coordinator");
        await app.waitFor("id:swarm.member.reader");
        expect(app.count("text:Retire")).toBe(0);
    });
}

test("Member push updates controls without losing either Set model draft field", async () => {
    const app = await sidecar("draft");
    await app.press("id:swarm.tab.Members");
    await app.press("text:Set model >> nth=1");
    await app.type("label:Provider ID", "-new");
    await app.type("label:Model ID", "-new");
    await app.press("text:Interrupt");
    await app.waitUntil(() => app.count("text:Wake") === 2);
    expect(app.value("label:Provider ID")).toBe("local-new");
    expect(app.value("label:Model ID")).toBe("large-new");
    await app.press("text:Save");
    await app.waitUntil(() => app.texts().some((t) => t.includes("local-new / large-new")));
});

test("Unbound failed member can retire while starting member cannot", async () => {
    const app = await sidecar("blocked");
    await app.press("id:swarm.tab.Members");
    await app.waitFor("id:swarm.member.pending");
    expect(app.count("text:Wake")).toBe(0);
    expect(app.count("text:Interrupt")).toBe(1);
    expect(app.count("text:Set model")).toBe(1);
    expect(app.count("text:Retire")).toBe(1);
    await app.press("text:Retire");
    await app.waitFor("text:Retired (1)");
    expect(app.count("id:swarm.member.reader")).toBe(0);
    expect(app.count("id:swarm.member.pending")).toBe(1);
});

test("Board starts its initial read during pending attach refresh", async () => {
    const app = await sidecar("pending");
    await app.press("id:swarm.tab.Board");
    await app.waitUntil(() => app.texts().includes("Checked both routes."));
});
test("Member navigation preempts pending attach refresh", async () => {
    const app = await sidecar("pending");
    await app.press("id:swarm.tab.Members");
    await app.press("id:swarm.open.reader");
    await app.waitFor("id:swarm.breadcrumb");
    await app.press("id:swarm.parent");
    await app.waitUntil(() => !app.count("id:swarm.breadcrumb"));
});

for (const scene of ["worktree", "ungrouped"]) {
    test("Settings inspects the active " + scene + " member absent from sidebar", async () => {
        const app = await sidecar(scene);
        await app.press("id:swarm.tab.Members");
        await app.press("id:swarm.open.reader");
        await app.waitFor("id:swarm.breadcrumb");
        if (scene === "worktree") await app.keyboard.press("mod+,");
        else await app.press("id:surface.settings");
        await app.waitUntil(() => app.windowIds().includes("native-settings") ||
            app.texts().includes("Reconnect to open management view"));
        expect(app.windowIds()).toContain("native-settings");
        await app.waitFor("id:settings.nav.session");
        await app.press("id:settings.nav.session");
        const project = scene === "worktree" ? "project-worktree" : "proj-areal";
        await app.waitFor("text:" + project + " / thread-unlisted");
    });
}
test("Tasks opens from a worktree member absent from sidebar", async () => {
    const app = await sidecar("worktree");
    await app.press("id:swarm.tab.Members");
    await app.press("id:swarm.open.reader");
    await app.waitFor("id:swarm.breadcrumb");
    await app.press("id:surface.tasks");
    await app.waitFor("id:native.tasks.root");
});

test("Switching threads drops stale closed error and reopen action", async () => {
    const app = await sidecar("reopen", false);
    await app.press("id:swarm.start");
    await app.waitFor("text:SWARM_CLOSED");
    await app.waitFor("text:Start new Swarm");
    const other = "id:sidebar.thread/proj-areal/thread-bench";
    const initial = app.viewStyle(other)?.backgroundColor;
    await app.press(other);
    await app.waitUntil(() => app.viewStyle(other)?.backgroundColor !== initial);
    await app.waitFor("id:swarm.start");
    expect(app.count("id:swarm.error")).toBe(0);
    expect(app.count("text:Start new Swarm")).toBe(0);
});
test("Direct send displays the message without an Error prefix and keeps the draft", async () => {
    const app = await sidecar("send-error");
    await app.press("id:swarm.tab.Members");
    await app.press("id:swarm.open.reader");
    await app.waitFor("id:swarm.breadcrumb");
    await app.type("id:composer.input", "keep this");
    await app.press("id:composer.send");
    await app.waitFor("id:chat.error");
    expect(app.texts()).toContain("Member send failed");
    expect(app.value("id:composer.input")).toBe("keep this");
});

test("Swarm patch owns its width without changing the next tab's expand state", async () => {
    const app = await sidecar("worktree");
    await app.press("id:swarm.tab.Members");
    await app.press("id:swarm.changes.reader");
    await app.waitFor("id:swarm.patch");
    expect(app.count("id:workbench.expand")).toBe(0);
    await app.press("id:workbench.tab.files");
    expect(app.layout("id:inspector.root")!.width).toBe(620);
    await app.press("id:workbench.expand");
    expect(app.layout("id:inspector.root")!.width).toBe(656);
    await app.press("id:workbench.tab.swarm");
    expect(app.count("id:workbench.expand")).toBe(0);
    await app.press("id:workbench.tab.files");
    await app.press("id:workbench.expand");
    expect(app.layout("id:inspector.root")!.width).toBe(620);
});
