import { expect, open, test } from "nsh/test";
import { localizedStatus } from "../shared/i18n";
import { resolveSwarmLogicalProjectId } from "../features/swarm/desktop";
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
    await app.type("id:composer.input", "/sw");
    expect(app.count("id:composer.candidate.command.swarm")).toBe(0);
    for (const id of ["toggle", "strip", "breadcrumb", "sidecar", "entry"])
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
    // 1A: No flat 4-link action row rendered inside Members before opening the overflow menu.
    const memberTexts = app.texts("id:swarm.members");
    for (const flatAction of ["Open chat", "Changes", "Wake", "Interrupt", "Set model", "Retire"]) {
        expect(memberTexts).not.toContain(flatAction);
    }
    await app.press("id:swarm.menu.reader");
    await app.waitFor("id:swarm.changes.reader");
    await app.press("id:swarm.changes.reader");
    await app.waitFor("id:swarm.patch");
    await app.waitFor("id:swarm.changes.reader", { state: "gone" });
    expect(app.texts().includes("Partial diff")).toBe(true);
    await app.press("id:swarm.collapse");
    await app.waitFor("id:swarm.entry");
    // 2A: Strictly one collapsed entry pill (no duplicate bottom composer strip).
    expect(app.count("id:swarm.entry") + app.count("id:swarm.strip")).toBe(1);
    expect(app.count("id:swarm.strip")).toBe(0);
    expect(app.texts("id:swarm.entry").join(" ")).toContain("Swarm · 1 running");
    expect(app.texts().some((t) => t.includes("No open asks") || t.includes("Swarm · idle"))).toBe(false);
    await app.hover("id:swarm.entry");
    expect(app.viewStyle("id:swarm.entry")?.backgroundColor?.slice(0, 7)).toBe(surfacePalette("light").pillBg);
    await app.press("id:swarm.entry");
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

test("Swarm retirement updates member tab count and collapses to single entry pill", async () => {
    const app = await sidecar("draft");
    await app.press("id:swarm.tab.Members");
    await app.press("id:swarm.menu.reader");
    await app.waitFor("id:swarm.retire.reader");
    await app.press("id:swarm.retire.reader");
    await app.waitFor("text:Retired (1)");
    expect(app.accessibility("id:swarm.tab.Members")?.name).toBe("Members 1");
    await app.press("id:swarm.collapse");
    await app.waitFor("id:swarm.entry");
    expect(app.count("id:swarm.entry") + app.count("id:swarm.strip")).toBe(1);
    expect(app.count("id:swarm.strip")).toBe(0);
    expect(app.texts("id:swarm.entry").join(" ")).toContain("Swarm · Needs input");
    expect(app.texts().some((t) => t.includes(" · open") || t.includes("Swarm · idle") || t.includes("No open asks"))).toBe(false);
});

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
        await app.press("id:swarm.menu.reader");
        await app.waitFor("id:swarm.changes.reader");
        expect(app.count("id:swarm.retire.reader")).toBe(0);
    });
}

test("Member push updates controls without losing either Set model draft field", async () => {
    const app = await sidecar("draft");
    await app.press("id:swarm.tab.Members");
    await app.press("id:swarm.menu.reader");
    await app.waitFor("id:swarm.setModel.reader");
    await app.press("id:swarm.setModel.reader");
    await app.waitFor("id:swarm.modelEditor.reader");
    await app.type("label:Provider ID", "-new");
    await app.type("label:Model ID", "-new");
    await app.press("id:swarm.menu.coordinator");
    await app.waitFor("id:swarm.control.coordinator");
    expect(app.texts("id:swarm.control.coordinator").join("")).toContain("Interrupt");
    await app.press("id:swarm.control.coordinator");
    await app.waitUntil(() => app.texts("id:swarm.member.coordinator").join(" ").includes("Ready"));
    await app.press("id:swarm.menu.coordinator");
    await app.waitFor("id:swarm.control.coordinator");
    expect(app.texts("id:swarm.control.coordinator").join("")).toContain("Wake");
    await app.press("id:swarm.menu.coordinator");
    expect(app.value("label:Provider ID")).toBe("local-new");
    expect(app.value("label:Model ID")).toBe("large-new");
    await app.press("text:Save");
    await app.waitUntil(() => app.texts().some((t) => t.includes("local-new / large-new")));
});

