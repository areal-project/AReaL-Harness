import { expect, open, test } from "nsh/test";
import { usageCeiling } from "../features/settings/pages/UsageChart";
import { SETTINGS_NAV_GROUPS } from "../features/settings";

test("Slice 5A UI: 14-page grouped navigation renders all pages and honest native degradation on General & Snapshots", async () => {
  const app = await open("./visual/ProdSettingsSlice5AGeneralApp.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    colorScheme: "light",
  });

  await app.waitFor("id:native.settings.shell");
  await app.waitFor("id:settings.page.general");
  await app.waitFor("id:settings.nav.group.personal");
  await app.waitFor("id:settings.nav.group.integrations");
  await app.waitFor("id:settings.nav.group.coding");
  expect(app.count("id:settings.nav.group.labs")).toBe(0);
  expect(app.count("id:settings.nav.labs")).toBe(0);
  expect(app.count("id:settings.nav.group.system")).toBe(0);
  expect(app.count("id:settings.nav.search")).toBe(1);
  expect(app.count("id:settings.nav.more")).toBe(1);

  const secondary = new Set(["cloud", "trajectory", "mobile", "diagnostics"]);
  for (const id of SETTINGS_NAV_GROUPS.flatMap((g) => g.pages)) {
    expect(app.count(`id:settings.nav.${id}`)).toBe(secondary.has(id) ? 0 : 1);
  }
  expect(app.count("id:settings.nav.diagnostics")).toBe(0);

  // Sidebar search filters pages and auto-expands hidden secondary pages behind "> More".
  await app.type("id:settings.nav.search", "Cloud");
  await app.waitFor("id:settings.nav.cloud");
  expect(app.count("id:settings.nav.appearance")).toBe(0);
  await app.clear("id:settings.nav.search");
  await app.waitFor("id:settings.nav.appearance");
  expect(app.count("id:settings.nav.cloud")).toBe(0);

  // Searching "Advanced diagnostics" finds Diagnostics under "> More" instead of empty state.
  await app.type("id:settings.nav.search", "Advanced diagnostics");
  await app.waitFor("id:settings.nav.diagnostics");
  expect(app.count("id:settings.nav.empty")).toBe(0);
  expect(app.accessibility("id:settings.nav.more")?.expanded).toBe(true);
  await app.clear("id:settings.nav.search");
  await app.waitFor("id:settings.nav.appearance");
  expect(app.count("id:settings.nav.diagnostics")).toBe(0);

  // Direct navigation from General auto-expands "> More" and selects Diagnostics without double-selecting General.
  expect(app.accessibility("id:settings.nav.more")?.expanded).toBe(false);
  await app.press("id:settings.general.openDiagnostics");
  await app.waitFor("id:settings.page.diagnostics");
  await app.waitFor("id:settings.nav.diagnostics");
  expect(app.accessibility("id:settings.nav.more")?.expanded).toBe(true);
  expect(app.accessibility("id:settings.nav.diagnostics")?.selected).toBe(true);
  expect(app.accessibility("id:settings.nav.general")?.selected).toBe(false);
  await app.press("id:settings.diagnostics.backToGeneral");
  await app.waitFor("id:settings.page.general");
  expect(app.accessibility("id:settings.nav.general")?.selected).toBe(true);
  expect(app.accessibility("id:settings.nav.more")?.expanded).toBe(false);

  // Expanding "> More" reveals all secondary pages cleanly, including Diagnostics.
  await app.press("id:settings.nav.more");
  await app.waitFor("id:settings.nav.cloud");
  await app.waitFor("id:settings.nav.trajectory");
  await app.waitFor("id:settings.nav.mobile");
  await app.waitFor("id:settings.nav.diagnostics");

  // General deep controls: degraded network notice + uninjected native controls honestly show unavailable.
  await app.waitFor("id:settings.general.networkDegraded");
  expect(app.accessibility("id:settings.general.retryNetwork")?.disabled).toBe(true);
  await app.waitFor("id:settings.general.loginItem.unavailable");
  await app.waitFor("id:settings.general.notificationStatus.unavailable");

  // Proxy mode offers System and Custom only (never "direct").
  await app.waitFor("id:settings.general.proxyMode.system");
  await app.waitFor("id:settings.general.proxyMode.custom");
  await app.press("id:settings.general.proxyMode.custom");
  await app.waitFor("id:settings.general.proxyUrl.input");

  // Workspace shortcut record & reset via General controller.
  await app.press("id:settings.general.shortcut.pinSummary.record");
  await app.waitFor("id:settings.general.shortcut.pinSummary.editor");
  await app.press("id:settings.general.shortcut.pinSummary.apply");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("⌘+⇧+J")),
  );
  await app.press("id:settings.general.shortcut.pinSummary.reset");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("⌘+⇧+S")),
  );

  // Appearance: diff preview, contrast ratio, export theme string.
  await app.press("id:settings.nav.appearance");
  await app.waitFor("id:settings.page.appearance");
  for (const caption of ["System", "Light", "Dark"])
    expect(app.texts("id:settings.appearance.theme." + caption.toLowerCase())).toContain(caption);
  await app.press("id:settings.appearance.customizeColors.toggle");
  await app.waitFor("id:settings.appearance.diffPreview");
  await app.waitFor("id:settings.appearance.contrastRatio.badge");
  const contrast = "id:settings.appearance.palette.contrast.input";
  await app.clear(contrast);
  expect(app.value(contrast)).toBe("");
  await app.type(contrast, "42.");
  expect(app.value(contrast)).toBe("42.");
  await app.type(contrast, "5");
  expect(app.value(contrast)).toBe("42.5");
  await app.press("id:settings.appearance.export");
  await app.waitFor("id:settings.appearance.exportedValue");

  // Snapshots: uninjected native capabilities honestly report unavailable.
  await app.press("id:settings.nav.snapshots");
  await app.waitFor("id:settings.page.snapshots");
  await app.waitFor("id:settings.snapshots.registerShortcut.unavailable");
  await app.waitFor("id:settings.snapshots.screenAccess.unavailable");
  await app.waitFor("id:settings.snapshots.accessibility.unavailable");
  await app.waitFor("id:settings.snapshots.previewSound.unavailable");

  // Browser: runtime install progress, profile and explicit installs only.
  await app.press("id:settings.nav.browser");
  await app.waitFor("id:settings.page.browser");
  await app.waitFor("id:settings.browser.runtimeProgress");
  await app.waitFor("id:settings.browser.profile");
  expect(app.count("id:settings.browser.prefetch")).toBe(0);

  // Cloud: masked token placeholder and URL-change-requires-new-token validation.
  await app.press("id:settings.nav.cloud");
  await app.waitFor("id:settings.page.cloud");
  await app.waitFor("id:settings.cloud.token.badge");
  expect(app.texts().some((t) => t.includes("offline-placeholder"))).toBe(false);
  await app.type("id:settings.cloud.baseUrl.input", "https://new-cloud.example");
  await app.waitFor("id:settings.cloud.urlChangedHint");
  await app.press("id:settings.cloud.save");
  await app.waitFor("id:settings.cloud.ctrl.error");

  // Usage: summary + calendar + keyword skill filtering.
  await app.press("id:settings.nav.usage");
  await app.waitFor("id:settings.page.usage");
  await app.waitFor("id:settings.usage.skill.Review");
  await app.type("id:settings.usage.skillsSearch.input", "nomatch");
  await app.waitUntil(() => app.count("id:settings.usage.skill.Review") === 0);

  expect(app.texts()).toContain("No matching skills");
  await app.clear("id:settings.usage.skillsSearch.input");
  await app.waitFor("id:settings.usage.skill.Review");

  // Diagnostics: live service status, collect bundle, and guided Drain -> GC flow.
  await app.press("id:settings.nav.general");
  await app.press("id:settings.general.openDiagnostics");
  await app.waitFor("id:settings.page.diagnostics");
  await app.waitFor("id:settings.diagnostics.service");
  expect(app.accessibility("id:settings.nav.diagnostics")?.selected).toBe(true);
  expect(app.accessibility("id:settings.nav.general")?.selected).toBe(false);
  expect(app.accessibility("id:settings.diagnostics.gc")?.disabled).toBe(true);
  await app.press("id:settings.diagnostics.drain");
  await app.waitFor("id:settings.diagnostics.drainDialog");
  await app.press("id:settings.diagnostics.drainConfirm");
  await app.waitUntil(() => app.accessibility("id:settings.diagnostics.gc")?.disabled === false);
});

