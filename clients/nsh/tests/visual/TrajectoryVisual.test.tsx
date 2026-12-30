import { expect, open, test } from "nsh/test";
for (const colorScheme of ["light", "dark"] as const) {
    test("native trajectory split and nested tools · " + colorScheme, async () => {
        const app = await open("../TrajectoryProbe.tsx", {
            width: 1240,
            height: 760,
            colorScheme,
            storage: { scene: colorScheme === "light" ? "default" : "zh" },
        });
        await app.waitFor("id:trace.agent.review");
        await app.press("id:trace.agent.review");
        await app.waitFor("id:trace.row.worker:review:a");
        await app.press("id:trace.row.main:one:tool:call");
        await app.waitFor("id:trace.content.summary");
        await app.press("id:trace.filter");
        await app.waitFor("id:trace.filters");
        await app.hover("id:trace.row.main:one:a");
        await app.wait(250);
        await app.screenshot(".nsh/visual/trajectory-" + colorScheme + ".png");
        const ledger = app.layout("id:trace.ledger")!,
            inspector = app.layout("id:trace.inspector")!;
        expect(
            ledger.width > 500 &&
                inspector.width >= 300 &&
                ledger.x + ledger.width <= inspector.x + 1,
        ).toBe(true);
        expect(app.layout("id:trace.tab.result")!.clipped).toBe(false);
    });
}
