// 高频操作体检的确定性探针。纯函数供单测，页面函数供 Web/Desktop 旅程在各里程碑调用。

const PROTOCOL_ERROR_PATTERNS = [
  /Host command failed/i,
  /requires the desktop/i,
  // 协议错误码只该出现在日志里，界面要说人话。
  /\b[A-Z]{3,}(?:_[A-Z]+)+\b/,
  /\bFORBIDDEN\b/,
];

// 内部版本号、标识符和英文日期：诊断/配对区域可合法展示，普通应用区不得泄露。
const INTERNAL_TOKEN_PATTERNS = [
  /\brevision \d+/i,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
];
const ENGLISH_TIMESTAMP_PATTERN = /\b\d{1,2}\/\d{1,2}\/\d{4}, \d{1,2}:\d{2}:\d{2} [AP]M\b/;

// 中文界面里不该出现的英文界面词；产品名、模型名不在此列。
const ENGLISH_CHROME = [
  "Working for",
  "Worked for",
  "Changes",
  "Subagents",
  "Sources",
  "Show more",
  "Worktrees",
  "running",
];

// 有待审批时不能出现的“在跑”说法。
const RUNNING_WORDS = ["正在运行", "执行中", "运行中"];

export const UX_RULE_IDS = {
  feedbackStalled: "ux.feedback.stalled",
  feedbackMissingTarget: "ux.feedback.missing-target",
  rawError: "ux.text.raw-error",
  mixedLanguage: "ux.text.mixed-language",
  layerOverlap: "ux.layout.layer-overlap",
  untruthfulRunning: "ux.status.untruthful-running",
  unsolicitedToast: "ux.toast.unsolicited",
};

/** 2. 没有原始错误：按 locale 与 region 返回命中的原文片段。 */
export function rawErrors(text, { locale = "zh-CN", region = "app" } = {}) {
  const isZh = String(locale).toLowerCase().startsWith("zh");
  const allowInternalTokens = region === "diagnostics" || region === "pairing";
  const patterns = [
    ...PROTOCOL_ERROR_PATTERNS,
    ...(allowInternalTokens ? [] : INTERNAL_TOKEN_PATTERNS),
    ...(isZh && !allowInternalTokens ? [ENGLISH_TIMESTAMP_PATTERN] : []),
  ];
  return patterns.flatMap((pattern) => text.match(pattern)?.[0] ?? []);
}

/** 3. 不混语言：中文界面返回出现的英文界面词。 */
export function mixedLanguage(text) {
  return ENGLISH_CHROME.filter((word) => new RegExp(`\\b${word}\\b`).test(text));
}

/** 4. 不遮挡：返回互相重叠的浮层对（容差 1px，按实例归属排除真实父子嵌套）。 */
export function overlaps(boxes) {
  const found = [];
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i],
        b = boxes[j];
      if (a.contains?.includes(b.name) || b.contains?.includes(a.name)) continue;
      const x = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const y = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      if (x > 1 && y > 1) found.push([a.name, b.name]);
    }
  return found;
}

/** 5. 状态说真话：等审批时在同一实体状态区出现的“在跑”说法。 */
export function untruthfulStatus(text, awaitingApproval) {
  return awaitingApproval ? RUNNING_WORDS.filter((word) => text.includes(word)) : [];
}

// 排队条按设计压在输入框上沿之下，输入框不算浮层。
const LAYERS = {
  queue: ".composer-queue",
  approval: ".decision-card",
  menu: '[role="menu"]',
  popover: ".task-resources-popup",
};

/** 用户没动手时冒出的提示：后台的事自己恢复，或等用户用到时再说，不打断。 */
export function unsolicitedToasts(toasts, quietMs = 3000) {
  return toasts
    .filter((toast) => !toast.actionBound && toast.sinceInput > quietMs)
    .map((toast) => toast.message);
}

