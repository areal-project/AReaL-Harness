import { expect, open, test } from "nsh/test";
import { surfacePalette } from "../ui-kit/desktopTokens";

test("Swarm is absent without negotiation", async () => {
    const app = await open("./visual/ProdChatApp.tsx", {
        platform: "macos",
        width: 1440,
        height: 900,
    });
    await app.waitFor("id:changes.toggle");
    for (const id of ["toggle", "strip", "breadcrumb", "sidecar"])
        expect(app.count("id:swarm." + id)).toBe(0);
});
test("Swarm sidecar, explicit reply through live member Composer and diff", async () => {
    const app = await open("./visual/SwarmApp.tsx", {
        platform: "macos",
        width: 1440,
        height: 900,
    });
    await app.waitFor("id:swarm.toggle");
    await app.press("id:swarm.toggle");
    await app.press("id:swarm.start");
    await app.waitFor("id:swarm.overview");
    await app.waitFor("id:swarm.needsUser");
    await app.press("id:swarm.tab.Board");
    await app.waitUntil(() => app.texts().includes("Checked both routes."));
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