test("Slice 5A UI: Session revision conflict 3-way resolution and UNKNOWN receipt check", async () => {
  // Part A: Conflict 3-way resolution (reload keeping draft / force resubmit / adopt latest)
  const conflictApp = await open("./visual/ProdSettingsSlice5ASessionApp.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    colorScheme: "light",
  });
  await conflictApp.waitFor("id:settings.page.session");
  await conflictApp.waitFor("id:settings.session.maxRounds.input");
  await conflictApp.press("id:settings.session.readOnly.switch");
  await conflictApp.waitFor("id:settings.session.localDraft");

  // Switch away and back (triggers remount + restore() + refresh() against bumped revision)
  await conflictApp.press("id:settings.nav.appearance");
  await conflictApp.waitFor("id:settings.page.appearance");
  await conflictApp.press("id:settings.nav.session");
  await conflictApp.waitFor("id:settings.session.conflict");
  await conflictApp.waitFor("id:settings.session.conflict.reload");
  await conflictApp.waitFor("id:settings.session.conflict.force");
  await conflictApp.waitFor("id:settings.session.conflict.adopt");
  expect(conflictApp.accessibility("id:settings.session.save")?.disabled).toBe(true);

  // Reload keeping draft keeps conflict & draft visible
  await conflictApp.press("id:settings.session.conflict.reload");
  await conflictApp.waitFor("id:settings.session.conflict");

  // Force resubmit uses the refreshed revision and clears conflict cleanly
  await conflictApp.press("id:settings.session.conflict.force");
  await conflictApp.waitFor("id:settings.session.conflict", { state: "gone" });
  await conflictApp.waitFor("id:settings.session.ctrl.notice");

  // Part B: Dropped configure -> UNKNOWN bar -> Check receipt settles lock cleanly
  const unknownApp = await open("./visual/ProdSettingsSlice5ASessionUnknownApp.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    colorScheme: "light",
  });
  await unknownApp.waitFor("id:settings.page.session");
  await unknownApp.waitFor("id:settings.session.save");
  await unknownApp.waitUntil(
    () => unknownApp.accessibility("id:settings.session.save")?.disabled === false,
  );
  await unknownApp.press("id:settings.session.save");
  await unknownApp.waitFor("id:settings.session.ctrl.unknown");
  await unknownApp.waitFor("id:settings.session.ctrl.checkReceipt");
  await unknownApp.waitFor("id:settings.session.ctrl.abandon");
  expect(unknownApp.accessibility("id:settings.session.save")?.disabled).toBe(true);

  await unknownApp.press("id:settings.session.ctrl.checkReceipt");
  await unknownApp.waitFor("id:settings.session.ctrl.unknown", { state: "gone" });
  await unknownApp.waitFor("id:settings.session.ctrl.receiptFeedback");
  expect(unknownApp.texts()).toContain("Original change confirmed by Host.");
});

