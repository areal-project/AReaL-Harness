/**
 * Permanent NSH Chrome Budget Runtime Structural Gate (Anti-Bloat CI Guardrail).
 *
 * General NSH Chrome Budget Contract for ALL management / list pages
 * (`Automations`, `Plugins`, `Settings`, and any future list workspace):
 *   1. H1 === Sidebar nav label: Page H1 must match its sidebar navigation
 *      entry 100% in every locale (`Automations` / `自动化`); divergent titles
 *      such as `"Scheduled tasks"` are forbidden.
 *   2. Strictly <= 1 filter/tab bar row above the list: Never stack double tab
 *      bars (e.g. `Inbox | Rules` above `Active | Completed | This project`, or
 *      a distinct-ID `tasks.scopeBar` row above the scroll container). Inspects
 *      ALL rendered controls & distinct horizontal row bands between header and
 *      table body — regardless of testID or label.
 *   3. Zero redundant filter funnel icon beside Search: Never place a
 *      standalone funnel dropdown button (`ListFilter` / `tasks.list.filter`)
 *      next to the Search box.
 *   4. Inline unread folding: Unread postbacks surface directly on task rows
 *      (blue unread dot + single-line preview) and clear cleanly when opening
 *      the right-side Run History inspector.
 *
 * Violations fail headless NSH tests & CI immediately.
 */

import { expect, open, test, type AccessibilityNode, type LayoutTreeNode } from "nsh/test";

function findNode(
  nodes: readonly LayoutTreeNode[],
  predicate: (node: LayoutTreeNode) => boolean,
): LayoutTreeNode | null {
  for (const node of nodes) {
    if (predicate(node)) return node;
    const found = findNode(node.children, predicate);
    if (found) return found;
  }
  return null;
}

function isVisibleNode(node: LayoutTreeNode): boolean {
  return !node.hidden && node.frame.width > 0 && node.frame.height > 0;
}

function containsNode(root: LayoutTreeNode, target: LayoutTreeNode | null): boolean {
  if (!target) return false;
  if (root === target) return true;
  return root.children.some((c) => containsNode(c, target));
}

function countAccessibilityButtons(node: AccessibilityNode | null): number {
  if (!node) return 0;
  let count = node.role === "button" || node.role === "tab" ? 1 : 0;
  for (const child of node.children) {
    count += countAccessibilityButtons(child);
  }
  return count;
}

type ChromeAboveListAudit = {
  ok: boolean;
  directChromeRowsAboveScroll: LayoutTreeNode[];
  distinctRowBandsAboveBody: number[];
  violations: string[];
};

const ROW_BAND_MERGE_PX = 12;

/**
 * Structurally audits the rendered layout tree of `tasks.list.pane` to enforce
 * `<= maxFilterRows` chrome/filter rows between `tasks.list.header` and the
 * list body (`tasks.table` / `tasks.empty` / scroll body), catching ANY second
 * row regardless of testID (e.g. `tasks.scopeBar`, unnamed `<View>`, or stacked
 * rows inside `tasks.filterBar`).
 */