/** 6. 记下每条提示与它之前最近一次用户输入的间隔；要在页面加载前装上，才能看到启动时的提示。 */
export function recordToasts() {
  if (window.__uxToasts) return;
  const toasts = (window.__uxToasts = []);
  let input = -Infinity;
  for (const type of ["pointerdown", "keydown"])
    document.addEventListener(type, () => (input = performance.now()), true);
  document.addEventListener("areal:toast", (event) =>
    toasts.push({
      message: event.detail.message,
      sinceInput: performance.now() - input,
      actionBound: Boolean(event.detail?.actionId || event.detail?.requestId),
    }),
  );
}

// 按内容所有者排除用户/模型正文、输入控件与模型预测占位提示，保留应用自己的告警（如 .messages / .messages-embedded-content 内的 role="alert"）。
export const CONTENT_OWNED_SELECTORS = [
  ".user-message-content",
  ".assistant-message",
  ".composer-prediction",
  "[contenteditable]",
  "textarea",
  ".sr-only",
];

// 明确标记为诊断/配对的区域，允许展示 UUID、版本号等技术标识。
export const DIAGNOSTIC_REGION_SELECTORS = [
  '[data-ux-region="diagnostics"]',
  '[data-ux-region="pairing"]',
];

/** 校验目标状态是否在动作前后发生真实变化（避免动作前已存在的队列条/节点直接蒙混通过）。 */
export function hasTargetDelta(before, after) {
  if (after.count <= 0) return false;
  if (before.count === 0) return true;
  return after.count !== before.count || after.lastText !== before.lastText;
}

function exemptionMatches(exemption, finding, step, region) {
  if (exemption.ruleId !== finding.ruleId) return false;
  if (exemption.stage && exemption.stage !== step) return false;
  if (exemption.region && exemption.region !== region) return false;
  if (exemption.match) {
    if (exemption.match instanceof RegExp) return exemption.match.test(finding.observed);
    return String(finding.observed).includes(String(exemption.match));
  }
  return true;
}

/**
 * 纯函数版检查 2–6，供单测和 inspectPage 复用。
 * 支持按 locale、region、entity、expectedState 精确判定，并支持可审计的豁免与观测模式。
 */
export function inspectState(
  state,
  step,
  {
    locale,
    region = "app",
    entity = null,
    expectedState = null,
    exemptions = [],
    mode = "blocking",
    quietMs = 3000,
  } = {},
) {
  const effectiveLocale = locale ?? state.locale ?? "zh-CN";
  const isZh = String(effectiveLocale).toLowerCase().startsWith("zh");
  const appText = state.appText ?? state.chrome ?? "";
  // 优先只在待审批会话自身的状态区内检查“运行中”，避免误伤侧栏里其他合法运行中的并行任务。
  const approvalScopeText = state.approvalText ?? appText;
  const awaitingApproval =
    expectedState?.awaitingApproval !== undefined
      ? Boolean(expectedState.awaitingApproval)
      : Boolean(state.awaiting);

  const rawFindings = [
    ...rawErrors(appText, { locale: effectiveLocale, region }).map((hit) => ({
      ruleId: UX_RULE_IDS.rawError,
      observed: hit,
      target: entity ?? region,
      message: `原始错误：${hit}`,
    })),
    ...(isZh ? mixedLanguage(appText) : []).map((hit) => ({
      ruleId: UX_RULE_IDS.mixedLanguage,
      observed: hit,
      target: entity ?? region,
      message: `混用英文：${hit}`,
    })),
    ...overlaps(state.boxes ?? []).map(([a, b]) => ({
      ruleId: UX_RULE_IDS.layerOverlap,
      observed: `${a} <-> ${b}`,
      target: `${a},${b}`,
      message: `浮层重叠：${a} 与 ${b}`,
    })),
    ...untruthfulStatus(approvalScopeText, awaitingApproval).map((hit) => ({
      ruleId: UX_RULE_IDS.untruthfulRunning,
      observed: hit,
      target: entity ?? state.approvalEntity ?? "active-approval",
      message: `等审批时显示“${hit}”`,
    })),
    ...unsolicitedToasts(state.toasts ?? [], quietMs).map((hit) => ({
      ruleId: UX_RULE_IDS.unsolicitedToast,
      observed: hit,
      target: "toast",
      message: `没操作就弹出提示：${hit}`,
    })),
  ];

  const usedExemptions = new Set();
  const findings = [];
  const exempted = [];
  for (const finding of rawFindings) {
    const idx = exemptions.findIndex((item) => exemptionMatches(item, finding, step, region));
    if (idx >= 0) {
      usedExemptions.add(idx);
      exempted.push({ ...finding, reason: exemptions[idx].reason ?? "exempted" });
    } else {
      findings.push({
        ...finding,
        severity: mode === "observe" ? "warning" : "blocking",
      });
    }
  }
  const unusedExemptions = exemptions
    .filter((_, index) => !usedExemptions.has(index))
    .map((item) => ({
      ruleId: item.ruleId,
      stage: item.stage ?? null,
      region: item.region ?? null,
      reason: item.reason ?? null,
    }));

  const problems = mode === "observe" ? [] : findings.map((item) => item.message);
  return {
    step,
    locale: effectiveLocale,
    region,
    problems,
    findings,
    exempted,
    unusedExemptions,
  };
}