test("Unbound failed member can retire while starting member cannot", async () => {
    const app = await sidecar("blocked");
    await app.press("id:swarm.tab.Members");
    await app.waitFor("id:swarm.member.pending");
    // Unbound starting member cannot run controls or retire.
    await app.press("id:swarm.menu.pending");
    await app.waitFor("id:swarm.changes.pending");
    expect(app.count("id:swarm.control.pending")).toBe(0);
    expect(app.count("id:swarm.setModel.pending")).toBe(0);
    expect(app.count("id:swarm.retire.pending")).toBe(0);
    await app.press("id:swarm.menu.pending");
    // Coordinator has Interrupt + Set model, never Retire.
    await app.press("id:swarm.menu.coordinator");
    await app.waitFor("id:swarm.control.coordinator");
    expect(app.texts("id:swarm.control.coordinator").join("")).toContain("Interrupt");
    expect(app.count("id:swarm.setModel.coordinator")).toBe(1);
    expect(app.count("id:swarm.retire.coordinator")).toBe(0);
    await app.press("id:swarm.menu.coordinator");
    // Unbound failed member can still retire via overflow menu.
    await app.press("id:swarm.menu.reader");
    await app.waitFor("id:swarm.retire.reader");
    expect(app.count("id:swarm.control.reader")).toBe(0);
    expect(app.count("id:swarm.setModel.reader")).toBe(0);
    await app.press("id:swarm.retire.reader");
    await app.waitFor("text:Retired (1)");
    expect(app.count("id:swarm.member.reader")).toBe(0);
    expect(app.count("id:swarm.member.pending")).toBe(1);
});

test("Shift-left 1A+2A guardrails: single collapsed entry pill, zero jargon, calm clickable member rows", async () => {
    const app = await sidecar("ready");
    // Overview has calm copy (never "No open asks") and natural status ("Ready", never "idle").
    await app.waitFor("id:swarm.quiet");
    expect(app.texts("id:swarm.sidecar").join(" ")).toContain("Ready");
    expect(app.texts().some((t) => t.includes("No open asks") || t.includes("Swarm · idle"))).toBe(false);
    // Members tab: clickable AGY rows, structured "+ Add member" button, zero flat 4-link action bars.
    await app.press("id:swarm.tab.Members");
    await app.waitFor("id:swarm.member.row.coordinator");
    expect(Math.max(0, ...(app.viewStyle("id:swarm.addMember")?.borderWidths ?? [])) > 0).toBe(true);
    expect(app.layout("id:swarm.member.row.coordinator")!.height >= 44).toBe(true);
    expect(app.layout("id:swarm.member.row.reader")!.height >= 44).toBe(true);
    const membersPanelText = app.texts("id:swarm.members");
    for (const flatAction of ["Open chat", "Changes", "Wake", "Interrupt", "Set model", "Retire"]) {
        expect(membersPanelText).not.toContain(flatAction);
    }
    const membersText = app.texts("id:swarm.sidecar");
    expect(membersText.some((t) => t.trim().toLowerCase() === "waiting" || t.trim().toLowerCase() === "idle")).toBe(false);
    expect(membersText.some((t) => t.includes("Ready"))).toBe(true);
    // Primary row click opens the member chat directly.
    await app.press("id:swarm.open.reader");
    await app.waitFor("id:swarm.breadcrumb");
    await app.press("id:swarm.parent");
    await app.waitUntil(() => app.count("id:swarm.breadcrumb") === 0);
    // Collapsed Swarm renders strictly ONE calm right-edge pill with zero raw protocol jargon.
    await app.press("id:swarm.collapse");
    await app.waitFor("id:swarm.entry");
    expect(app.count("id:swarm.entry") + app.count("id:swarm.strip")).toBe(1);
    expect(app.count("id:swarm.entry")).toBe(1);
    expect(app.count("id:swarm.strip")).toBe(0);
    expect(app.count("id:swarm.entry.attention")).toBe(0);
    expect(app.texts("id:swarm.entry").join(" ")).toContain("Swarm · Ready");
    for (const text of app.texts()) {
        expect(text).not.toContain("Swarm · idle");
        expect(text).not.toContain("No open asks");
        expect(text).not.toContain("· open");
    }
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
    await app.press("id:swarm.menu.reader");
    await app.waitFor("id:swarm.changes.reader");
    await app.press("id:swarm.changes.reader");
    await app.waitFor("id:swarm.patch");
    expect(app.count("id:workbench.expand")).toBe(0);
    await app.press("id:workbench.tab.files");
    expect(app.layout("id:inspector.root")!.width).toBe(540);
    await app.press("id:workbench.expand");
    expect(app.layout("id:inspector.root")!.width).toBe(656);
    await app.press("id:workbench.tab.swarm");
    expect(app.count("id:workbench.expand")).toBe(0);
    await app.press("id:workbench.tab.files");
    await app.press("id:workbench.expand");
    expect(app.layout("id:inspector.root")!.width).toBe(540);
});

