import { expect, open, test } from "nsh/test";

const OUT = ".nsh/visual/item376-1a-3a";

for (const theme of ["dark", "light"] as const) {
  test(`Option 1A & 3A offscreen screenshots (${theme})`, async () => {
    const app = await open("../NshUx1A3AProbe.tsx", {
      width: 760,
      height: 760,
      colorScheme: theme,
    });

    // 1. ToolEventCard collapsed single + collapsed group + running
    await app.waitFor("id:tool.toggle.t-read-history");
    await app.waitFor("id:execution.group.toggle.tools:start");
    await app.screenshot(`${OUT}/toolcards-collapsed-${theme}.png`);

    // 2. ToolEventCard expanded single (hydrated) + expanded group hairline tree + expanded command
    await app.press("id:tool.toggle.t-read-history");
    await app.waitUntil(() => app.texts().some((t) => t.includes('"turnsLoaded": 12')));
    await app.press("id:execution.group.toggle.tools:start");
    await app.waitFor("id:execution.group.items.tools:start");
    await app.press("id:tool.toggle.t-grp-cmd-ok");
    await app.waitFor("id:command.details.t-grp-cmd-ok");
    await app.screenshot(`${OUT}/toolcards-expanded-${theme}.png`);

    // 3. Changes pane: Working Tree (single-row Scope Picker + stats + GitActions)
    await app.press("id:probe.scene.changes");
    await app.waitFor("id:review.scope.trigger");
    await app.waitFor("id:review.stats");
    await app.waitFor("id:review.git.stage");
    await app.screenshot(`${OUT}/changes-working-tree-${theme}.png`);

    // 4. Changes pane: Dropdown open with 10 turns (5 with changes)
    await app.press("id:review.scope.trigger");
    await app.waitFor("id:review.scope.menu");
    await app.waitFor("id:review.scope.turn.turn-10");
    await app.screenshot(`${OUT}/changes-dropdown-open-${theme}.png`);

    // 5. Changes pane: Historical Turn snapshot (Back to Unstaged + hidden GitActions)
    await app.press("id:review.scope.turn.turn-7");
    await app.waitFor("id:review.scope.backToUnstaged");
    expect(app.count("id:review.git.stage")).toBe(0);
    await app.screenshot(`${OUT}/changes-turn-snapshot-${theme}.png`);

    // 6. Changes pane: Empty working tree (calm empty state + hidden GitActions)
    await app.press("id:probe.scene.changesEmpty");
    await app.waitFor("id:review.empty");
    expect(app.count("id:review.git.stage")).toBe(0);
    await app.screenshot(`${OUT}/changes-empty-${theme}.png`);
  });
}
