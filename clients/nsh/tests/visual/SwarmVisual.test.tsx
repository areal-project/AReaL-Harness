import { expect, open, test } from "nsh/test";
import { surfacePalette } from "../../ui-kit/desktopTokens";

for (const colorScheme of ["light", "dark"] as const) {
    test("Swarm inspector, wide patch and 34pt summary · " + colorScheme, async () => {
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
        await app.screenshot(path + "-overview.png");
        await app.press("id:swarm.tab.Board");
        await app.waitUntil(() => app.texts().includes("Checked both routes."));
        await app.screenshot(path + "-board.png");
        await app.press("id:swarm.tab.Members");
        await app.waitFor("id:swarm.open.reader");
        await app.screenshot(path + "-members.png");
        await app.press("id:swarm.changes.reader");
        await app.waitFor("id:swarm.patch");
        expect(app.layout("id:swarm.patch")!.width > pane.width).toBe(true);
        await app.screenshot(path + "-patch.png");
        await app.press("id:swarm.collapse");
        await app.waitFor("id:swarm.strip");
        expect(app.layout("id:swarm.strip")!.height).toBe(34);
        await app.screenshot(path + "-strip.png");
    });
}
