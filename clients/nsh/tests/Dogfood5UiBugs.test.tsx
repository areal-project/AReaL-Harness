import { expect, open, test } from "nsh/test";

const OUT = process.env.AREAL_NSH_CAPTURE_VISUAL === "1" ? ".nsh/visual/item376-dogfood-ui-fixes" : "";

test("Mark #2: Browser pane hides 'Remove unused older versions' strip even when older versions exist", async () => {
  const app = await open("./Dogfood5UiBugsProbe.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 520,
    height: 760,
    host: { params: { scene: "browser-clean" } },
  });

  await app.waitFor("id:browser.pane");
  await app.waitFor("id:browser.url");
  // Wait for async browser.runtime.status to settle
  await app.waitUntil(() => !app.texts().some((t) => t.includes("Checking browser runtime")));

  expect(app.count("id:browser.runtime.prune")).toBe(0);
  expect(app.count("id:browser.runtime.maintenance")).toBe(0);
  expect(app.texts().some((t) => t.includes("Remove unused older versions"))).toBe(false);

  if (OUT) await app.screenshot(`${OUT}/mark2-browser-pane-dark.png`);
});

test("Marks #4 & #5: Composer queue dock omits 'Queued (N)' header and 'Pause' button while keeping row actions", async () => {
  const app = await open("./Dogfood5UiBugsProbe.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 820,
    height: 360,
    host: { params: { scene: "queue-clean" } },
  });

  await app.waitFor("id:composer.queueBar");
  await app.waitFor("id:composer.queue.item.q-1");
  await app.waitFor("id:composer.queue.item.q-2");

  expect(app.count("id:composer.queue.pauseToggle")).toBe(0);
  expect(app.count("id:composer.queue.pausedBadge")).toBe(0);
  const texts = app.texts();
  expect(texts.some((t) => /^Queued\s*\(/.test(t))).toBe(false);
  expect(texts.some((t) => t === "Pause" || t === "Resume")).toBe(false);

  const secondary = ["up", "down", "edit", "delete"];
  for (const action of secondary) {
    expect(app.viewStyle(`id:composer.queue.${action}.q-1`)?.effectiveOpacity).toBe(0);
  }
  const steer = "id:composer.queue.steer.q-1";
  expect(app.viewStyle(steer)?.effectiveOpacity).toBe(1);
  const resting = app.layout(steer);
  const steerColor = () => app.spanStyle(steer + " >> text:Steer").color;
  const foreground = app.spanStyle("text:First queued follow-up").color;
  expect(steerColor()).toBe(app.spanStyle("text:1").color);
  if (OUT) await app.screenshot(`${OUT}/marks4-5-composer-queue-dark.png`);

  await app.keyboard.press("tab");
  expect(app.viewStyle("id:composer.queue.down.q-1")?.effectiveOpacity).toBe(1);
  await app.keyboard.press("tab");
  await app.keyboard.press("tab");
  expect(steerColor()).toBe(foreground);
  await app.keyboard.press("tab");
  expect(app.viewStyle("id:composer.queue.delete.q-1")?.effectiveOpacity).toBe(1);
  await app.hover("id:composer.queue.item.q-1");
  for (const action of ["down", "edit", "delete"]) {
    expect(app.viewStyle(`id:composer.queue.${action}.q-1`)?.effectiveOpacity).toBe(1);
    expect(app.viewStyle(`id:composer.queue.${action}.q-2`)?.effectiveOpacity).toBe(0);
  }
  await app.hover(steer);
  expect(steerColor()).toBe(foreground);
  expect(app.layout(steer)).toEqual(resting);

  // Verify per-row reorder, inline edit, steer, and delete actions all still work cleanly
  await app.press("id:composer.queue.down.q-1");
  await app.waitUntil(() => app.texts("id:probe.queueEdits").join("").includes("reorder:q-2,q-1"));

  await app.press("id:composer.queue.edit.q-1");
  await app.waitFor("id:composer.queue.editInput.q-1");
  await app.type("id:composer.queue.editInput.q-1", "Edited queued item");
  await app.press("id:composer.queue.editSave.q-1");
  await app.waitUntil(() =>
    app.texts("id:probe.queueEdits").join("").includes("edit:q-1:") &&
    app.texts("id:probe.queueEdits").join("").includes("Edited queued item"),
  );

  await app.press("id:composer.queue.steer.q-2");
  await app.waitUntil(() => app.texts("id:probe.queueEdits").join("").includes("steer:q-2"));

  await app.press("id:composer.queue.delete.q-2");
  await app.waitUntil(() => app.count("id:composer.queue.item.q-2") === 0);
});

