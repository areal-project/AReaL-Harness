#!/usr/bin/env node
/**
 * Permanent NSH Chrome Budget Structural Gate (`check-nsh-chrome-budget`).
 *
 * Deterministic, zero-Cargo-build static guardrail that runs automatically in
 * `pnpm --dir clients/nsh run lint` and Linux CI (`nsh-typecheck`) to prevent
 * concept stacking and header chrome bloat from silently regressing.
 *
 * General NSH Chrome Budget Contract for ALL management / list pages
 * (`Automations`, `Plugins`, `Settings`, and any future list workspace):
 *   1. H1 === Sidebar nav label: Every top-level page H1 MUST match its
 *      sidebar navigation entry 100% in every supported locale.
 *   2. <= 1 top filter/tab row: At most ONE horizontal filter/tab bar row may
 *      sit above the primary list. Never stack two rows of tabs/filters
 *      (e.g. `Inbox | Rules` stacked above `Active | Completed | This project`).
 *   3. Zero redundant filter funnel icon beside Search: Do not place a
 *      standalone `ListFilter` funnel dropdown button next to the Search input
 *      when inline tabs/toggles already cover the page's primary segments.
 *   4. Fold unread/status updates onto existing rows: Surface unread progress
 *      directly on task rows (accent dot + single-line preview) and clear on
 *      row inspection instead of adding a second top-level Inbox tab.
 *
 * To enroll a new management/list page (`Plugins`, `Settings`, etc.), add an
 * entry to `CHROME_BUDGET_PAGES` below.
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const defaultNshRoot = resolve(scriptDir, "..");

export const CHROME_BUDGET_CONTRACT = Object.freeze({
  maxTopFilterRows: 1,
  maxStandaloneFilterFunnelBesideSearch: 0,
  requireH1MatchesSidebarNav: true,
  governedPages: Object.freeze(["Automations", "Plugins", "Settings"]),
});

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

function extractLocaleTitle(copySource, blockName) {
  const startPattern = new RegExp(`const\\s+${blockName}\\s*:\\s*\\w+\\s*=\\s*\\{`);
  const startMatch = startPattern.exec(copySource);
  if (!startMatch) return null;
  const slice = copySource.slice(startMatch.index, startMatch.index + 600);
  const titleMatch = /\btitle\s*:\s*"([^"]+)"/.exec(slice);
  return titleMatch ? titleMatch[1] : null;
}

function countMatches(source, regex) {
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const re = new RegExp(regex.source, flags);
  let count = 0;
  while (re.exec(source) !== null) count += 1;
  return count;
}

/**
 * Validates the Automations (`features/tasks`) page against the NSH Chrome Budget.
 */
