import { expect, open, test } from "nsh/test";

const OUT =
  process.env.AREAL_NSH_CAPTURE_VISUAL === "1"
    ? ".nsh/visual/sidebar-spacing-overview-icon"
    : "";

for (const colorScheme of ["dark", "light"] as const) {
  test(`Sidebar spacing rhythm and icon-only Overview trigger (${colorScheme})`, async () => {
    const app = await open("./SidebarSpacingAndOverviewIconProbe.tsx", {
      platform: "macos",
      colorScheme,
      width: 1280,
      height: 820,
    });

    await app.waitFor("id:overview.toggle");
    await app.waitFor("id:sidebar.footer");
    await app.waitFor("id:sidebar.more/proj-areal");
    await app.waitFor("id:sidebar.project/proj-arca");
    await app.waitFor("id:overview.toggle.attention");

    // 1. Top-right Overview trigger is icon-only, matches adjacent titlebar buttons, and keeps its attention dot tucked inside.
    const overviewBtn = app.layout("id:overview.toggle")!;
    const workbenchBtn = app.layout("id:workbench.toggle")!;
    const moreBtn = app.layout("id:workspace.more")!;
    const attentionDot = app.layout("id:overview.toggle.attention")!;

    expect(app.texts("id:overview.toggle").join("").trim()).toBe("");
    expect(app.accessibility("id:overview.toggle")?.name).toBe("Overview");
    expect(overviewBtn.width).toBeLessThanOrEqual(32);
    expect(Math.abs(overviewBtn.width - workbenchBtn.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(overviewBtn.height - workbenchBtn.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(overviewBtn.width - moreBtn.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(overviewBtn.height - moreBtn.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(overviewBtn.y - workbenchBtn.y)).toBeLessThanOrEqual(1);
    expect(attentionDot.x).toBeGreaterThanOrEqual(overviewBtn.x);
    expect(attentionDot.x + attentionDot.width).toBeLessThanOrEqual(
      overviewBtn.x + overviewBtn.width + 1,
    );
    expect(attentionDot.y).toBeGreaterThanOrEqual(overviewBtn.y);
    expect(attentionDot.y + attentionDot.height).toBeLessThanOrEqual(
      overviewBtn.y + overviewBtn.height + 1,
    );

    // 2. Left sidebar section & project group rhythm.
    const pluginsRow = app.layout("id:surface.plugins")!;
    const addProjectBtn = app.layout("id:sidebar.addProject")!;
    const proj1Header = app.layout("id:sidebar.projectHeader/proj-areal")!;
    const t1 = app.layout("id:sidebar.thread/proj-areal/t-1")!;
    const t2 = app.layout("id:sidebar.thread/proj-areal/t-2")!;
    const t5 = app.layout("id:sidebar.thread/proj-areal/t-5")!;
    const showMore1 = app.layout("id:sidebar.more/proj-areal")!;
    const proj2Header = app.layout("id:sidebar.projectHeader/proj-demo")!;
    const scrollBox = app.layout("id:sidebar.projects")!;
    const footerBox = app.layout("id:sidebar.footer")!;
    const settingsBtn = app.layout("id:surface.settings")!;

    // Clear separation between top nav group and Projects section header.
    const navToProjectsGap = addProjectBtn.y - (pluginsRow.y + pluginsRow.height);
    expect(navToProjectsGap).toBeGreaterThanOrEqual(14);
    expect(proj1Header.y).toBeGreaterThan(addProjectBtn.y + addProjectBtn.height);

    // Tight intra-project thread spacing vs distinct inter-project group separation.
    const intraThreadGap = t2.y - (t1.y + t1.height);
    const threadToShowMoreGap = showMore1.y - (t5.y + t5.height);
    const showMoreToNextProjectGap = proj2Header.y - (showMore1.y + showMore1.height);

    expect(intraThreadGap).toBeGreaterThanOrEqual(1);
    expect(intraThreadGap).toBeLessThanOrEqual(4);
    expect(threadToShowMoreGap).toBeLessThanOrEqual(4);
    expect(showMoreToNextProjectGap).toBeGreaterThanOrEqual(14);
    expect(showMoreToNextProjectGap).toBeGreaterThanOrEqual(threadToShowMoreGap * 3);

    // Show more aligns horizontally with thread rows.
    expect(Math.abs(showMore1.x - t1.x)).toBeLessThanOrEqual(1);

    // Scroll area cleanly meets footer with unclipped Settings button and bottom breathing room.
    expect(scrollBox.y + scrollBox.height).toBeLessThanOrEqual(footerBox.y + 1);
    expect(footerBox.clipped).toBe(false);
    expect(settingsBtn.clipped).toBe(false);
    expect(settingsBtn.y - footerBox.y).toBeGreaterThanOrEqual(7);

    // When scrolled to the bottom, the last thread row retains generous padding above the Settings footer.
    await app.scroll("id:sidebar.projects", 600);
    const lastThreadAfterScroll = app.layout("id:sidebar.thread/proj-arca/a-5")!;
    const bottomCushion = footerBox.y - (lastThreadAfterScroll.y + lastThreadAfterScroll.height);
    expect(bottomCushion).toBeGreaterThanOrEqual(18);

    if (OUT) {
      await app.scroll("id:sidebar.projects", -600);
      await app.screenshot(`${OUT}/sidebar-top-${colorScheme}.png`);
      await app.scroll("id:sidebar.projects", 600);
      await app.screenshot(`${OUT}/sidebar-bottom-${colorScheme}.png`);
    }

    // 3. Clicking the icon-only trigger and pressing Cmd+Option+O still open and dismiss the Overview popover.
    await app.press("id:overview.toggle");
    await app.waitFor("id:overview.popover");
    expect(app.count("id:overview.toggle.attention")).toBe(0);
    await app.keyboard.press("mod+alt+o");
    await app.waitFor("id:overview.popover", { state: "gone" });
  });
}