async function composer(scene = "command", draft = false) {
    const app = await open("./visual/SwarmApp.tsx", {
        platform: "macos", width: 1440, height: 900, storage: { scene },
    });
    await app.waitFor("id:composer.input");
    if (draft) await app.press("id:sidebar.newConversation");
    const input = draft ? "id:draft.composer.input" : "id:composer.input";
    const send = draft ? "id:draft.composer.send" : "id:composer.send";
    await app.waitFor(input);
    return { app, input, send };
}

for (const draft of [false, true]) {
    const kind = draft ? "draft" : "chat";
    test("Swarm command binds before sending the brief in " + kind, async () => {
        const { app, input, send } = await composer("command", draft);
        await app.type(input, "/sw");
        await app.waitFor("id:composer.candidate.command.swarm");
        await app.press("id:composer.candidate.command.swarm");
        expect(app.value(input)).toBe("/swarm ");
        await app.type(input, "Check both routes");
        await app.waitUntil(() => app.accessibility(send)?.disabled === false);
        await app.press(send);
        await app.waitFor("id:swarm.overview");
        expect(app.count("id:swarm.sidecar")).toBe(1);
        expect(app.count("id:swarm.entry")).toBe(0);
        await app.waitFor("text:Coordinator received the brief");
        await app.type("id:composer.input", "/swarm Check both routes");
        await app.press("id:composer.send");
        await app.waitFor("text:Coordinator received a second brief");
        expect(app.count("id:swarm.entry")).toBe(0);
        await app.press("id:swarm.tab.Members");
        await app.press("id:swarm.open.reader");
        await app.waitFor("id:swarm.breadcrumb");
        await app.type("id:composer.input", "/sw");
        expect(app.count("id:composer.candidate.command.swarm")).toBe(0);
    });
    test("Bare Swarm command opens the workbench in " + kind, async () => {
        const { app, input, send } = await composer("command", draft);
        await app.type(input, "/swarm");
        await app.waitFor("id:composer.candidate.command.swarm");
        await app.waitUntil(() => app.accessibility(send)?.disabled === false);
        await app.keyboard.press("Enter");
        await app.waitFor("id:swarm.overview");
        expect(app.value("id:composer.input")).toBe("");
        expect(app.count("id:chat.error")).toBe(0);
    });
    test("Failed Swarm open preserves the " + kind + " command", async () => {
        const { app, input, send } = await composer("reopen", draft);
        await app.type(input, "/swarm keep this");
        await app.waitUntil(() => app.accessibility(send)?.disabled === false);
        await app.press(send);
        await app.waitFor(draft ? "id:draft.error" : "id:chat.error");
        expect(app.texts().some(t => t.includes("This Swarm is closed."))).toBe(true);
        expect(app.value(input)).toBe("/swarm keep this");
    });
}

test("Graph loads messages, replays and opens member details", async () => {
    const app = await sidecar("graph");
    await app.press("id:swarm.tab.Graph");
    await app.waitFor("id:swarm.replay");
    await app.press("id:swarm.replay");
    await app.press("id:swarm.next");
    await app.press("id:swarm.layout.radial");
    await app.press("id:swarm.node.reader");
    await app.waitFor("text:Ship the patch?");
    await app.press("id:swarm.menu.reader");
    await app.waitFor("id:swarm.changes.reader");
    await app.press("id:swarm.changes.reader");
    await app.waitFor("id:swarm.patch");
});

test("Board stays readable without post access", async () => {
    const app = await sidecar("no-post");
    await app.press("id:swarm.tab.Board");
    await app.waitFor("text:Checked both routes.");
    expect(app.count("id:swarm.post.text")).toBe(0);
    expect(app.count("id:swarm.post")).toBe(0);
});

for (const failed of [false, true]) {
    test("Board topic and mentions on " + (failed ? "failure" : "success"), async () => {
        const app = await sidecar(failed ? "post-error" : "post");
        await app.press("id:swarm.tab.Board");
        await app.type("label:Post topic", "api");
        await app.type("id:swarm.post.text", "Check @reader, @reader");
        await app.press("id:swarm.post");
        if (failed) {
            await app.waitFor("id:swarm.error");
            expect(app.texts().some(t => t.includes("Board post failed"))).toBe(true);
            expect(app.value("id:swarm.post.text")).toBe("Check @reader, @reader");
        } else {
            await app.waitFor("text:Check @reader, @reader");
            expect(app.value("id:swarm.post.text")).toBe("");
            expect(app.accessibility("id:swarm.tab.Board")?.name).toBe("Board 2");
        }
    });
}

