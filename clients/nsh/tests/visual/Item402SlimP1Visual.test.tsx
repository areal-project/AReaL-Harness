import { expect, open, test } from "nsh/test";

const OUT = ".nsh/visual";

for (const theme of ["dark", "light"] as const) {
  test(`Item 402 Slim P1 visual capture: assistant footer calm at rest and hover-reveal with zero layout jump (${theme})`, async () => {
    const app = await open("../Item402SlimP1Probe.tsx", {
      platform: "macos",
      width: 960,
      height: 820,
      colorScheme: theme,
      host: { params: { scene: "footer-calm" } },
    });

    const completedRow = "id:chat.turn/turn-completed/a-completed";
    const completedFooter = "id:chat.assistantFooter.chat.turn/turn-completed/a-completed";
    const completedDuration = "id:chat.assistantFooter.duration.chat.turn/turn-completed/a-completed";
    const completedUsage = "id:chat.usage.trigger.turn-completed";
    const completedActions = "id:chat.assistantFooter.actions.chat.turn/turn-completed/a-completed";

    await app.waitFor(completedFooter);
    await app.waitFor(completedActions);

    expect(app.viewStyle(completedDuration)?.effectiveOpacity).toBe(1);
    expect(app.viewStyle(completedUsage)?.effectiveOpacity).toBe(1);
    expect(app.viewStyle(completedActions)?.effectiveOpacity).toBe(0);

    const footerBefore = app.layout(completedFooter)!;
    await app.screenshot(`${OUT}/item402-slim-p1-footer-rest-${theme}.png`);

    await app.hover(completedRow);
    await app.waitUntil(() => app.viewStyle(completedActions)?.effectiveOpacity === 1);
    const footerAfter = app.layout(completedFooter)!;
    expect(Math.abs(footerAfter.height - footerBefore.height)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(footerAfter.y - footerBefore.y)).toBeLessThanOrEqual(0.5);

    await app.screenshot(`${OUT}/item402-slim-p1-footer-hover-${theme}.png`);
  });
}