test("Mark #8: Sidebar active and hovered thread row highlight capsules have identical full width with '...' inside", async () => {
  const app = await open("./Dogfood5UiBugsProbe.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 640,
    height: 520,
    host: { params: { scene: "sidebar-width" } },
  });

  const activeId = "id:sidebar.thread/proj-areal/thread-active";
  const hoverId = "id:sidebar.thread/proj-areal/thread-hover";
  const actionsId = "id:sidebar.actions/proj-areal/thread-active";

  await app.waitFor(activeId);
  await app.waitFor(hoverId);
  await app.waitFor(actionsId);

  // Hover the inactive sibling row to reproduce Image #8 (active row + hovered row right below it)
  await app.hover(hoverId);

  const activeBox = app.layout(activeId)!;
  const hoverBox = app.layout(hoverId)!;
  const actionsBox = app.layout(actionsId)!;

  expect(Math.abs(activeBox.x - hoverBox.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(activeBox.width - hoverBox.width)).toBeLessThanOrEqual(1);
  expect(actionsBox.x).toBeGreaterThanOrEqual(activeBox.x);
  expect(actionsBox.x + actionsBox.width).toBeLessThanOrEqual(activeBox.x + activeBox.width + 1);

  if (OUT) await app.screenshot(`${OUT}/mark8-sidebar-active-hover-dark.png`);

  // Clicking '...' still opens the row action dropdown menu cleanly
  await app.press(actionsId);
  await app.waitFor("text:Rename");
});

test("Mark #9: Thread switch preserves cached/last-known composer permission, model, effort, and context ring during Opening conversation", async () => {
  const app = await open("./Dogfood5UiBugsProbe.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 1280,
    height: 820,
    host: { params: { scene: "thread-switch" } },
  });

  // Wait for initial Thread A (thread-chrome) to settle with Auto review + GPT-5.4 + 42% context ring
  await app.waitFor("id:composer.contextMeter");
  await app.waitUntil(() =>
    (app.accessibility("id:composer.permissionMenu")?.name ?? "").includes("Auto review"),
  );
  await app.waitUntil(() =>
    (app.accessibility("id:composer.modelMenu")?.name ?? "").includes("gpt-6.1-terra"),
  );
  await app.waitUntil(() =>
    (app.accessibility("id:composer.contextMeter")?.name ?? "").includes("42%"),
  );

  // Gate openThread so Thread B stays in "Opening conversation…" long enough to inspect every control
  await app.press("id:probe.holdSwitch");
  await app.press("id:sidebar.thread/proj-areal/thread-review");
  await app.waitFor("id:chat.opening");

  // ZERO placeholder flash during "Opening conversation…"!
  const openingTexts = app.texts();
  expect(openingTexts.includes("Permissions")).toBe(false);
  expect(openingTexts.includes("Select model")).toBe(false);
  expect(app.accessibility("id:composer.permissionMenu")?.name).toContain("Auto review");
  expect(app.accessibility("id:composer.modelMenu")?.name).toContain("gpt-6.1-terra");
  expect(app.count("id:composer.contextMeter")).toBe(1);
  // Controls remain safely disabled until authoritative session.open completes
  expect(app.accessibility("id:composer.permissionMenu")?.disabled).toBe(true);
  expect(app.accessibility("id:composer.modelMenu")?.disabled).toBe(true);

  if (OUT) await app.screenshot(`${OUT}/mark9-thread-switch-opening-dark.png`);

  // Release Thread B open -> settles to authoritative Full access + High effort + 18% context ring
  await app.press("id:probe.releaseSwitch");
  await app.waitUntil(() => app.count("id:chat.opening") === 0);
  await app.waitUntil(() =>
    (app.accessibility("id:composer.permissionMenu")?.name ?? "").includes("Full access"),
  );
  await app.waitUntil(() =>
    (app.accessibility("id:composer.effortMenu")?.name ?? "").includes("High"),
  );
  await app.waitUntil(() =>
    (app.accessibility("id:composer.contextMeter")?.name ?? "").includes("18%"),
  );

  // Switch back to previously-visited Thread A while gated -> immediately shows Thread A's cached Auto review + 42%
  await app.press("id:probe.holdSwitch");
  await app.press("id:sidebar.thread/proj-areal/thread-chrome");
  await app.waitFor("id:chat.opening");
  expect(app.texts().includes("Permissions")).toBe(false);
  expect(app.texts().includes("Select model")).toBe(false);
  expect(app.accessibility("id:composer.permissionMenu")?.name).toContain("Auto review");
  expect(app.accessibility("id:composer.contextMeter")?.name).toContain("42%");
  await app.press("id:probe.releaseSwitch");
  await app.waitUntil(() => app.count("id:chat.opening") === 0);
});