/** 在当前页面跑检查 2–6，返回 { step, locale, region, problems, findings, exempted, unusedExemptions }。 */
export async function inspectPage(page, step, options = {}) {
  const { region = "app" } = options;
  const state = await page.evaluate(
    ({ layers, contentSelectors, diagnosticSelectors, requestedRegion }) => {
      const visible = (element) => {
        const box = element.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && getComputedStyle(element).visibility !== "hidden";
      };
      // 先收集全部可见浮层实例，再按真实 DOM 包含关系（而非同类选择器批量匹配）计算 contains。
      const layerItems = Object.entries(layers).flatMap(([name, selector]) =>
        [...document.querySelectorAll(selector)].filter(visible).map((element, index) => ({
          name: `${name}#${index}`,
          element,
          rect: element.getBoundingClientRect(),
        })),
      );
      const boxes = layerItems.map((item) => {
        const contains = layerItems
          .filter((other) => other !== item && item.element.contains(other.element))
          .map((other) => other.name);
        return {
          name: item.name,
          x: item.rect.x,
          y: item.rect.y,
          width: item.rect.width,
          height: item.rect.height,
          contains,
        };
      });

      const collectVisibleText = (root, extraExclude = []) => {
        if (!root) return "";
        const excluded = [
          ...contentSelectors,
          ...extraExclude,
          "script",
          "style",
          "noscript",
          "template",
        ].join(", ");
        const chunks = [];
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node.nodeValue?.trim();
          if (!text) continue;
          const parent = node.parentElement;
          if (!parent || parent.closest(excluded) || !visible(parent)) continue;
          if (parent.closest("details:not([open])") && !parent.closest("summary")) continue;
          if (
            typeof parent.checkVisibility === "function" &&
            !parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
          )
            continue;
          chunks.push(text);
        }
        return chunks.join("\n");
      };

      const appExtraExclude = requestedRegion === "app" ? diagnosticSelectors : [];
      const appText = collectVisibleText(document.body, appExtraExclude);
      const approvalCard = document.querySelector('.decision-card[data-interaction="approval"]');
      const approvalRoot = approvalCard
        ? (approvalCard.closest(
            '[data-testid="chat-view"], [data-testid="areal-workbench"], main',
          ) ?? document.body)
        : null;
      const approvalText = approvalRoot
        ? collectVisibleText(approvalRoot, ["aside", 'nav[aria-label="应用导航"]'])
        : "";
      const workbench = document.querySelector('[data-testid="areal-workbench"]');
      const approvalEntity = workbench?.getAttribute("data-thread-id") || null;

      return {
        locale: document.documentElement.lang || navigator.language || "zh-CN",
        appText,
        approvalText,
        approvalEntity,
        awaiting: Boolean(approvalCard),
        boxes,
        toasts: window.__uxToasts?.splice(0) ?? [],
      };
    },
    {
      layers: LAYERS,
      contentSelectors: CONTENT_OWNED_SELECTORS,
      diagnosticSelectors: DIAGNOSTIC_REGION_SELECTORS,
      requestedRegion: region,
    },
  );
  return inspectState(state, step, options);
}