function auditAutomationsChromeAboveList(
  paneNode: LayoutTreeNode,
  opts: { maxFilterRows: number; expectFilterRows: number },
): ChromeAboveListAudit {
  const violations: string[] = [];
  const headerNode = findNode(paneNode.children, (n) => n.testID === "tasks.list.header");
  const scrollNode = findNode(paneNode.children, (n) => n.type === "scroll");
  const tableNode = findNode(paneNode.children, (n) => n.testID === "tasks.table");
  const emptyNode = findNode(paneNode.children, (n) => n.testID === "tasks.empty");

  if (!headerNode) {
    return {
      ok: false,
      directChromeRowsAboveScroll: [],
      distinctRowBandsAboveBody: [],
      violations: ["Missing tasks.list.header inside tasks.list.pane"],
    };
  }

  const headerBottom = headerNode.frame.y + headerNode.frame.height;
  const listBodyTop =
    tableNode?.frame.y ?? emptyNode?.frame.y ?? scrollNode?.frame.y ?? paneNode.frame.y + paneNode.frame.height;

  // 1. Count ALL visible direct non-header chrome containers above the scroll/body container.
  const directChromeRowsAboveScroll: LayoutTreeNode[] = [];
  for (const child of paneNode.children) {
    if (
      child.type === "scroll" ||
      containsNode(child, scrollNode) ||
      containsNode(child, tableNode) ||
      containsNode(child, emptyNode)
    ) {
      break;
    }
    if (child === headerNode || child.testID === "tasks.list.header") continue;
    if (!isVisibleNode(child)) continue;
    directChromeRowsAboveScroll.push(child);
  }

  if (directChromeRowsAboveScroll.length > opts.maxFilterRows) {
    const names = directChromeRowsAboveScroll.map(
      (n) => n.testID ?? `<unnamed ${n.type} y=${Math.round(n.frame.y)}>`,
    );
    violations.push(
      `Expected <= ${opts.maxFilterRows} chrome row above scroll container, found ${directChromeRowsAboveScroll.length}: ${names.join(", ")}`,
    );
  }
  if (directChromeRowsAboveScroll.length !== opts.expectFilterRows) {
    violations.push(
      `Expected exactly ${opts.expectFilterRows} chrome row(s) above scroll container, found ${directChromeRowsAboveScroll.length}`,
    );
  }

  // 2. Collect ALL rendered leaf controls / texts vertically positioned between headerBottom and listBodyTop
  //    (excluding header, table, and empty subtrees) and cluster by Y-midpoint into distinct horizontal row bands.
  const leafMidpointsY: number[] = [];
  function collectLeavesInBand(node: LayoutTreeNode) {
    if (!isVisibleNode(node)) return;
    if (
      node === headerNode ||
      node.testID === "tasks.list.header" ||
      node === tableNode ||
      node.testID === "tasks.table" ||
      node === emptyNode ||
      node.testID === "tasks.empty"
    ) {
      return;
    }
    const top = node.frame.y;
    const bottom = node.frame.y + node.frame.height;
    const cy = top + node.frame.height / 2;
    const isInVerticalBand = cy >= headerBottom - 1 && cy <= listBodyTop + 1;
    const isLeafLike = node.type === "text" || node.type === "input" || node.children.length === 0;
    if (isLeafLike && isInVerticalBand && bottom <= listBodyTop + 2 && top >= headerBottom - 2) {
      leafMidpointsY.push(cy);
      return;
    }
    for (const child of node.children) {
      collectLeavesInBand(child);
    }
  }
  for (const child of paneNode.children) {
    collectLeavesInBand(child);
  }

  leafMidpointsY.sort((a, b) => a - b);
  const distinctRowBandsAboveBody: number[] = [];
  for (const cy of leafMidpointsY) {
    const last = distinctRowBandsAboveBody[distinctRowBandsAboveBody.length - 1];
    if (last === undefined || Math.abs(cy - last) > ROW_BAND_MERGE_PX) {
      distinctRowBandsAboveBody.push(cy);
    }
  }

  if (distinctRowBandsAboveBody.length > opts.maxFilterRows) {
    violations.push(
      `Expected <= ${opts.maxFilterRows} distinct horizontal control row band(s) between header (y=${Math.round(headerBottom)}) and list body (y=${Math.round(listBodyTop)}), found ${distinctRowBandsAboveBody.length} bands at y=[${distinctRowBandsAboveBody.map((y) => Math.round(y)).join(", ")}]`,
    );
  }
  if (distinctRowBandsAboveBody.length !== opts.expectFilterRows) {
    violations.push(
      `Expected ${opts.expectFilterRows} distinct horizontal control row band(s) above list body, found ${distinctRowBandsAboveBody.length}`,
    );
  }

  return {
    ok: violations.length === 0,
    directChromeRowsAboveScroll,
    distinctRowBandsAboveBody,
    violations,
  };
}

function cloneLayoutNode(node: LayoutTreeNode, shiftY = 0): LayoutTreeNode {
  return {
    ...node,
    frame: { ...node.frame, y: node.frame.y + shiftY },
    children: node.children.map((c) => cloneLayoutNode(c, shiftY)),
  };
}

async function openAutomations(dataset: "empty" | "single" | "multi-unread", locale: "en" | "zh-CN" = "en") {
  const app = await open("./AutomationsChromeBudgetProbe.tsx", {
    platform: "macos",
    width: 1360,
    height: 900,
    colorScheme: "dark",
    storage: { dataset, locale },
  });
  await app.waitFor("id:surface.tasks");
  await app.press("id:surface.tasks");
  await app.waitFor("id:tasks.list.title");
  return app;
}