test("Mark #9 R1 P1: Cross-project switch never leaks Project A default model after Project B opens with pending/failed catalog", async () => {
  const app = await open("./Dogfood5UiBugsProbe.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 1280,
    height: 820,
    host: { params: { scene: "cross-project-catalog" } },
  });

  // Project A settles with default model X (model-alpha-x)
  await app.waitUntil(() =>
    (app.accessibility("id:composer.modelMenu")?.name ?? "").includes("model-alpha-x"),
  );

  // Switch to uncached Project B (implicit model=null, distinct default model Y) while holding open
  await app.press("id:probe.holdSwitch");
  await app.press("id:sidebar.thread/proj-design/thread-tokens");
  await app.waitFor("id:chat.opening");

  // Pending open still shows cached preview without placeholder flash, safely disabled
  expect(app.texts().includes("Select model")).toBe(false);
  expect(app.accessibility("id:composer.modelMenu")?.name).toContain("model-alpha-x");
  expect(app.accessibility("id:composer.modelMenu")?.disabled).toBe(true);

  // Release Project B open while Project B catalog is STILL pending
  await app.press("id:probe.releaseSwitch");
  await app.waitUntil(() => app.count("id:chat.opening") === 0);
  await app.waitUntil(() => app.texts("id:probe.catalogLog").join("").includes("req:1"));
  expect(app.accessibility("id:composer.modelMenu")?.disabled).toBe(false);
  // Project A's model X MUST disappear immediately at Project B open completion
  expect(app.accessibility("id:composer.modelMenu")?.name ?? "").not.toContain("model-alpha-x");

  // Reject Project B catalog: model X must stay clear
  await app.press("id:probe.rejectCatalog");
  await app.waitUntil(() => app.texts("id:probe.catalogLog").join("").includes("rejected"));
  expect(app.accessibility("id:composer.modelMenu")?.name ?? "").not.toContain("model-alpha-x");

  // Open model menu, retry catalog, and verify Project B's own default model Y appears on recovery
  await app.press("id:composer.modelMenu");
  await app.waitFor("id:composer.retryCatalog");
  await app.press("id:composer.retryCatalog");
  await app.waitUntil(() => app.texts("id:probe.catalogLog").join("").includes("ok:2"));
  await app.waitUntil(() =>
    (app.accessibility("id:composer.modelMenu")?.name ?? "").includes("model-beta-y"),
  );
  expect(app.accessibility("id:composer.modelMenu")?.name ?? "").not.toContain("model-alpha-x");
});