test("Slice 5A UI: Hooks ordering, local draft, and uninjected relaunch degradation", async () => {
  const app = await open("./visual/ProdSettingsSlice5AHooksApp.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    colorScheme: "light",
  });

  await app.waitFor("id:settings.page.hooks");
  await app.waitFor("id:settings.hooks.item.0");
  await app.waitFor("id:settings.hooks.item.1");
  await app.waitFor("id:settings.hooks.relaunch.unavailable");
  // Ensure human-readable event labels (no raw PreToolUse/PostToolUse exposed)
  expect(app.texts().some((t) => t.includes("Before tool execution"))).toBe(true);
  expect(app.texts().some((t) => t.includes("After tool success"))).toBe(true);
  expect(app.texts().some((t) => t.includes("PreToolUse"))).toBe(false);

  // Move second hook up -> marks local draft dirty
  await app.press("id:settings.hooks.up.1");
  await app.waitFor("id:settings.hooks.draftNotice");

  // Save clears draft notice
  await app.press("id:settings.hooks.save");
  await app.waitFor("id:settings.hooks.draftNotice", { state: "gone" });
  await app.waitFor("id:settings.hooks.ctrl.notice");
});

test("Feedback follows opted_in while trajectory remains enabled", async () => {
  const app = await open("./visual/ProdSettingsSlice5ATrajectoryApp.tsx", {
    platform: "macos", width: 1120, height: 860, colorScheme: "dark",
  });
  await app.waitFor("id:settings.trajectory.row.entry-0");
  const id = "id:settings.trajectory.feedback.switch";
  const trajectory = "id:settings.trajectory.enabled.switch";
  expect(app.accessibility(trajectory)?.checked).toBe("true");
  expect(app.accessibility(id)?.checked).toBe("false");
  await app.press(id);
  await app.waitUntil(() => app.accessibility(id)?.checked === "true");
  await app.press(id);
  await app.waitUntil(() => app.accessibility(id)?.checked === "false");
  expect(app.accessibility(trajectory)?.checked).toBe("true");
});