/**
 * 1. 有反馈：从 act 开始时刻起算，timeout 内目标区域必须有可见变化，否则记为“卡住”。
 * 指定 target 时只监听目标容器（防止别处后台流式刷新掩盖目标控件无响应）；
 * 给了 until 时还要在 10 秒内出现动作前后的目标状态变化；动作前已存在的节点不算本次反馈。
 */
export async function expectFeedback(page, step, act, { timeout = 400, until, target } = {}) {
  const snapshotUntil = async () => {
    if (!until) return { count: 0, lastText: "" };
    const count = await until.count();
    const lastText =
      count > 0
        ? await until
            .last()
            .innerText()
            .catch(() => "")
        : "";
    return { count, lastText };
  };
  const before = await snapshotUntil();
  const observedTarget = await page.evaluate((selector) => {
    window.__uxChanged = false;
    window.__uxChangedAt = null;
    window.__uxObserver?.disconnect();
    const targetNode = selector ? document.querySelector(selector) : null;
    const root = targetNode || (!selector ? document.body : null);
    if (!root) return { attached: false, scoped: Boolean(selector) };
    window.__uxObserver = new MutationObserver(() => {
      window.__uxChanged = true;
      if (window.__uxChangedAt === null) window.__uxChangedAt = performance.now();
    });
    window.__uxObserver.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    return { attached: true, scoped: Boolean(selector) };
  }, target ?? null);

  const startedAt = performance.now();
  await act();
  let changed = false;
  if (observedTarget.attached) {
    // 先直接读取一次，避免 Playwright 的 act() 协议往返耗尽 remaining 后，
    // waitForFunction 因 1ms 边界超时而漏报动作期间已经发生的 DOM 反馈。
    changed = await page.evaluate(() => Boolean(window.__uxChanged));
    if (!changed) {
      const remaining = Math.round(timeout - (performance.now() - startedAt));
      if (remaining > 0) {
        changed = await page
          .waitForFunction(() => window.__uxChanged, null, { timeout: remaining })
          .then(() => true)
          .catch(() => false);
      }
      if (!changed) {
        changed = await page.evaluate(() => Boolean(window.__uxChanged));
      }
    }
  } else if (until) {
    // target 在动作前尚未挂载时，仅以目标 until 的真实出现/变化作为反馈，不退化到全页 body。
    const deadline = startedAt + timeout;
    while (performance.now() <= deadline) {
      if (hasTargetDelta(before, await snapshotUntil())) {
        changed = true;
        break;
      }
      await new Promise((done) => setTimeout(done, 25));
    }
  }
  const elapsedMs = Math.round(performance.now() - startedAt);
  await page.evaluate(() => window.__uxObserver?.disconnect());

  const findings = [];
  if (!changed) {
    findings.push({
      ruleId: UX_RULE_IDS.feedbackStalled,
      severity: "blocking",
      target: target ?? "page",
      observed: `${elapsedMs}ms`,
      message: `卡住：${timeout}ms 内界面没有变化`,
    });
  }
  if (until) {
    const deadline = Date.now() + 10_000;
    let matched = false;
    while (Date.now() < deadline) {
      const after = await snapshotUntil();
      if (hasTargetDelta(before, after)) {
        matched = true;
        break;
      }
      await new Promise((done) => setTimeout(done, 50));
    }
    if (!matched) {
      findings.push({
        ruleId: UX_RULE_IDS.feedbackMissingTarget,
        severity: "blocking",
        target: target ?? "until",
        observed: "no-target-delta",
        message: "没有出现预期结果",
      });
    }
  }
  return { step, elapsedMs, problems: findings.map((item) => item.message), findings };
}
