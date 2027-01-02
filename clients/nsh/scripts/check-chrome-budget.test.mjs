import assert from "node:assert/strict";
import test from "node:test";
import {
  CHROME_BUDGET_CONTRACT,
  checkAutomationsChromeBudget,
  checkChromeBudgetTree,
} from "./check-chrome-budget.mjs";

const CLEAN_COPY = `
const ZH_COPY: SchedulesCopy = {
  title: "自动化",
};
const EN_COPY: SchedulesCopy = {
  title: "Automations",
};
`;

const CLEAN_SIDEBAR = `
<BaseButton testID="surface.tasks" accessibilityLabel={uiLocale() === "zh-CN" ? "自动化" : "Automations"}>
  <Text>{uiLocale() === "zh-CN" ? "自动化" : "Automations"}</Text>
</BaseButton>
`;

const CLEAN_LIST_PANE = `
export function ScheduleListPane() {
  return (
    <View>
      <Text testID="tasks.list.title">{copy().title}</Text>
      <View testID="tasks.filterBar">
        <Button testID="tasks.active">Active</Button>
        <Button testID="tasks.completed">Completed</Button>
        <Button testID="tasks.currentProject">This project</Button>
      </View>
      <View testID={\`tasks.row.unreadDot.\${row.id}\`} />
      <Text testID={\`tasks.row.preview.\${row.id}\`}>{preview}</Text>
    </View>
  );
}
`;

test("Chrome Budget contract documents <= 1 filter row, H1 === nav, and 0 funnel icons across governed pages", () => {
  assert.equal(CHROME_BUDGET_CONTRACT.maxTopFilterRows, 1);
  assert.equal(CHROME_BUDGET_CONTRACT.maxStandaloneFilterFunnelBesideSearch, 0);
  assert.equal(CHROME_BUDGET_CONTRACT.requireH1MatchesSidebarNav, true);
  assert.deepEqual(CHROME_BUDGET_CONTRACT.governedPages, ["Automations", "Plugins", "Settings"]);
});

test("clean Option A Automations fixture passes Chrome Budget with zero violations", () => {
  const violations = checkAutomationsChromeBudget({
    listPaneSource: CLEAN_LIST_PANE,
    copySource: CLEAN_COPY,
    sidebarSource: CLEAN_SIDEBAR,
  });
  assert.deepEqual(violations, []);
});

test("regression controls: catches divergent H1 ('Scheduled tasks'), Inbox/Rules tab stacking, and standalone ListFilter funnel icon", () => {
  // 1. Divergent H1 title ("Scheduled tasks" / "定时任务") fails immediately.
  const badCopy = `
    const ZH_COPY: SchedulesCopy = { title: "定时任务" };
    const EN_COPY: SchedulesCopy = { title: "Scheduled tasks" };
  `;
  const titleViolations = checkAutomationsChromeBudget({
    listPaneSource: CLEAN_LIST_PANE,
    copySource: badCopy,
    sidebarSource: CLEAN_SIDEBAR,
  });
  assert.ok(
    titleViolations.filter((v) => v.ruleId === "h1-matches-nav-label").length >= 2,
    `Expected both EN and ZH H1 mismatch violations, got ${JSON.stringify(titleViolations)}`,
  );

  // 2. Stacked Inbox | Rules top tabs fail immediately.
  const stackedTabsPane =
    CLEAN_LIST_PANE +
    `<Button testID="tasks.inbox">Inbox</Button><Button testID="tasks.rules">Rules</Button>`;
  const tabViolations = checkAutomationsChromeBudget({
    listPaneSource: stackedTabsPane,
    copySource: CLEAN_COPY,
    sidebarSource: CLEAN_SIDEBAR,
  });
  assert.ok(
    tabViolations.some((v) => v.ruleId === "no-stacked-inbox-rules-tabs"),
    `Expected no-stacked-inbox-rules-tabs violation, got ${JSON.stringify(tabViolations)}`,
  );

  // 3. Standalone ListFilter funnel button beside Search fails immediately.
  const funnelPane =
    `import { ListFilter } from "nsh-icon-lucide";\n` +
    CLEAN_LIST_PANE +
    `<Button testID="tasks.list.filter"><Icon icon={ListFilter} /></Button>`;
  const funnelViolations = checkAutomationsChromeBudget({
    listPaneSource: funnelPane,
    copySource: CLEAN_COPY,
    sidebarSource: CLEAN_SIDEBAR,
  });
  assert.ok(
    funnelViolations.some((v) => v.ruleId === "no-standalone-filter-funnel"),
    `Expected no-standalone-filter-funnel violation, got ${JSON.stringify(funnelViolations)}`,
  );

  // 4. Multiple filter bars violate <= 1 filter row budget.
  const doubleBarPane = CLEAN_LIST_PANE + `<View testID="tasks.filterBar" />`;
  const doubleBarViolations = checkAutomationsChromeBudget({
    listPaneSource: doubleBarPane,
    copySource: CLEAN_COPY,
    sidebarSource: CLEAN_SIDEBAR,
  });
  assert.ok(
    doubleBarViolations.some((v) => v.ruleId === "max-one-filter-row"),
    `Expected max-one-filter-row violation, got ${JSON.stringify(doubleBarViolations)}`,
  );

  // 5. Removing inline unread dot/preview breaks unread folding invariant.
  const noUnreadFoldPane = CLEAN_LIST_PANE.replace("tasks.row.unreadDot.", "tasks.row.dot.");
  const foldViolations = checkAutomationsChromeBudget({
    listPaneSource: noUnreadFoldPane,
    copySource: CLEAN_COPY,
    sidebarSource: CLEAN_SIDEBAR,
  });
  assert.ok(
    foldViolations.some((v) => v.ruleId === "inline-unread-folding"),
    `Expected inline-unread-folding violation, got ${JSON.stringify(foldViolations)}`,
  );
});

test("real clients/nsh Automations source tree passes Chrome Budget with zero violations", () => {
  const result = checkChromeBudgetTree();
  assert.equal(
    result.ok,
    true,
    `Real NSH tree violated Chrome Budget:\n${JSON.stringify(result.violations, null, 2)}`,
  );
});
