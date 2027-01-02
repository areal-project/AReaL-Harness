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
 *      (e.g. `Inbox | Rules` stacked above `Active | Completed | This project`,
 *      or a distinct-ID `tasks.scopeBar` row above the scroll container).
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

const INTERACTIVE_CONTROL_TAGS = new Set([
  "Button",
  "BaseButton",
  "Pressable",
  "TouchableOpacity",
  "TouchableHighlight",
  "InputGroupButton",
  "TabsTrigger",
  "SegmentedControlItem",
  "Toggle",
  "ToggleGroupItem",
  "Chip",
  "Pill",
]);

const BAR_COMPONENT_TAGS = new Set([
  "Tabs",
  "TabsList",
  "SegmentedControl",
  "ToggleGroup",
  "TabBar",
  "FilterBar",
]);

const CONTAINER_TAGS = new Set([
  "",
  "View",
  "Box",
  "Stack",
  "HStack",
  "VStack",
  "Flex",
  "Tabs",
  "TabsList",
  "SegmentedControl",
  "ToggleGroup",
  "TabBar",
  "FilterBar",
]);

const INTERACTIVE_ROLES = new Set([
  "button",
  "tab",
  "tablist",
  "toolbar",
  "radiogroup",
  "radio",
  "switch",
  "checkbox",
]);

const BAR_ROLES = new Set(["tablist", "toolbar", "radiogroup"]);

const BAR_TESTID_PATTERN =
  /(?:filterbar|scopebar|tabbar|filterrow|scoperow|toolbar|segmentbar|tabs|filters)$/i;

const ALLOWED_HEADER_INTERACTIVE_TESTIDS = new Set([
  "tasks.new",
  "tasks.search",
  "tasks.search.clear",
]);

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

const STATIC_TESTID_RE =
  /\btestID\s*=\s*(?:"([^"]+)"|'([^']+)'|\{\s*(?:"([^"]+)"|'([^']+)'|`([^`$]+)`)\s*\})/g;

function extractStaticTestId(attrs) {
  STATIC_TESTID_RE.lastIndex = 0;
  const m = STATIC_TESTID_RE.exec(attrs);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? null;
}

function countStaticTestId(source, targetId) {
  STATIC_TESTID_RE.lastIndex = 0;
  let count = 0;
  let m;
  while ((m = STATIC_TESTID_RE.exec(source)) !== null) {
    const val = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5];
    if (val === targetId) count += 1;
  }
  return count;
}

function hasStaticTestId(source, targetId) {
  return countStaticTestId(source, targetId) > 0;
}

function extractStaticAttr(attrs, attrName) {
  const re = new RegExp(
    `\\b${attrName}\\s*=\\s*(?:"([^"]+)"|'([^']+)'|\\{\\s*(?:"([^"]+)"|'([^']+)'|\`([^\`$]+)\`)\\s*\\})`,
  );
  const m = re.exec(attrs);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? null;
}

function extractClassText(attrs) {
  const re = /\b(?:class|className)\s*=\s*/g;
  const m = re.exec(attrs);
  if (!m) return "";
  let i = m.index + m[0].length;
  const ch = attrs[i];
  if (ch === '"' || ch === "'") {
    const end = skipQuotedString(attrs, i);
    return attrs.slice(i + 1, Math.max(i + 1, end - 1));
  }
  if (ch === "{") {
    const end = skipBalancedBraces(attrs, i);
    return attrs.slice(i + 1, Math.max(i + 1, end - 1));
  }
  return "";
}

function skipQuotedString(src, start) {
  const quote = src[start];
  let i = start + 1;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (quote === "`" && c === "$" && src[i + 1] === "{") {
      i = skipBalancedBraces(src, i + 1);
      continue;
    }
    if (c === quote) return i + 1;
    i += 1;
  }
  return src.length;
}

function skipBalancedBraces(src, start) {
  let depth = 0;
  let i = start;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      i = skipQuotedString(src, i);
      continue;
    }
    if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return src.length;
}

function isJsxStartAt(src, idx) {
  if (src[idx] !== "<") return false;
  if (src[idx + 1] === ">") return true; // JSX Fragment <>
  if (!/[A-Z]/.test(src[idx + 1] || "")) return false;
  // Exclude TS generics like `signal<Foo>` or `Array<Bar>` where `<` immediately follows an identifier/closing bracket.
  if (idx > 0 && /[A-Za-z0-9_$)\]]/.test(src[idx - 1])) return false;
  let j = idx + 1;
  while (j < src.length && /[A-Za-z0-9_.]/.test(src[j])) j += 1;
  const next = src[j];
  return next === ">" || next === "/" || /\s/.test(next || "");
}