test("stale first open keeps the newly created Swarm selected and clears the draft", async () => {
    const { app, input, send } = await composer("stale", true);
    await app.type(input, "/swarm Check both routes");
    await app.waitUntil(() => app.accessibility(send)?.disabled === false);
    await app.press(send);
    await app.waitFor("id:swarm.overview");
    expect(app.value("id:composer.input")).toBe("");
    for (const id of ["draft.phase.created", "draft.error", "chat.error", "swarm.error"])
        expect(app.count("id:" + id)).toBe(0);
    await app.waitFor("text:Coordinator received the brief");
    expect(app.texts().some(t => /selection changed|serviceGeneration|Creation notice/i.test(t))).toBe(false);
});

test("Board unified composer, filter submit/clear, and multiline member Brief editor", async () => {
    const app = await sidecar("post");
    await app.press("id:swarm.tab.Board");
    await app.waitFor("id:swarm.post.composer");
    await app.waitUntil(() => app.texts().includes("Checked both routes."));
    expect(app.layout("id:swarm.post.text")!.height).toBeGreaterThanOrEqual(50);
    expect(app.count("id:swarm.board.filter")).toBe(1);
    expect(app.count("id:swarm.board.filter.clear")).toBe(0);

    // Filter submits on Enter and restores all topics when cleared.
    await app.type("label:Topic", "other");
    await app.waitFor("id:swarm.board.filter.clear");
    await app.keyboard.press("Enter");
    await app.waitFor("text:No messages");
    await app.press("id:swarm.board.filter.clear");
    await app.waitUntil(() => app.texts().includes("Checked both routes."));
    expect(app.value("label:Topic")).toBe("");
    expect(app.count("id:swarm.board.filter.clear")).toBe(0);

    // Members -> Add member renders a multiline Brief textarea and Cancel closes cleanly.
    await app.press("id:swarm.tab.Members");
    await app.waitFor("id:swarm.addMember");
    await app.press("id:swarm.addMember");
    await app.waitFor("id:swarm.member.brief");
    expect(app.layout("id:swarm.member.brief")!.height).toBeGreaterThanOrEqual(60);
    await app.type("label:Brief", "Line one");
    expect(app.value("label:Brief")).toBe("Line one");
    await app.press("text:Cancel");
    await app.waitFor("id:swarm.addMember.form", { state: "gone" });
});

test("generation diagnostics stay out of localized notices", () => {
    for (const raw of ["Project serviceGeneration mismatch", "generation mismatch", "Creation notice"])
        for (const locale of ["en", "zh-CN"] as const)
            expect(localizedStatus("Error: " + raw, locale)).toBe(localizedStatus("RESYNC_REQUIRED", locale));
});

test("resolveSwarmLogicalProjectId normalizes nested worktree parents to root logical project", () => {
    const projects = [
        { projectId: "proj-root" },
        { projectId: "proj-wt-parent", logicalProjectId: "proj-root" },
    ];
    expect(resolveSwarmLogicalProjectId("proj-wt-parent", projects)).toBe("proj-root");
    expect(resolveSwarmLogicalProjectId("proj-root", projects)).toBe("proj-root");
    expect(resolveSwarmLogicalProjectId("proj-unknown", projects)).toBe("proj-unknown");
    expect(resolveSwarmLogicalProjectId(undefined, projects)).toBeUndefined();
});