for (const [locale, expectedTitle, forbiddenTitle] of [
  ["en", "Automations", "Scheduled tasks"],
  ["zh-CN", "自动化", "定时任务"],
] as const) {
  test(`Chrome Budget (${locale}): H1 matches sidebar nav label, <= 1 single-row filter bar, and 0 funnel icon`, async () => {
    const app = await openAutomations("multi-unread", locale);
    await app.waitFor("id:tasks.filterBar");

    // 1. Page H1 === sidebar nav label; old divergent H1 is strictly forbidden.
    const h1Text = app.texts("id:tasks.list.title").join("").trim();
    const sidebarText = app.texts("id:surface.tasks").join(" ");
    expect(h1Text).toBe(expectedTitle);
    expect(sidebarText).toContain(expectedTitle);
    expect(h1Text).not.toBe(forbiddenTitle);

    // 2. Strictly <= 1 filter/tab bar row; Inbox | Rules top tabs do NOT exist.
    expect(app.count("id:tasks.filterBar")).toBe(1);
    expect(app.count("id:tasks.inbox")).toBe(0);
    expect(app.count("id:tasks.rules")).toBe(0);
    for (const bannedTab of ["Inbox", "Rules", "待阅进展", "规则库"]) {
      expect(app.texts().some((t) => t.trim() === bannedTab)).toBe(false);
    }

    // Full structural layout-tree audit: ALL rendered controls & distinct horizontal row bands
    // between tasks.list.header and tasks.table MUST fit in strictly 1 row band (catches distinct-ID
    // second bars like tasks.scopeBar or unnamed bars).
    const paneNode = findNode(app.layoutTree(), (n) => n.testID === "tasks.list.pane");
    expect(paneNode).toBeTruthy();
    const audit = auditAutomationsChromeAboveList(paneNode!, {
      maxFilterRows: 1,
      expectFilterRows: 1,
    });
    expect(audit.violations).toEqual([]);
    expect(audit.ok).toBe(true);
    expect(audit.directChromeRowsAboveScroll.length).toBe(1);
    expect(audit.directChromeRowsAboveScroll[0].testID).toBe("tasks.filterBar");
    expect(audit.distinctRowBandsAboveBody.length).toBe(1);

    // Header must contain ONLY the primary New button (no smuggled filter/tab buttons).
    const headerButtons = countAccessibilityButtons(app.accessibility("id:tasks.list.header"));
    expect(headerButtons).toBe(1);

    // Geometry check: Active, Completed, and This project share one horizontal row.
    const activeLayout = app.layout("id:tasks.active")!;
    const completedLayout = app.layout("id:tasks.completed")!;
    const projectLayout = app.layout("id:tasks.currentProject")!;
    expect(Math.abs(activeLayout.y - completedLayout.y)).toBeLessThanOrEqual(2);
    expect(Math.abs(activeLayout.y - projectLayout.y)).toBeLessThanOrEqual(2);
    expect(projectLayout.x).toBeGreaterThan(completedLayout.x + completedLayout.width);

    // 3. Zero standalone filter funnel button alongside Search.
    expect(app.count("id:tasks.list.filter")).toBe(0);
    expect(app.count("id:tasks.list.filter.activeDot")).toBe(0);
    expect(app.count("id:tasks.filter.all")).toBe(0);
    expect(app.count("id:tasks.filter.enabled")).toBe(0);
    expect(app.count("id:tasks.filter.paused")).toBe(0);
  });
}

