import { expect, open, test } from "nsh/test";

for (const colorScheme of ["dark", "light"] as const) {
    test("Swarm live UX polish visual proof · " + colorScheme, async () => {
        const app = await open("./SwarmApp.tsx", {
            platform: "macos",
            width: 1440,
            height: 900,
            colorScheme,
            storage: { scene: "polish" },
        });
        await app.waitFor("id:workbench.toggle");
        await app.press("id:workbench.toggle");
        await app.waitFor("id:workbench.tab.swarm");
        await app.press("id:workbench.tab.swarm");
        await app.press("id:swarm.start");
        await app.waitFor("id:swarm.plan.structured");
        await app.waitFor("id:chat.swarmWakeNotice.u-swarm-wake");
        await app.waitFor("id:shell.notice");

        const toast = app.layout("id:shell.notice")!;
        const workbench = app.layout("id:workbench.container")!;
        expect(toast.x + toast.width).toBeLessThanOrEqual(workbench.x);

        await app.screenshot(`.nsh/visual/swarm-polish-${colorScheme}.png`);
    });
}
