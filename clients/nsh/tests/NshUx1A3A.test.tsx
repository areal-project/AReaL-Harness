import { expect, open, test } from "nsh/test";
import { toolVerbLabel } from "../features/chat/chatFormat";
import { toolEvent } from "../features/chat/projection";

test("toolVerbLabel humanizes read_history and generic snake_case tools", () => {
  expect(
    toolVerbLabel(
      toolEvent({
        id: "t1",
        type: "dynamicToolCall",
        text: "",
        tool: "read_history",
        status: "completed",
      }),
    ),
  ).toBe("Read history");

  expect(
    toolVerbLabel(
      toolEvent({
        id: "t2",
        type: "dynamicToolCall",
        text: "",
        tool: "fetch_context_snapshot",
        status: "completed",
      }),
    ),
  ).toBe("Fetch context snapshot");
});

test("Option 1A: routine completed tool renders borderless without Done/Deferred/Load and hydrates on expand", async () => {
  const app = await open("./NshUx1A3AProbe.tsx", {
    platform: "macos",
    width: 840,
    height: 760,
  });

  await app.waitFor("id:tool.toggle.t-read-history");
  const restTexts = app.texts();
  expect(restTexts).toContain("Read history");
  expect(restTexts).toContain("last 12 turns");
  // No Done / Deferred / Load / Details / 35ms clutter at rest
  expect(restTexts).not.toContain("Done");
  expect(restTexts).not.toContain("Deferred");
  expect(restTexts).not.toContain("Load");
  expect(restTexts).not.toContain("Details");
  expect(restTexts).not.toContain("35ms");
  // Running tool still shows semantic indicator
  expect(restTexts).toContain("Running");

  // Consecutive tool group renders borderless summary without [N tools] / Expand chrome
  await app.waitFor("id:execution.group.toggle.tools:start");
  expect(restTexts).not.toContain("4 tools");
  expect(restTexts).not.toContain("Expand");

  // Clicking single deferred row opens L2 card and hydrates body automatically
  await app.press("id:tool.toggle.t-read-history");
  await app.waitUntil(() => app.texts().some((t) => t.includes('"turnsLoaded": 12')));
  expect(app.texts()).not.toContain("Deferred");

  // Expanding consecutive group reveals hairline tree of borderless rows; duration shown for >=1000ms & exit 1 for failed
  await app.press("id:execution.group.toggle.tools:start");
  await app.waitFor("id:execution.group.items.tools:start");
  const expandedTexts = app.texts();
  expect(expandedTexts).toContain("1.8s");
  expect(expandedTexts).toContain("exit 1");
  expect(expandedTexts).not.toContain("18ms");
  expect(expandedTexts).not.toContain("Done");
});

test("Option 3A: Changes pane uses single Scope Picker dropdown, filters empty turns, and hides GitActions on turn snapshots & empty state", async () => {
  const app = await open("./NshUx1A3AProbe.tsx", {
    platform: "macos",
    width: 640,
    height: 760,
  });

  await app.press("id:probe.scene.changes");
  await app.waitFor("id:review.scope.trigger");
  await app.waitFor("id:review.stats");
  await app.waitFor("id:review.git.stage");

  // Zero flat horizontal Turn strip at rest
  expect(app.count("id:review.scope.turn.turn-10")).toBe(0);
  expect(app.count("id:review.scope.backToUnstaged")).toBe(0);

  // Open unified Scope Picker dropdown
  await app.press("id:review.scope.trigger");
  await app.waitFor("id:review.scope.menu");
  await app.waitFor("id:review.scope.unstaged");
  await app.waitFor("id:review.scope.staged");
  await app.waitFor("id:review.scope.uncommitted");

  // Only turns with changes are listed (5 of 10); empty turns are excluded
  expect(app.count("id:review.scope.turn.turn-10")).toBe(1);
  expect(app.count("id:review.scope.turn.turn-7")).toBe(1);
  expect(app.count("id:review.scope.turn.turn-8")).toBe(0);
  expect(app.count("id:review.scope.turn.turn-6")).toBe(0);
  expect(app.count("id:review.scope.turn.turn-1")).toBe(0);

  // Select historical Turn 7 -> shows Back to Unstaged and HIDES GitActions
  await app.press("id:review.scope.turn.turn-7");
  await app.waitFor("id:review.scope.backToUnstaged");
  expect(app.count("id:review.git.stage")).toBe(0);
  expect(app.count("id:review.git.commit")).toBe(0);
  expect(app.count("id:review.git.push")).toBe(0);

  // Click Back to Unstaged -> returns to Unstaged and restores GitActions
  await app.press("id:review.scope.backToUnstaged");
  await app.waitFor("id:review.git.stage");
  expect(app.count("id:review.scope.backToUnstaged")).toBe(0);

  // Empty working tree stays calm: hides GitActions and shows clean empty turn note in dropdown
  await app.press("id:probe.scene.changesEmpty");
  await app.waitFor("id:review.empty");
  expect(app.count("id:review.git.stage")).toBe(0);
  expect(app.count("id:review.git.commit")).toBe(0);
  await app.press("id:review.scope.trigger");
  await app.waitFor("id:review.scope.noTurns");
});

test("Option 3A: 24 count-free empty command turns never leak unprobed entries under Turns with changes", async () => {
  const app = await open("./NshUx1A3AProbe.tsx", {
    platform: "macos",
    width: 640,
    height: 760,
  });

  await app.press("id:probe.scene.changesManyEmpty");
  await app.waitFor("id:review.empty");
  await app.press("id:review.scope.trigger");
  await app.waitFor("id:review.scope.menu");

  // Bounded continuation probes all 24 turns and settles to empty without ever leaking unprobed turns (>20)
  await app.waitFor("id:review.scope.noTurns");
  for (let i = 1; i <= 24; i += 1) {
    expect(app.count(`id:review.scope.turn.cmd-turn-${i}`)).toBe(0);
  }
});

test("Option 3A: failed turn-diff lookup is never shown as confirmed change, surfaces failure state, and recovers on Retry", async () => {
  const app = await open("./NshUx1A3AProbe.tsx", {
    platform: "macos",
    width: 640,
    height: 760,
  });

  await app.press("id:probe.scene.changesProbeFailure");
  await app.waitFor("id:review.scope.trigger");
  await app.press("id:review.scope.trigger");
  await app.waitFor("id:review.scope.menu");

  // Confirmed turn appears and stays selectable; failed lookup is excluded and shows inline error + Retry
  await app.waitFor("id:review.scope.turn.confirmed-turn");
  await app.waitFor("id:review.scope.probeError");
  await app.waitFor("id:review.scope.retryProbes");
  expect(app.count("id:review.scope.turn.flaky-turn")).toBe(0);

  // Clicking Retry re-probes the failed turn and reveals it once confirmed
  await app.press("id:review.scope.retryProbes");
  await app.waitFor("id:review.scope.turn.flaky-turn");
  await app.waitFor("id:review.scope.probeError", { state: "gone" });
  expect(app.count("id:review.scope.turn.confirmed-turn")).toBe(1);
});