function parseOpeningTag(src, start) {
  if (src[start] !== "<") return null;
  if (src[start + 1] === ">") {
    return { tag: "", attrs: "", selfClosing: false, end: start + 2 };
  }
  let i = start + 1;
  while (i < src.length && /[A-Za-z0-9_.]/.test(src[i])) i += 1;
  const tag = src.slice(start + 1, i);
  if (!tag || !/^[A-Z]/.test(tag)) return null;
  const attrsStart = i;
  let braceDepth = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      i = skipQuotedString(src, i);
      continue;
    }
    if (c === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (c === "}") {
      if (braceDepth === 0) return null;
      braceDepth -= 1;
      i += 1;
      continue;
    }
    if (braceDepth === 0) {
      if (c === "/" && src[i + 1] === ">") {
        return {
          tag,
          attrs: src.slice(attrsStart, i),
          selfClosing: true,
          end: i + 2,
        };
      }
      if (c === ">") {
        return {
          tag,
          attrs: src.slice(attrsStart, i),
          selfClosing: false,
          end: i + 1,
        };
      }
      if (c === ";" || c === "<") return null;
    }
    i += 1;
  }
  return null;
}

function makeJsxNode(tag, attrs, children = []) {
  return {
    tag,
    attrs,
    testID: extractStaticTestId(attrs),
    classText: extractClassText(attrs),
    role: extractStaticAttr(attrs, "role"),
    hasOnPress: /\bonPress\s*=/.test(attrs),
    children,
  };
}

function cloneNode(node) {
  return {
    ...node,
    children: node.children.map(cloneNode),
  };
}

function parseExpressionChildren(src, start, helperElements) {
  // start points to '{'
  const end = skipBalancedBraces(src, start);
  const children = [];
  let i = start + 1;
  const limit = Math.max(start + 1, end - 1);
  while (i < limit) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      i = skipQuotedString(src, i);
      continue;
    }
    if (isJsxStartAt(src, i)) {
      const parsed = parseJsxElement(src, i, limit, helperElements);
      if (parsed) {
        children.push(parsed.node);
        i = parsed.nextIndex;
        continue;
      }
    }
    if (helperElements && /[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < limit && /[A-Za-z0-9_$]/.test(src[j])) j += 1;
      const ident = src.slice(i, j);
      if (helperElements.has(ident)) {
        let k = j;
        while (k < limit && /\s/.test(src[k])) k += 1;
        if (src[k] === "(") {
          for (const hNode of helperElements.get(ident)) {
            children.push(cloneNode(hNode));
          }
        }
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return { children, nextIndex: end };
}

function parseJsxElement(src, start, limit = src.length, helperElements = null) {
  const open = parseOpeningTag(src, start);
  if (!open || open.end > limit) return null;
  if (open.selfClosing) {
    return { node: makeJsxNode(open.tag, open.attrs, []), nextIndex: open.end };
  }
  const children = [];
  let i = open.end;
  const closeToken = open.tag === "" ? "</>" : `</${open.tag}`;
  while (i < limit) {
    if (src.startsWith(closeToken, i)) {
      if (open.tag === "") {
        return { node: makeJsxNode(open.tag, open.attrs, children), nextIndex: i + 3 };
      }
      let j = i + closeToken.length;
      while (j < limit && /\s/.test(src[j])) j += 1;
      if (src[j] === ">") {
        return { node: makeJsxNode(open.tag, open.attrs, children), nextIndex: j + 1 };
      }
    }
    const c = src[i];
    if (c === "{") {
      const expr = parseExpressionChildren(src, i, helperElements);
      children.push(...expr.children);
      i = expr.nextIndex;
      continue;
    }
    if (isJsxStartAt(src, i)) {
      const child = parseJsxElement(src, i, limit, helperElements);
      if (child) {
        children.push(child.node);
        i = child.nextIndex;
        continue;
      }
    }
    i += 1;
  }
  return { node: makeJsxNode(open.tag, open.attrs, children), nextIndex: limit };
}

function parseJsxForest(src, helperElements = null) {
  const roots = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      i = skipQuotedString(src, i);
      continue;
    }
    if (isJsxStartAt(src, i)) {
      const parsed = parseJsxElement(src, i, src.length, helperElements);
      if (parsed) {
        roots.push(parsed.node);
        i = parsed.nextIndex;
        continue;
      }
    }
    i += 1;
  }
  return roots;
}

