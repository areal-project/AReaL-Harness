import { expect, open, test } from "nsh/test";
import { surfacePalette } from "../../ui-kit/desktopTokens";

const INTERNAL_ID_LEAK_RE =
    /app_[0-9a-f]{16,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function assertNoInternalIdOrNoiseLeak(texts: string[], context: string) {
    const trimmed = texts.map((t) => t.trim()).filter(Boolean);
    for (const text of trimmed) {
        if (INTERNAL_ID_LEAK_RE.test(text)) {
            throw Error(`${context}: leaked internal ID "${text}"`);
        }
        if (text.includes("Desired —")) {
            throw Error(`${context}: leaked noisy "${text}"`);
        }
    }
    for (let i = 1; i < trimmed.length; i++) {
        if (trimmed[i].toLowerCase() === "coordinator" && trimmed[i - 1].toLowerCase() === "coordinator") {
            throw Error(`${context}: consecutive duplicate "coordinator" lines`);
        }
    }
}

for (const colorScheme of ["light", "dark"] as const) {
    test("Swarm inspector, AGY members roster, wide patch and single collapsed pill · " + colorScheme, async () => {
        const app = await open("./SwarmApp.tsx", { width: 1440, height: 900, colorScheme });
        const path = ".nsh/visual/swarm-" + colorScheme;
        await app.waitFor("id:workbench.toggle");
        await app.press("id:workbench.toggle");
        await app.waitFor("id:workbench.tab.swarm");
        await app.press("id:workbench.tab.swarm");
        await app.waitFor("id:swarm.start");
        await app.press("id:swarm.start");
        await app.waitFor("id:swarm.needsUser");
        const pane = app.layout("id:swarm.sidecar")!;
        expect(app.spanStyle("text:Needs you · 1").color.slice(0, 7)).toBe(
            surfacePalette(colorScheme).warningText,
        );
        expect(app.accessibility("id:workbench.tab.swarm")?.selected).toBe(true);
        expect(app.texts("id:workbench.tab.swarm.badge")).toEqual(["1"]);
        // Tab labels include live counts for Board and Members.
        expect(app.accessibility("id:swarm.tab.Board")?.name).toBe("Board 1");
        expect(app.accessibility("id:swarm.tab.Members")?.name).toBe("Members 2");
        expect(app.texts("id:swarm.tab.Board").join("")).toBe("Board1");
        expect(app.texts("id:swarm.tab.Members").join("")).toBe("Members2");
        assertNoInternalIdOrNoiseLeak(app.texts("id:swarm.sidecar"), `swarm-${colorScheme}-overview`);
        await app.screenshot(path + "-overview.png");
        await app.press("text:Edit plan");
        await app.waitFor("id:swarm.plan.editor");
        expect(app.layout("id:swarm.plan.editor")!.height).toBeGreaterThanOrEqual(100);
        await app.screenshot(path + "-overview-edit-plan.png");
        await app.press("text:Cancel");
        await app.waitFor("id:swarm.plan.editor", { state: "gone" });
        await app.press("id:swarm.tab.Board");
        await app.waitUntil(() => app.texts().includes("Checked both routes."));
        await app.waitFor("id:swarm.post.composer");
        expect(app.layout("id:swarm.post.text")!.height).toBeGreaterThanOrEqual(50);
        assertNoInternalIdOrNoiseLeak(app.texts("id:swarm.sidecar"), `swarm-${colorScheme}-board`);
        await app.screenshot(path + "-board.png");
        await app.press("id:swarm.tab.Members");
        await app.waitFor("id:swarm.open.reader");
        const memberTexts = app.texts("id:swarm.sidecar");
        assertNoInternalIdOrNoiseLeak(memberTexts, `swarm-${colorScheme}-members`);
        expect(memberTexts.some((t) => t.includes("gpt-6.1-terra"))).toBe(true);
        // 1A invariants: structured "+ Add member" button, calm clickable rows (>= 44pt), zero flat action links.
        expect(Math.max(0, ...(app.viewStyle("id:swarm.addMember")?.borderWidths ?? [])) > 0).toBe(true);
        expect(app.layout("id:swarm.member.row.coordinator")!.height >= 44).toBe(true);
        expect(app.layout("id:swarm.member.row.reader")!.height >= 44).toBe(true);
        const membersPanelTexts = app.texts("id:swarm.members");
        for (const flatAction of ["Open chat", "Changes", "Wake", "Interrupt", "Set model", "Retire"]) {
            expect(membersPanelTexts).not.toContain(flatAction);
        }
        // Coordinator role === memberId must render "coordinator" exactly once (no stacked or "· coordinator" duplicate).
        const coordCardText = app.texts("id:swarm.member.coordinator").join(" ");
        expect((coordCardText.match(/coordinator/gi) ?? []).length).toBe(1);
        expect(coordCardText).toContain("Working");
        // Reader retains distinct role, natural status, and effective -> desired model override.
        const readerCardText = app.texts("id:swarm.member.reader").join(" ");
        expect(readerCardText).toContain("Review");
        expect(readerCardText).toContain("Ready");
        expect(readerCardText).toContain("local / small → local / large");
        await app.screenshot(path + "-members.png");
        await app.press("id:swarm.addMember");
        await app.waitFor("id:swarm.member.brief");
        expect(app.layout("id:swarm.member.brief")!.height).toBeGreaterThanOrEqual(60);
        await app.screenshot(path + "-members-add.png");
        await app.press("text:Cancel");
        await app.waitFor("id:swarm.addMember.form", { state: "gone" });
        await app.press("id:swarm.menu.reader");
        await app.waitFor("id:swarm.changes.reader");
        await app.press("id:swarm.changes.reader");
        await app.waitFor("id:swarm.patch");
        expect(app.layout("id:swarm.patch")!.width > pane.width).toBe(true);
        await app.screenshot(path + "-patch.png");
        await app.press("id:swarm.collapse");
        await app.waitFor("id:swarm.entry");
        // 2A invariants: strictly ONE collapsed right-edge pill, ZERO bottom composer strip, ZERO raw jargon.
        expect(app.count("id:swarm.entry") + app.count("id:swarm.strip")).toBe(1);
        expect(app.count("id:swarm.strip")).toBe(0);
        expect(app.texts("id:swarm.entry").join(" ")).toContain("Swarm · Needs input");
        expect(app.texts().some((t) => t.includes("Swarm · idle") || t.includes("No open asks"))).toBe(false);
        await app.screenshot(path + "-collapsed.png");
    });
}

for (const colorScheme of ["light", "dark"] as const) {
    test("Swarm entry and native communication graph · " + colorScheme, async () => {
        const app = await open("./SwarmApp.tsx", { width: 1440, height: 900, colorScheme, storage: { scene: "graph" } });
        await app.waitFor("id:composer.input");
        await app.type("id:composer.input", "/swarm Check both routes");
        await app.press("id:composer.send");
        await app.waitFor("id:swarm.overview");
        expect(app.count("id:swarm.entry")).toBe(0);
        await app.press("id:swarm.collapse");
        await app.waitFor("id:swarm.entry");
        expect(app.count("id:swarm.entry") + app.count("id:swarm.strip")).toBe(1);
        expect(app.count("id:swarm.strip")).toBe(0);
        const pill = app.layout("id:swarm.entry")!;
        expect(pill.y + pill.height < app.layout("id:composer.card")!.y).toBe(true);
        await app.screenshot(".nsh/visual/swarm-pill-" + colorScheme + ".png");
        await app.press("id:swarm.entry");
        await app.waitFor("id:swarm.tab.Graph");
        expect(app.count("id:swarm.entry")).toBe(0);
        await app.press("id:swarm.tab.Graph");
        await app.waitFor("id:swarm.replay");
        await app.waitFor("id:swarm.node.reader");
        assertNoInternalIdOrNoiseLeak(app.texts("id:swarm.graph"), "graph");
        for (const layout of ["layered", "radial"]) {
            await app.press("id:swarm.layout." + layout);
            const canvas = app.layout("id:swarm.edges")!;
            for (const name of ["you", "coordinator", "reader", "builder", "tester", "audit", "writer"]) {
                const node = app.layout("id:swarm.node." + name)!;
                expect(node.width > 0 && node.height > 0 && node.x >= canvas.x && node.y >= canvas.y &&
                    node.x + node.width <= canvas.x + canvas.width && node.y + node.height <= canvas.y + canvas.height).toBe(true);
            }
            await app.screenshot(".nsh/visual/swarm-" + layout + "-" + colorScheme + ".png");
        }
    });
}