export function checkAutomationsChromeBudget({
  listPaneSource,
  copySource,
  sidebarSource,
}) {
  const violations = [];
  const cleanPane = stripComments(listPaneSource);
  const cleanCopy = stripComments(copySource);

  // 1. Page H1 === Sidebar nav label ("Automations" / "自动化"); "Scheduled tasks" H1 is forbidden.
  const enTitle = extractLocaleTitle(cleanCopy, "EN_COPY");
  const zhTitle = extractLocaleTitle(cleanCopy, "ZH_COPY");
  if (enTitle !== "Automations") {
    violations.push({
      page: "Automations",
      ruleId: "h1-matches-nav-label",
      file: "features/tasks/schedulesCopy.ts",
      message: `EN_COPY.title must be "Automations" (matching sidebar nav); found ${JSON.stringify(enTitle)}.`,
    });
  }
  if (zhTitle !== "自动化") {
    violations.push({
      page: "Automations",
      ruleId: "h1-matches-nav-label",
      file: "features/tasks/schedulesCopy.ts",
      message: `ZH_COPY.title must be "自动化" (matching sidebar nav); found ${JSON.stringify(zhTitle)}.`,
    });
  }
  if (sidebarSource) {
    const cleanSidebar = stripComments(sidebarSource);
    const tasksIdx = cleanSidebar.indexOf('testID="surface.tasks"');
    if (tasksIdx >= 0) {
      const navSlice = cleanSidebar.slice(tasksIdx, tasksIdx + 1200);
      if (enTitle && !navSlice.includes(`"${enTitle}"`)) {
        violations.push({
          page: "Automations",
          ruleId: "h1-matches-nav-label",
          file: "features/tasks/schedulesCopy.ts",
          message: `EN_COPY.title (${JSON.stringify(enTitle)}) does not match Sidebar surface.tasks nav label.`,
        });
      }
      if (zhTitle && !navSlice.includes(`"${zhTitle}"`)) {
        violations.push({
          page: "Automations",
          ruleId: "h1-matches-nav-label",
          file: "features/tasks/schedulesCopy.ts",
          message: `ZH_COPY.title (${JSON.stringify(zhTitle)}) does not match Sidebar surface.tasks nav label.`,
        });
      }
    }
  }
  if (!/testID="tasks\.list\.title"/.test(cleanPane)) {
    violations.push({
      page: "Automations",
      ruleId: "h1-testid-required",
      file: "features/tasks/ScheduleListPane.tsx",
      message: `Page H1 must carry testID="tasks.list.title" so runtime tests can verify H1 === sidebar nav label.`,
    });
  }

  // 2. Strictly <= 1 filter/tab bar row above the task list; Inbox | Rules double-tab stack is forbidden.
  const forbiddenTabTestIds = ["tasks.inbox", "tasks.rules"];
  for (const testId of forbiddenTabTestIds) {
    if (cleanPane.includes(`"${testId}"`) || cleanPane.includes(`'${testId}'`)) {
      violations.push({
        page: "Automations",
        ruleId: "no-stacked-inbox-rules-tabs",
        file: "features/tasks/ScheduleListPane.tsx",
        message: `Forbidden top-level tab testID "${testId}" found. Automations must use <= 1 filter row (Active | Completed + This project) and fold unread updates onto task rows.`,
      });
    }
  }
  if (/"Inbox"|"待阅进展"|"Rules"|"规则库"/.test(cleanPane)) {
    violations.push({
      page: "Automations",
      ruleId: "no-stacked-inbox-rules-tabs",
      file: "features/tasks/ScheduleListPane.tsx",
      message: `Forbidden Inbox/Rules tab copy found in ScheduleListPane.tsx. Do not reintroduce stacked Inbox | Rules tabs.`,
    });
  }
  const filterBarCount = countMatches(cleanPane, /testID="tasks\.filterBar"/);
  if (filterBarCount !== 1) {
    violations.push({
      page: "Automations",
      ruleId: "max-one-filter-row",
      file: "features/tasks/ScheduleListPane.tsx",
      message: `Expected exactly 1 single-row filter bar (testID="tasks.filterBar"), found ${filterBarCount}.`,
    });
  }
  for (const requiredControl of ["tasks.active", "tasks.completed", "tasks.currentProject"]) {
    if (!cleanPane.includes(`testID="${requiredControl}"`)) {
      violations.push({
        page: "Automations",
        ruleId: "single-filter-row-controls",
        file: "features/tasks/ScheduleListPane.tsx",
        message: `Single filter row must expose testID="${requiredControl}".`,
      });
    }
  }

  // 3. Zero standalone filter funnel icon button beside Search.
  if (/\bListFilter\b/.test(cleanPane)) {
    violations.push({
      page: "Automations",
      ruleId: "no-standalone-filter-funnel",
      file: "features/tasks/ScheduleListPane.tsx",
      message: `Standalone ListFilter funnel icon is forbidden alongside Search on Automations.`,
    });
  }
  const forbiddenFunnelTestIds = [
    "tasks.list.filter",
    "tasks.list.filter.activeDot",
    "tasks.filter.all",
    "tasks.filter.enabled",
    "tasks.filter.paused",
  ];
  for (const testId of forbiddenFunnelTestIds) {
    if (cleanPane.includes(`"${testId}"`) || cleanPane.includes(`'${testId}'`)) {
      violations.push({
        page: "Automations",
        ruleId: "no-standalone-filter-funnel",
        file: "features/tasks/ScheduleListPane.tsx",
        message: `Forbidden standalone filter funnel control "${testId}" found in ScheduleListPane.tsx.`,
      });
    }
  }

  // 4. Inline unread postback indicator + preview line on task rows.
  if (!cleanPane.includes("tasks.row.unreadDot.") || !cleanPane.includes("tasks.row.preview.")) {
    violations.push({
      page: "Automations",
      ruleId: "inline-unread-folding",
      file: "features/tasks/ScheduleListPane.tsx",
      message: `Task rows must surface unread updates inline via tasks.row.unreadDot.<id> and tasks.row.preview.<id>.`,
    });
  }

  return violations;
}

/**
 * Extensible registry of NSH management/list pages checked by the Chrome Budget gate.
 * Future pages (Plugins, Settings list views) register here to inherit CI enforcement.
 */
export const CHROME_BUDGET_PAGES = Object.freeze([
  {
    name: "Automations",
    check(nshRoot) {
      const listPaneSource = readFileSync(
        join(nshRoot, "features/tasks/ScheduleListPane.tsx"),
        "utf8",
      );
      const copySource = readFileSync(
        join(nshRoot, "features/tasks/schedulesCopy.ts"),
        "utf8",
      );
      const sidebarSource = readFileSync(
        join(nshRoot, "features/sidebar/Sidebar.tsx"),
        "utf8",
      );
      return checkAutomationsChromeBudget({ listPaneSource, copySource, sidebarSource });
    },
  },
]);

export function checkChromeBudgetTree(nshRoot = defaultNshRoot) {
  const violations = [];
  for (const page of CHROME_BUDGET_PAGES) {
    violations.push(...page.check(nshRoot));
  }
  return {
    ok: violations.length === 0,
    checkedPages: CHROME_BUDGET_PAGES.map((p) => p.name),
    violations,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkChromeBudgetTree(defaultNshRoot);
  if (!result.ok) {
    for (const v of result.violations) {
      console.error(`[check-nsh-chrome-budget] ${v.page} (${v.ruleId}) ${v.file}: ${v.message}`);
    }
    process.exitCode = 1;
  } else {
    console.log(
      `check-nsh-chrome-budget: OK (${result.checkedPages.length} page spec: ${result.checkedPages.join(", ")}, 0 violations)`,
    );
  }
}