test("Chrome Budget runtime negative mutation: rejects distinct-ID tasks.scopeBar, unnamed bar, and stacked filterBar rows", async () => {
  const app = await openAutomations("multi-unread", "en");
  await app.waitFor("id:tasks.filterBar");
  const paneNode = findNode(app.layoutTree(), (n) => n.testID === "tasks.list.pane")!;
  expect(paneNode).toBeTruthy();

  const filterBar = findNode(paneNode.children, (n) => n.testID === "tasks.filterBar")!;
  const scrollNode = findNode(paneNode.children, (n) => n.type === "scroll");
  const isScrollBodyChild = (child: LayoutTreeNode) =>
    child.type === "scroll" || containsNode(child, scrollNode);
  const extraRowHeight = 36;
  const scopeRowY = filterBar.frame.y + filterBar.frame.height + 4;

  // Mutation A: distinct testID ("tasks.scopeBar") horizontal row with All projects / Current project above scroll container.
  const scopeBarNode: LayoutTreeNode = {
    type: "view",
    testID: "tasks.scopeBar",
    frame: { x: filterBar.frame.x, y: scopeRowY, width: filterBar.frame.width, height: 32 },
    hidden: false,
    clipped: false,
    children: [
      {
        type: "view",
        frame: { x: filterBar.frame.x, y: scopeRowY + 4, width: 92, height: 24 },
        hidden: false,
        clipped: false,
        children: [
          {
            type: "text",
            frame: { x: filterBar.frame.x + 8, y: scopeRowY + 8, width: 76, height: 16 },
            hidden: false,
            clipped: false,
            children: [],
          },
        ],
      },
      {
        type: "view",
        frame: { x: filterBar.frame.x + 100, y: scopeRowY + 4, width: 112, height: 24 },
        hidden: false,
        clipped: false,
        children: [
          {
            type: "text",
            frame: { x: filterBar.frame.x + 108, y: scopeRowY + 8, width: 96, height: 16 },
            hidden: false,
            clipped: false,
            children: [],
          },
        ],
      },
    ],
  };

  const mutatedWithScopeBar: LayoutTreeNode = {
    ...paneNode,
    children: paneNode.children.flatMap((child) =>
      isScrollBodyChild(child)
        ? [scopeBarNode, cloneLayoutNode(child, extraRowHeight)]
        : [cloneLayoutNode(child, 0)],
    ),
  };
  const scopeAudit = auditAutomationsChromeAboveList(mutatedWithScopeBar, {
    maxFilterRows: 1,
    expectFilterRows: 1,
  });
  expect(scopeAudit.ok).toBe(false);
  expect(scopeAudit.directChromeRowsAboveScroll.length).toBe(2);
  expect(scopeAudit.distinctRowBandsAboveBody.length).toBe(2);
  expect(scopeAudit.violations.some((v) => v.includes("tasks.scopeBar"))).toBe(true);

  // Mutation B: unnamed second filter row (no testID at all) above scroll container.
  const unnamedBarNode: LayoutTreeNode = { ...scopeBarNode, testID: null };
  const mutatedWithUnnamedBar: LayoutTreeNode = {
    ...paneNode,
    children: paneNode.children.flatMap((child) =>
      isScrollBodyChild(child)
        ? [unnamedBarNode, cloneLayoutNode(child, extraRowHeight)]
        : [cloneLayoutNode(child, 0)],
    ),
  };
  const unnamedAudit = auditAutomationsChromeAboveList(mutatedWithUnnamedBar, {
    maxFilterRows: 1,
    expectFilterRows: 1,
  });
  expect(unnamedAudit.ok).toBe(false);
  expect(unnamedAudit.directChromeRowsAboveScroll.length).toBe(2);
  expect(unnamedAudit.distinctRowBandsAboveBody.length).toBe(2);

  // Mutation C: second horizontal row stacked INSIDE tasks.filterBar (still only 1 direct child, but 2 row bands!).
  const mutatedStackedInsideFilterBar: LayoutTreeNode = {
    ...paneNode,
    children: paneNode.children.map((child) => {
      if (child.testID === "tasks.filterBar") {
        return {
          ...cloneLayoutNode(child, 0),
          frame: { ...child.frame, height: child.frame.height + extraRowHeight },
          children: [...child.children.map((c) => cloneLayoutNode(c, 0)), scopeBarNode],
        };
      }
      if (isScrollBodyChild(child)) {
        return cloneLayoutNode(child, extraRowHeight);
      }
      return cloneLayoutNode(child, 0);
    }),
  };
  const stackedInsideAudit = auditAutomationsChromeAboveList(mutatedStackedInsideFilterBar, {
    maxFilterRows: 1,
    expectFilterRows: 1,
  });
  expect(stackedInsideAudit.ok).toBe(false);
  expect(stackedInsideAudit.directChromeRowsAboveScroll.length).toBe(1);
  expect(stackedInsideAudit.distinctRowBandsAboveBody.length).toBe(2);
});