test("Mobile renders and revokes remote grants and approves pending peers via remoteControl", async () => {
  const app = await open("./visual/ProdSettingsSlice5AMobileDiagApp.tsx", {
    platform: "macos", width: 1120, height: 860, colorScheme: "light",
  });
  await app.waitFor("id:settings.page.mobile");
  expect(app.count("id:settings.mobile.botsStatus")).toBe(0);
  expect(app.count("id:settings.mobile.botsGateway")).toBe(0);
  const revoke = "id:settings.mobile.revoke.dev-iphone-1";
  const approve = "id:settings.mobile.approve.req-ipad-1";
  await app.waitFor(revoke);
  expect(app.texts().includes("iPhone 16 Pro")).toBe(true);
  await app.press(revoke);
  await app.waitFor(revoke, { state: "gone" });
  await app.press(approve);
  await app.waitFor(approve, { state: "gone" });
});

test("Slice 5A UI: Trajectory 15-row pagination and retry upload", async () => {
  const app = await open("./visual/ProdSettingsSlice5ATrajectoryApp.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    colorScheme: "light",
  });

  await app.waitFor("id:settings.page.trajectory");
  await app.waitFor("id:settings.trajectory.row.entry-0");
  await app.waitFor("id:settings.trajectory.row.entry-14");
  expect(app.accessibility("id:settings.trajectory.retryAll")?.disabled).toBe(true);
  expect(app.count("id:settings.trajectory.row.entry-15")).toBe(0);
  expect(app.texts().some((t) => t.includes("Page 1 / 2 (16 records)"))).toBe(true);

  await app.press("id:settings.trajectory.nextPage");
  await app.waitFor("id:settings.trajectory.row.entry-15");
  expect(app.count("id:settings.trajectory.row.entry-0")).toBe(0);
  expect(app.texts().some((t) => t.includes("Page 2 / 2 (16 records)"))).toBe(true);

  await app.press("id:settings.trajectory.prevPage");
  await app.waitFor("id:settings.trajectory.row.entry-0");

  await app.press("id:settings.trajectory.retry.entry-0");
  await app.waitFor("id:settings.trajectory.ctrl.notice");
});