test("Add member smart workspaceMode toggle defaults writable members to Isolated worktree and respects manual override", async () => {
    const app = await sidecar("worktree-isolation");
    await app.press("id:swarm.tab.Members");
    await app.waitFor("id:swarm.addMember");

    // 1. Default Read only = true -> Isolated worktree = false; toggling Read only OFF auto-checks Isolated worktree.
    await app.press("id:swarm.addMember");
    await app.waitFor("id:swarm.add.worktree");
    expect(app.accessibility("id:swarm.add.readOnly")?.checked).toBe("true");
    expect(app.accessibility("id:swarm.add.worktree")?.checked).toBe("false");
    await app.press("id:swarm.add.readOnly");
    await app.waitUntil(() => app.accessibility("id:swarm.add.worktree")?.checked === "true");
    // Flipping Read only back ON while untouched flips Isolated worktree back OFF.
    await app.press("id:swarm.add.readOnly");
    await app.waitUntil(() => app.accessibility("id:swarm.add.worktree")?.checked === "false");
    // Flip Read only OFF again -> auto-checks Isolated worktree -> submit sends workspaceMode: "worktree".
    await app.press("id:swarm.add.readOnly");
    await app.waitUntil(() => app.accessibility("id:swarm.add.worktree")?.checked === "true");
    await app.type("label:Name", "coder1");
    await app.type("label:Role", "Build");
    await app.type("label:Brief", "Implement feature");
    await app.press("id:swarm.member.start");
    await app.waitFor("id:probe.spawns");
    expect(app.texts("id:probe.spawns").join("\n")).toContain(
        JSON.stringify({ name: "coder1", readOnly: false, workspaceMode: "worktree", contextMode: "fresh" }),
    );

    // 2. Re-opening resets defaults; explicitly unchecking Isolated worktree after Read only OFF submits "inherit".
    await app.press("id:swarm.addMember");
    await app.waitFor("id:swarm.add.worktree");
    expect(app.accessibility("id:swarm.add.readOnly")?.checked).toBe("true");
    expect(app.accessibility("id:swarm.add.worktree")?.checked).toBe("false");
    await app.press("id:swarm.add.readOnly");
    await app.waitUntil(() => app.accessibility("id:swarm.add.worktree")?.checked === "true");
    await app.press("id:swarm.add.worktree");
    await app.waitUntil(() => app.accessibility("id:swarm.add.worktree")?.checked === "false");
    await app.type("label:Name", "coder2");
    await app.type("label:Role", "Patch");
    await app.type("label:Brief", "Edit in place");
    await app.press("id:swarm.member.start");
    await app.waitUntil(() => app.texts("id:probe.spawns").join("\n").includes('"coder2"'));
    expect(app.texts("id:probe.spawns").join("\n")).toContain(
        JSON.stringify({ name: "coder2", readOnly: false, workspaceMode: "inherit", contextMode: "fresh" }),
    );
});

test("Worktree member cards show branch badges, suppress empty sidebar worktree rows, and Review & land opens Changes with LandingBar", async () => {
    const app = await sidecar("worktree-isolation");
    // Empty Swarm worktree project rows are hidden from the left sidebar while main projects remain visible.
    const sidebarText = app.texts("id:sidebar.projects").join(" ");
    expect(sidebarText).toContain("AReaL-Harness");
    expect(sidebarText).not.toContain("task-builder");
    expect(sidebarText).not.toContain("task-setup");

    await app.press("id:swarm.tab.Members");
    await app.waitFor("id:swarm.worktree.builder");
    expect(app.texts("id:swarm.worktree.builder").join(" ")).toContain("wt-111122223333 · Merged");
    expect(app.texts("id:swarm.worktree.setupper").join(" ")).toContain("wt-444455556666 · Setting up");
    expect(app.count("id:swarm.worktree.coordinator")).toBe(0);
    expect(app.count("id:swarm.worktree.reader")).toBe(0);

    // Inherited member menu does not offer Review & land; worktree member menu offers both Changes and Review & land.
    await app.press("id:swarm.menu.reader");
    await app.waitFor("id:swarm.changes.reader");
    expect(app.count("id:swarm.land.reader")).toBe(0);
    await app.press("id:swarm.menu.reader");

    await app.press("id:swarm.menu.builder");
    await app.waitFor("id:swarm.land.builder");
    expect(app.count("id:swarm.changes.builder")).toBe(1);
    await app.press("id:swarm.land.builder");

    // Review & land drills into the member and opens the right-pane Changes tab with Track A2 LandingBar.
    await app.waitFor("id:swarm.breadcrumb");
    expect(app.texts("id:swarm.breadcrumb").join(" ")).toContain("builder");
    expect(app.texts("id:workspace.title").join(" ")).toBe("builder");
    expect(app.texts("id:workspace.project").join(" ")).toContain("AReaL-Harness");
    await app.waitFor("id:worktree.landing");
    expect(app.texts("id:worktree.landing").join(" ")).toContain("wt-111122223333");
    expect(app.texts("id:worktree.precheckStatus").join(" ")).toBe("Merged");
    expect(app.accessibility("id:workbench.tab.changes")?.selected).toBe(true);
});

test("Swarm opened inside an existing worktree normalizes domain.worktree.watch scope to root logicalProjectId", async () => {
    const app = await sidecar("nested-worktree");
    await app.press("id:swarm.tab.Members");
    await app.waitFor("id:swarm.worktree.builder");
    expect(app.texts("id:swarm.worktree.builder").join(" ")).toContain("wt-111122223333 · Merged");
    expect(app.texts("id:probe.watchScopes").join(",")).toContain("proj-areal");
    expect(app.count("id:swarm.worktree.reader")).toBe(0);
});