test("Chrome Budget: unread postback preview renders inline on task rows, highlights Run History, and clears on inspection", async () => {
  const app = await openAutomations("multi-unread", "en");
  await app.waitFor("id:tasks.row.t-ci");

  // Header shows subtle muted unread count only when unread > 0.
  expect(app.texts("id:tasks.list.unreadSummary").join("")).toBe("2 unread updates");

  // Unread task row renders blue unread dot + concise inline preview line.
  expect(app.count("id:tasks.row.unreadDot.t-ci")).toBe(1);
  expect(app.texts("id:tasks.row.preview.t-ci").join("")).toContain("0 flakes this week");
  expect(app.count("id:tasks.completed.unreadDot")).toBe(1);

  // This project toggle narrows to current project cleanly and toggles back.
  expect(app.count("id:tasks.row.t-relay")).toBe(1);
  await app.press("id:tasks.currentProject");
  await app.waitUntil(() => app.count("id:tasks.row.t-relay") === 0);
  expect(app.count("id:tasks.row.t-ci")).toBe(1);
  await app.press("id:tasks.currentProject");
  await app.waitFor("id:tasks.row.t-relay");

  // Clicking unread task row opens right-side Run History inspector, highlights unread run, and marks read.
  await app.press("id:tasks.row.t-ci");
  await app.waitFor("id:tasks.inspector.root");
  await app.waitFor("id:tasks.inspector.findingCard");
  await app.waitFor("id:tasks.run.unread.run-ci-1");
  await app.waitUntil(() => app.count("id:tasks.row.unreadDot.t-ci") === 0);
  expect(app.texts("id:tasks.list.unreadSummary").join("")).toBe("1 unread update");
  expect(JSON.parse(app.texts("id:budget.markReadLog").join(""))).toContain("t-ci:2");

  // Switching to Completed shows unread completed task inline; clicking marks read and clears header unread count.
  await app.press("id:tasks.completed");
  await app.waitFor("id:tasks.row.t-done");
  expect(app.count("id:tasks.row.unreadDot.t-done")).toBe(1);
  expect(app.texts("id:tasks.row.preview.t-done").join("")).toContain("PR merged");
  await app.press("id:tasks.row.t-done");
  await app.waitUntil(() => app.count("id:tasks.row.unreadDot.t-done") === 0);
  await app.waitUntil(() => app.count("id:tasks.list.unreadSummary") === 0);
  expect(app.count("id:tasks.completed.unreadDot")).toBe(0);
});

test("Chrome Budget: Empty (0 tasks) and Single (1 completed task) states stay calm and uncluttered", async () => {
  // Empty state: 0 filter rows, 0 funnel button, 0 unread summary, calm templates.
  const emptyApp = await openAutomations("empty", "en");
  await emptyApp.waitFor("id:tasks.empty");
  expect(emptyApp.texts("id:tasks.list.title").join("")).toBe("Automations");
  expect(emptyApp.count("id:tasks.filterBar")).toBe(0);
  expect(emptyApp.count("id:tasks.list.filter")).toBe(0);
  expect(emptyApp.count("id:tasks.list.unreadSummary")).toBe(0);
  const emptyPane = findNode(emptyApp.layoutTree(), (n) => n.testID === "tasks.list.pane")!;
  const emptyAudit = auditAutomationsChromeAboveList(emptyPane, {
    maxFilterRows: 0,
    expectFilterRows: 0,
  });
  expect(emptyAudit.violations).toEqual([]);

  // Single completed task state: 1 filter row with Active 0 / Completed 1, zero unread noise.
  const singleApp = await openAutomations("single", "en");
  await singleApp.waitFor("id:tasks.filterBar");
  expect(singleApp.count("id:tasks.filterBar")).toBe(1);
  expect(singleApp.count("id:tasks.list.filter")).toBe(0);
  expect(singleApp.count("id:tasks.list.unreadSummary")).toBe(0);
  const singlePane = findNode(singleApp.layoutTree(), (n) => n.testID === "tasks.list.pane")!;
  const singleAudit = auditAutomationsChromeAboveList(singlePane, {
    maxFilterRows: 1,
    expectFilterRows: 1,
  });
  expect(singleAudit.violations).toEqual([]);
  expect(singleApp.texts("id:tasks.active").join(" ")).toContain("0");
  expect(singleApp.texts("id:tasks.completed").join(" ")).toContain("1");
  await singleApp.press("id:tasks.completed");
  await singleApp.waitFor("id:tasks.row.t-single");
  expect(singleApp.texts("id:tasks.row.preview.t-single").join("")).toContain("Greeting sent cleanly.");
});