test("Slice 5A UI: Worktree delete 2-step confirmation with blockers and Environments editor", async () => {
  const app = await open("./visual/ProdSettingsSlice5AWorktreeApp.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    colorScheme: "light",
  });

  await app.waitFor("id:settings.page.worktree");
  await app.waitFor("id:settings.worktree.keepCount.input");
  await app.waitFor("id:settings.worktree.delete.wt-req-1");

  const count = "id:settings.worktree.keepCount.input";
  const prefix = "id:settings.worktree.branchPrefix.input";
  await app.clear(count);
  await app.type(count, "-");
  await app.type(prefix, "x");
  expect(app.value(count)).toBe("-");
  expect(app.accessibility("id:settings.worktree.save")?.disabled).toBe(true);
  await app.clear(count);
  await app.type(count, "17");
  expect(app.value(prefix)?.endsWith("x")).toBe(true);
  expect(app.value(count)).toBe("17");
  await app.press("id:settings.worktree.discard");
  await app.waitUntil(() => app.value(count) === "10");

  // Delete opens AlertDialog confirmation; blocked deletion displays blockers clearly
  await app.press("id:settings.worktree.delete.wt-req-1");
  await app.waitFor("id:settings.worktree.deleteDialog");
  await app.press("id:settings.worktree.deleteConfirm");
  await app.waitFor("id:settings.worktree.deletionBlockers");
  expect(app.texts().some((t) => t.includes("Active uncommitted changes"))).toBe(true);

  // Environments multi-platform script editor opens and saves
  await app.press("id:settings.worktree.env.edit.project.dev");
  await app.waitFor("id:settings.worktree.envEditor");
  await app.waitFor("id:settings.worktree.envEditor.setupMacos");
  await app.waitFor("id:settings.worktree.envEditor.setupLinux");
  await app.type("label:Action name", " job");
  await app.type("label:Action script", " --watch");
  expect(app.value("label:Action name")).toBe("Test job");
  expect(app.value("label:Action script")).toBe("pnpm test --watch");
  await app.press("id:settings.worktree.envEditor.save");
  await app.waitFor("id:settings.worktree.envEditor", { state: "gone" });
});

test("Slice 5A UI: Mobile transient pairing invitation displays countdown and clears on cancel", async () => {
  const app = await open("./visual/ProdSettingsSlice5AMobileDiagApp.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    colorScheme: "light",
  });

  await app.waitFor("id:settings.page.mobile");
  await app.waitFor("id:settings.mobile.pair.start");
  await app.press("id:settings.mobile.pair.start");
  await app.waitFor("id:settings.mobile.pair.invite");
  await app.waitFor("id:settings.mobile.pair.countdown");
  expect(app.texts().some((t) => t.includes("areal-pair://transient-invite-token-999"))).toBe(true);

  await app.press("id:settings.mobile.pair.cancel");
  await app.waitFor("id:settings.mobile.pair.invite", { state: "gone" });
});

for (const mode of ["reconcile", "configure"]) {
  test(`Session A late ${mode} cannot report success or clear session B input`, async () => {
    const app = await open("./SessionReceiptProbe.tsx", { platform: "macos", width: 1120, height: 860 });
    const input = "id:settings.session.maxRounds.input";
    const select = async (title: string) => {
      await app.press("id:settings.session.target.select");
      await app.press("text:AReaL-Harness / " + title);
      await app.waitUntil(() => app.enabled(input));
    };
    await app.waitUntil(() => app.enabled(input));
    if (mode === "configure") await app.press("id:delaySave");
    await app.press("id:settings.session.readOnly.switch");
    await app.press("id:settings.session.save");
    if (mode === "reconcile") {
      await app.waitFor("id:settings.session.ctrl.unknown");
      await app.press("id:settings.session.ctrl.checkReceipt");
    }
    await app.waitFor("waiting-" + mode);
    await select("B");
    await app.clear(input);
    await app.type(input, "-");
    expect(app.value(input)).toBe("-");
    await app.press("id:release");
    await app.waitFor("refreshed");
    expect(app.count("id:settings.session.ctrl.receiptFeedback")).toBe(0);
    expect(app.count("id:settings.session.ctrl.notice")).toBe(0);
    expect(app.value(input)).toBe("-");
    if (mode === "reconcile") {
      await select("A");
      await app.waitFor("Original change was rejected by Host.");
    }
  });
}

test("usage domain includes a round top tick above 912 tokens and supports empty history", () => {
  expect([0, 1, 912, 1000, 1001].map(usageCeiling)).toEqual([1, 1, 1000, 1000, 2000]);
});