function findComponentBodyAndAboveListRegion(cleanPane) {
  const fnMatch = /export\s+function\s+ScheduleListPane\b/.exec(cleanPane);
  const startOffset = fnMatch ? fnMatch.index : 0;
  const tail = cleanPane.slice(startOffset);

  const boundaryPatterns = [
    /<(?:ScrollArea|ScrollView|FlatList|SectionList)\b/,
    /<View\b[^>]*\btestID\s*=\s*(?:"tasks\.table"|'tasks\.table'|\{\s*(?:"tasks\.table"|'tasks\.table'|`tasks\.table`)\s*\})/,
    /\btestID\s*=\s*\{\s*`tasks\.row\./,
    /["'`]tasks\.row\./,
  ];
  let boundary = tail.length;
  for (const pat of boundaryPatterns) {
    const m = pat.exec(tail);
    if (m && m.index < boundary) {
      boundary = m.index;
    }
  }
  return tail.slice(0, boundary);
}

function parseComponentAboveListTree(aboveListRegion) {
  // Find the component's main `return (` block by scanning top-level helper closures first.
  const helperElements = new Map();
  const helperDeclRe = /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*\([^)]*\)\s*=>\s*/g;
  // Locate the main return statement that yields the root pane (<View testID="tasks.list.pane" or last top-level `return (`).
  let mainReturnIdx = -1;
  const paneReturnRe = /\breturn\s*\(\s*<View\b[^>]*\btestID\s*=\s*(?:"tasks\.list\.pane"|'tasks\.list\.pane'|\{\s*(?:"tasks\.list\.pane"|'tasks\.list\.pane'|`tasks\.list\.pane`)\s*\})/;
  const paneMatch = paneReturnRe.exec(aboveListRegion);
  if (paneMatch) {
    mainReturnIdx = paneMatch.index;
  } else {
    // Fallback for minimal fixtures: find top-level `return (` outside helper blocks.
    let braceDepth = 0;
    let i = 0;
    const fnBodyStart = aboveListRegion.indexOf("{");
    if (fnBodyStart >= 0) {
      i = fnBodyStart;
      while (i < aboveListRegion.length) {
        const c = aboveListRegion[i];
        if (c === '"' || c === "'" || c === "`") {
          i = skipQuotedString(aboveListRegion, i);
          continue;
        }
        if (c === "{") braceDepth += 1;
        else if (c === "}") braceDepth -= 1;
        else if (braceDepth === 1 && aboveListRegion.startsWith("return", i)) {
          const prev = i > 0 ? aboveListRegion[i - 1] : " ";
          const after = aboveListRegion.slice(i + 6);
          if (!/[A-Za-z0-9_$]/.test(prev) && /^\s*\(\s*</.test(after)) {
            mainReturnIdx = i;
          }
        }
        i += 1;
      }
    }
  }

  if (mainReturnIdx >= 0) {
    const preamble = aboveListRegion.slice(0, mainReturnIdx);
    let m;
    while ((m = helperDeclRe.exec(preamble)) !== null) {
      const name = m[1];
      let bodyStart = m.index + m[0].length;
      while (bodyStart < preamble.length && /\s/.test(preamble[bodyStart])) bodyStart += 1;
      let bodyEnd = bodyStart;
      if (preamble[bodyStart] === "{") {
        bodyEnd = skipBalancedBraces(preamble, bodyStart);
      } else if (preamble[bodyStart] === "(") {
        let depth = 0;
        let p = bodyStart;
        while (p < preamble.length) {
          const ch = preamble[p];
          if (ch === '"' || ch === "'" || ch === "`") {
            p = skipQuotedString(preamble, p);
            continue;
          }
          if (ch === "(") depth += 1;
          else if (ch === ")") {
            depth -= 1;
            if (depth === 0) {
              bodyEnd = p + 1;
              break;
            }
          }
          p += 1;
        }
      } else if (isJsxStartAt(preamble, bodyStart)) {
        const parsed = parseJsxElement(preamble, bodyStart, preamble.length, null);
        if (parsed) {
          helperElements.set(name, [parsed.node]);
        }
        continue;
      }
      if (bodyEnd > bodyStart) {
        const nodes = parseJsxForest(preamble.slice(bodyStart, bodyEnd), helperElements);
        if (nodes.length > 0) {
          helperElements.set(name, nodes);
        }
      }
    }
    return parseJsxForest(aboveListRegion.slice(mainReturnIdx), helperElements);
  }

  return parseJsxForest(aboveListRegion, null);
}

function hasDescendant(node, predicate) {
  for (const child of node.children) {
    if (predicate(child) || hasDescendant(child, predicate)) return true;
  }
  return false;
}

function isInteractiveControlNode(node) {
  return (
    INTERACTIVE_CONTROL_TAGS.has(node.tag) ||
    BAR_COMPONENT_TAGS.has(node.tag) ||
    node.hasOnPress ||
    (node.role != null && INTERACTIVE_ROLES.has(node.role))
  );
}

function hasInteractiveDescendantOrSelf(node) {
  if (isInteractiveControlNode(node)) return true;
  return node.children.some(hasInteractiveDescendantOrSelf);
}

function isBarSignalNode(node) {
  if (BAR_COMPONENT_TAGS.has(node.tag)) return true;
  if (node.role != null && BAR_ROLES.has(node.role)) return true;
  if (node.testID && BAR_TESTID_PATTERN.test(node.testID)) return true;
  return false;
}

function isFilterRowCandidate(node) {
  return isBarSignalNode(node) || hasInteractiveDescendantOrSelf(node);
}

function isVerticalStackContainer(node) {
  if (node.tag === "") return true;
  if (node.testID === "tasks.list.pane") return true;
  if (hasDescendant(node, (n) => n.testID === "tasks.list.title" || n.testID === "tasks.list.header")) {
    return true;
  }
  if (!CONTAINER_TAGS.has(node.tag)) return false;
  const hasRow = /\bflex-row\b/.test(node.classText);
  const hasCol = /\bflex-col\b/.test(node.classText);
  if (hasCol && !hasRow) return true;
  if (!hasRow) {
    const containerBarChildren = node.children.filter(
      (c) => CONTAINER_TAGS.has(c.tag) && isFilterRowCandidate(c),
    );
    if (containerBarChildren.length >= 2) return true;
  }
  return false;
}

function collectDisallowedHeaderControls(node, out) {
  if (isInteractiveControlNode(node)) {
    if (!node.testID || !ALLOWED_HEADER_INTERACTIVE_TESTIDS.has(node.testID)) {
      out.push(node.testID ? `${node.tag}(testID=${node.testID})` : `<${node.tag}>`);
    }
    return;
  }
  for (const child of node.children) {
    collectDisallowedHeaderControls(child, out);
  }
}

function collectAboveListFilterRows(nodes) {
  const filterRows = [];
  const disallowedHeaderControls = [];

  function walk(node) {
    if (node.testID === "tasks.list.header") {
      collectDisallowedHeaderControls(node, disallowedHeaderControls);
      return;
    }
    if (isVerticalStackContainer(node)) {
      for (const child of node.children) walk(child);
      return;
    }
    if (isFilterRowCandidate(node)) {
      const label = node.testID
        ? `${node.tag}(testID=${node.testID})`
        : `<${node.tag}${node.role ? ` role=${node.role}` : ""}>`;
      filterRows.push({ label, testID: node.testID, tag: node.tag });
      return;
    }
    for (const child of node.children) walk(child);
  }

  for (const root of nodes) walk(root);
  return { filterRows, disallowedHeaderControls };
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
    const tasksMatch =
      /\btestID\s*=\s*(?:"surface\.tasks"|'surface\.tasks'|\{\s*(?:"surface\.tasks"|'surface\.tasks'|`surface\.tasks`)\s*\})/.exec(
        cleanSidebar,
      );
    if (tasksMatch) {
      const navSlice = cleanSidebar.slice(tasksMatch.index, tasksMatch.index + 1200);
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
  if (!hasStaticTestId(cleanPane, "tasks.list.title")) {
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

  const filterBarCount = countStaticTestId(cleanPane, "tasks.filterBar");
  if (filterBarCount !== 1) {
    violations.push({
      page: "Automations",
      ruleId: "max-one-filter-row",
      file: "features/tasks/ScheduleListPane.tsx",
      message: `Expected exactly 1 single-row filter bar (testID="tasks.filterBar"), found ${filterBarCount}.`,
    });
  }

  // Structural check over ALL filter/tab/bar rows above the list/scroll container (catches distinct testIDs like tasks.scopeBar or unnamed bars).
  const aboveListRegion = findComponentBodyAndAboveListRegion(cleanPane);
  const aboveListTree = parseComponentAboveListTree(aboveListRegion);
  const { filterRows, disallowedHeaderControls } = collectAboveListFilterRows(aboveListTree);

  if (filterRows.length > CHROME_BUDGET_CONTRACT.maxTopFilterRows) {
    violations.push({
      page: "Automations",
      ruleId: "max-one-filter-row",
      file: "features/tasks/ScheduleListPane.tsx",
      message: `Found ${filterRows.length} filter/tab rows above the list/scroll container (budget <= ${CHROME_BUDGET_CONTRACT.maxTopFilterRows}): ${filterRows.map((r) => r.label).join(", ")}.`,
    });
  } else if (filterRows.length === 0) {
    violations.push({
      page: "Automations",
      ruleId: "max-one-filter-row",
      file: "features/tasks/ScheduleListPane.tsx",
      message: `Expected 1 filter row above the list/scroll container, found 0.`,
    });
  }

  if (disallowedHeaderControls.length > 0) {
    violations.push({
      page: "Automations",
      ruleId: "max-one-filter-row",
      file: "features/tasks/ScheduleListPane.tsx",
      message: `Unexpected interactive filter/tab controls inside tasks.list.header: ${disallowedHeaderControls.join(", ")}.`,
    });
  }

  for (const requiredControl of ["tasks.active", "tasks.completed", "tasks.currentProject"]) {
    if (!hasStaticTestId(cleanPane, requiredControl)) {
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

export function checkProvidersChromeBudget({
  copySource,
  workbenchSource,
  settingsWindowSource,
  chatgptSource,
  iconsSource,
}) {
  const violations = [];
  const cleanCopy = stripComments(copySource);
  const enNavMatch = /const\s+EN_COPY[\s\S]*?\bnav\s*:\s*\{[\s\S]*?\bmodels\s*:\s*"([^"]+)"/.exec(
    cleanCopy,
  );
  const zhNavMatch = /const\s+ZH_COPY[\s\S]*?\bnav\s*:\s*\{[\s\S]*?\bmodels\s*:\s*"([^"]+)"/.exec(
    cleanCopy,
  );
  if (!enNavMatch || enNavMatch[1] !== "Providers") {
    violations.push({
      page: "Providers",
      ruleId: "h1-matches-nav-label",
      file: "features/settings/copy.ts",
      message: `EN_COPY.nav.models must be "Providers" (H1 === sidebar nav label); found ${JSON.stringify(enNavMatch?.[1] ?? null)}.`,
    });
  }
  if (!zhNavMatch || zhNavMatch[1] !== "供应商") {
    violations.push({
      page: "Providers",
      ruleId: "h1-matches-nav-label",
      file: "features/settings/copy.ts",
      message: `ZH_COPY.nav.models must be "供应商" (H1 === sidebar nav label); found ${JSON.stringify(zhNavMatch?.[1] ?? null)}.`,
    });
  }
  for (const [file, src] of [
    ["features/settings/pages/ModelsWorkbench.tsx", workbenchSource],
    ["features/settings/NativeSettingsWindow.tsx", settingsWindowSource],
  ]) {
    if (/More in plugins/i.test(stripComments(src))) {
      violations.push({
        page: "Providers",
        ruleId: "no-fake-plugins-footer",
        file,
        message: `Fake "More in plugins" footer is forbidden in ${file}.`,
      });
    }
  }
  for (const [file, src] of [
    ["features/settings/pages/ChatGPTSubscriptionSection.tsx", chatgptSource],
    ["features/settings/pages/providerIcons.ts", iconsSource],
  ]) {
    if (stripComments(src).includes("data:image/png")) {
      violations.push({
        page: "Providers",
        ruleId: "monochrome-svg-icons-only",
        file,
        message: `Base64 PNG provider icons are forbidden in ${file}; use monochrome currentColor SVGs.`,
      });
    }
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
  {
    name: "Providers",
    check(nshRoot) {
      const copySource = readFileSync(
        join(nshRoot, "features/settings/copy.ts"),
        "utf8",
      );
      const workbenchSource = readFileSync(
        join(nshRoot, "features/settings/pages/ModelsWorkbench.tsx"),
        "utf8",
      );
      const settingsWindowSource = readFileSync(
        join(nshRoot, "features/settings/NativeSettingsWindow.tsx"),
        "utf8",
      );
      const chatgptSource = readFileSync(
        join(nshRoot, "features/settings/pages/ChatGPTSubscriptionSection.tsx"),
        "utf8",
      );
      const iconsSource = readFileSync(
        join(nshRoot, "features/settings/pages/providerIcons.ts"),
        "utf8",
      );
      return checkProvidersChromeBudget({
        copySource,
        workbenchSource,
        settingsWindowSource,
        chatgptSource,
        iconsSource,
      });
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

function parseCliRoot(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root" && argv[i + 1]) {
      return resolve(argv[i + 1]);
    }
    if (argv[i].startsWith("--root=")) {
      return resolve(argv[i].slice("--root=".length));
    }
  }
  return defaultNshRoot;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targetRoot = parseCliRoot(process.argv.slice(2));
  const result = checkChromeBudgetTree(targetRoot);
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
