import assert from "node:assert/strict";
import test from "node:test";
import {
  CHROME_BUDGET_CONTRACT,
  checkAutomationsChromeBudget,
  checkChromeBudgetTree,
  checkProvidersChromeBudget,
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
  const addButton = () => <Button testID="tasks.new">New</Button>;
  return (
    <View testID="tasks.list.pane" class="flex-1 flex-col">
      <View testID="tasks.list.header" class="flex-row items-center justify-between">
        <Text testID="tasks.list.title">{copy().title}</Text>
        {addButton()}
      </View>
      <View testID="tasks.filterBar" class="flex-row items-center justify-between">
        <View class="flex-row items-center gap-1">
          <Button testID="tasks.active">Active</Button>
          <Button testID="tasks.completed">Completed</Button>
        </View>
        <Button testID="tasks.currentProject">This project</Button>
      </View>
      <ScrollArea class="flex-1 min-h-0">
        <View testID="tasks.table">
          <View testID={\`tasks.row.unreadDot.\${row.id}\`} />
          <Text testID={\`tasks.row.preview.\${row.id}\`}>{preview}</Text>
        </View>
      </ScrollArea>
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

test("JSX expression testID syntax (testID={\"...\"}) passes cleanly without false positives", () => {
  const exprSyntaxPane = CLEAN_LIST_PANE
    .replace('testID="tasks.list.pane"', 'testID={"tasks.list.pane"}')
    .replace('testID="tasks.list.header"', "testID={'tasks.list.header'}")
    .replace('testID="tasks.list.title"', 'testID={"tasks.list.title"}')
    .replace('testID="tasks.filterBar"', 'testID={"tasks.filterBar"}')
    .replace('testID="tasks.active"', "testID={'tasks.active'}")
    .replace('testID="tasks.completed"', 'testID={"tasks.completed"}')
    .replace('testID="tasks.currentProject"', "testID={`tasks.currentProject`}");
  const exprSyntaxSidebar = CLEAN_SIDEBAR.replace(
    'testID="surface.tasks"',
    'testID={"surface.tasks"}',
  );
  const violations = checkAutomationsChromeBudget({
    listPaneSource: exprSyntaxPane,
    copySource: CLEAN_COPY,
    sidebarSource: exprSyntaxSidebar,
  });
  assert.deepEqual(violations, []);
});

test("regression controls: catches divergent H1, Inbox/Rules tab stacking, funnel icon, and unread folding loss", () => {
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
  const stackedTabsPane = CLEAN_LIST_PANE.replace(
    "<ScrollArea",
    `<View testID="tasks.inboxBar" class="flex-row"><Button testID="tasks.inbox">Inbox</Button><Button testID="tasks.rules">Rules</Button></View>\n      <ScrollArea`,
  );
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
    CLEAN_LIST_PANE.replace(
      "{addButton()}",
      `<Button testID="tasks.list.filter"><Icon icon={ListFilter} /></Button>\n        {addButton()}`,
    );
  const funnelViolations = checkAutomationsChromeBudget({
    listPaneSource: funnelPane,
    copySource: CLEAN_COPY,
    sidebarSource: CLEAN_SIDEBAR,
  });
  assert.ok(
    funnelViolations.some((v) => v.ruleId === "no-standalone-filter-funnel"),
    `Expected no-standalone-filter-funnel violation, got ${JSON.stringify(funnelViolations)}`,
  );

  // 4. Duplicate tasks.filterBar (including JSX expression syntax) violates <= 1 filter row budget.
  const doubleBarPane = CLEAN_LIST_PANE.replace(
    "<ScrollArea",
    `<View testID={"tasks.filterBar"} class="flex-row"><Button>Extra</Button></View>\n      <ScrollArea`,
  );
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

test("structural row gate: catches distinct-ID second filter row (tasks.scopeBar), unnamed row, stacked flex-col row, helper closure, and header smuggling", () => {
  // 1. Distinct testID ("tasks.scopeBar") horizontal filter row above <ScrollArea> MUST fail.
  const scopeBarPane = CLEAN_LIST_PANE.replace(
    "<ScrollArea",
    `<View testID="tasks.scopeBar" class="flex-row items-center gap-2 px-8 pb-2">
        <Button onPress={() => local.set(false)}>All projects</Button>
        <Button onPress={() => local.set(true)}>Current project</Button>
      </View>
      <ScrollArea`,
  );
  const scopeBarViolations = checkAutomationsChromeBudget({
    listPaneSource: scopeBarPane,
    copySource: CLEAN_COPY,
    sidebarSource: CLEAN_SIDEBAR,
  });
  assert.ok(
    scopeBarViolations.some(
      (v) => v.ruleId === "max-one-filter-row" && v.message.includes("tasks.scopeBar"),
    ),
    `Expected max-one-filter-row violation naming tasks.scopeBar, got ${JSON.stringify(scopeBarViolations)}`,
  );

  // 2. Unnamed horizontal filter row (no testID at all) above <ScrollArea> MUST fail.
  const unnamedBarPane = CLEAN_LIST_PANE.replace(
    "<ScrollArea",
    `<View class="flex-row items-center gap-2">
        <Button onPress={() => local.set(false)}>All</Button>
        <Button onPress={() => local.set(true)}>Mine</Button>
      </View>
      <ScrollArea`,
  );
  const unnamedViolations = checkAutomationsChromeBudget({
    listPaneSource: unnamedBarPane,
    copySource: CLEAN_COPY,
    sidebarSource: CLEAN_SIDEBAR,
  });
  assert.ok(
    unnamedViolations.some((v) => v.ruleId === "max-one-filter-row"),
    `Expected max-one-filter-row violation for unnamed second row, got ${JSON.stringify(unnamedViolations)}`,
  );

  // 3. Two horizontal filter rows stacked vertically inside a single tasks.filterBar flex-col container MUST fail.
  const stackedInsideFilterBar = CLEAN_LIST_PANE.replace(
    '<View testID="tasks.filterBar" class="flex-row items-center justify-between">',
    '<View testID="tasks.filterBar" class="flex-col gap-2">',
  ).replace(
    '<Button testID="tasks.currentProject">This project</Button>',
    `<View class="flex-row items-center gap-1"><Button testID="tasks.currentProject">This project</Button></View>`,
  );
  const stackedInsideViolations = checkAutomationsChromeBudget({
    listPaneSource: stackedInsideFilterBar,
    copySource: CLEAN_COPY,
    sidebarSource: CLEAN_SIDEBAR,
  });
  assert.ok(
    stackedInsideViolations.some((v) => v.ruleId === "max-one-filter-row"),
    `Expected max-one-filter-row violation for flex-col stacked filterBar, got ${JSON.stringify(stackedInsideViolations)}`,
  );

  // 4. Second filter row rendered via helper closure before <ScrollArea> MUST fail.
  const helperScopeBarPane = CLEAN_LIST_PANE.replace(
    'const addButton = () => <Button testID="tasks.new">New</Button>;',
    `const addButton = () => <Button testID="tasks.new">New</Button>;
  const scopeBar = () => (
    <View testID="tasks.scopeBar" class="flex-row gap-2">
      <Button onPress={() => local.set(false)}>All projects</Button>
      <Button onPress={() => local.set(true)}>Current project</Button>
    </View>
  );`,
  ).replace("<ScrollArea", "{scopeBar()}\n      <ScrollArea");
  const helperViolations = checkAutomationsChromeBudget({
    listPaneSource: helperScopeBarPane,
    copySource: CLEAN_COPY,
    sidebarSource: CLEAN_SIDEBAR,
  });
  assert.ok(
    helperViolations.some(
      (v) => v.ruleId === "max-one-filter-row" && v.message.includes("tasks.scopeBar"),
    ),
    `Expected max-one-filter-row violation for helper closure scopeBar, got ${JSON.stringify(helperViolations)}`,
  );

  // 5. Filter buttons smuggled inside tasks.list.header MUST fail.
  const headerSmugglePane = CLEAN_LIST_PANE.replace(
    "{addButton()}",
    `<Button testID="tasks.scopeAll">All projects</Button>\n        {addButton()}`,
  );
  const headerSmuggleViolations = checkAutomationsChromeBudget({
    listPaneSource: headerSmugglePane,
    copySource: CLEAN_COPY,
    sidebarSource: CLEAN_SIDEBAR,
  });
  assert.ok(
    headerSmuggleViolations.some(
      (v) => v.ruleId === "max-one-filter-row" && v.message.includes("tasks.scopeAll"),
    ),
    `Expected max-one-filter-row violation for header-smuggled filter button, got ${JSON.stringify(headerSmuggleViolations)}`,
  );
});

test("real clients/nsh Automations and Providers source trees pass Chrome Budget with zero violations", () => {
  const result = checkChromeBudgetTree();
  assert.equal(
    result.ok,
    true,
    `Real NSH tree violated Chrome Budget:\n${JSON.stringify(result.violations, null, 2)}`,
  );
  assert.deepEqual(result.checkedPages, ["Automations", "Providers"]);
});

test("Providers Chrome Budget catches legacy Models nav label, fake More in plugins footer, and base64 PNG icons", () => {
  const violations = checkProvidersChromeBudget({
    copySource: `const EN_COPY = { nav: { models: "Models" } }; const ZH_COPY = { nav: { models: "模型设置" } };`,
    workbenchSource: `<Text>More in plugins</Text>`,
    settingsWindowSource: `<View />`,
    chatgptSource: `const png = "data:image/png;base64,AAA";`,
    iconsSource: `export const X = "";`,
  });
  assert.ok(violations.some((v) => v.ruleId === "h1-matches-nav-label"));
  assert.ok(violations.some((v) => v.ruleId === "no-fake-plugins-footer"));
  assert.ok(violations.some((v) => v.ruleId === "monochrome-svg-icons-only"));
});
