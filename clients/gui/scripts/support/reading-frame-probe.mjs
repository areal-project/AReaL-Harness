import { evaluateFrames } from "./frame-wait.mjs";
import assert from "node:assert/strict";

/**
 * 在新页面导航前安装。逐帧保留首屏三秒和目录回包后至少五个稳定帧。
 * 以字体、阅读位置和焦点就绪后的帧为比较起点，启动过程仍保存在 frames 中。
 */
export async function captureReadingCapability(page, url, { mode, split, turnId = "old-base" }) {
  const target = new URL(url);
  target.searchParams.set("catalog", mode);
  if (split) target.searchParams.set("split", "1");
  await page.addInitScript((id) => {
    const frames = [];
    const start = performance.now();
    const selector = `[data-turn-id="${CSS.escape(id)}"]`;
    let stable = 0;
    let previous;
    const probe = { frames, baseline: null, done: false };
    window.capabilityProbe = probe;
    function sample() {
      const reader = document.querySelector(".messages");
      const turn = reader?.querySelector(selector);
      const time = turn?.querySelector(".message-branch-meta time");
      const row = time?.closest(".message-actions");
      const paragraphs = turn?.querySelectorAll(".conversation-markdown p");
      const anchor = paragraphs?.[paragraphs.length - 1];
      const at = performance.now() - start;
      const capability = document.querySelector("main")?.dataset.forkPreview;
      let geometry = null;
      if (time && row && anchor) {
        const { x, y } = time.getBoundingClientRect();
        const { width, height } = row.getBoundingClientRect();
        const anchorTop = anchor.getBoundingClientRect().top - reader.getBoundingClientRect().top;
        geometry = {
          x,
          y,
          width,
          readerClientWidth: reader.clientWidth,
          height,
          anchor: anchorTop,
          anchorVisible: anchorTop >= 0 && anchorTop < reader.clientHeight,
          overflow: Math.max(
            row.scrollWidth - row.clientWidth,
            reader.scrollWidth - reader.clientWidth,
          ),
          focused: time.closest("button") === document.activeElement,
          fork: !!row.querySelector("[data-fork-trigger]"),
        };
      }
      frames.push({ at, capability, geometry });
      if (probe.baseline !== null && capability !== undefined && geometry) {
        const key = JSON.stringify([capability, geometry]);
        stable = key === previous ? stable + 1 : 1;
        previous = key;
        if (at >= 3000 && stable >= 5) {
          probe.done = true;
          return;
        }
      }
      requestAnimationFrame(sample);
    }
    sample();
  }, turnId);
  await page.goto(target.href);
  const time = page.locator(`[data-turn-id="${turnId}"] .message-branch-meta time`);
  await time.waitFor();
  if (mode !== "no-fault") {
    await page.waitForFunction(() => !!window.readingFixture.releaseCatalog, undefined, {
      timeout: 8000,
    });
  }
  await evaluateFrames(time, async (node) => {
    await document.fonts.ready;
    node.closest("button").focus({ preventScroll: true });
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    const probe = window.capabilityProbe;
    probe.baseline = probe.frames.length - 1;
    window.readingFixture.releaseCatalog?.();
  });
  await page.waitForFunction(() => window.capabilityProbe.done, undefined, { timeout: 8000 });
  const { frames, baseline, calls, container } = await page.evaluate(() => ({
    ...window.capabilityProbe,
    calls: window.readingFixture.catalogCalls,
    container: document.querySelector("main").getBoundingClientRect().width,
  }));
  const measured = frames.slice(baseline);
  const first = measured[0];
  const last = measured.at(-1);
  assert.equal(calls.length, mode === "no-fault" ? 1 : 2, "project.models attempts");
  assert.equal(first.capability, mode === "no-fault" ? "true" : undefined);
  assert.equal(last.capability, String(mode !== "always-false"), "forkPreview projection");
  assert.equal(first.geometry?.fork, mode === "no-fault", "initial fork control");
  assert.equal(last.geometry?.fork, mode !== "always-false", "settled fork control");
  assert.ok(
    measured.every((frame) => frame.geometry),
    `lost timestamp or anchor for ${turnId}`,
  );
  assert.ok(first.geometry.anchorVisible, `reading anchor outside viewport for ${turnId}`);
  const peak = (key) =>
    Math.max(...measured.map(({ geometry }) => Math.abs(geometry[key] - first.geometry[key])));
  return {
    frames,
    baseline,
    summary: {
      mode,
      turnId,
      container,
      calls,
      samples: frames.length,
      settledAt: last.at,
      before: first.geometry,
      after: last.geometry,
      dx: peak("x"),
      dy: peak("y"),
      rowHeightChange: peak("height"),
      anchorDrift: peak("anchor"),
      overflow: Math.max(...measured.map(({ geometry }) => geometry.overflow)),
      focusHeld: measured.every(({ geometry }) => geometry.focused),
    },
  };
}

/**
 * 共享阅读视口逐帧探针：
 * 1. 拦截 scrollTop setter、scrollTo、scrollBy 与 Element.prototype.scrollIntoView；
 * 2. 单独统计 DOM 节点断连（不静默跳过），并在每帧按逻辑锚点（turn/item/block 或声明的 fallbackTarget）重新解析；
 * 3. 区分统计 selectorMisses、wrongParagraphMatches、正/反向峰值偏移（含 reverse excursions）、
 *    equivalentDomReplacements 以及 promisedControls 的丢失/失焦事件。
 */
export async function startReadingFrameProbe(page, options = {}) {
  const config = {
    readerSelector: options.readerSelector ?? ".messages",
    anchor: options.anchor ?? null,
    archiveSelector: options.archiveSelector ?? null,
    olderItemId: options.olderItemId ?? "answer-0",
    liveItemId: options.liveItemId ?? "live-answer",
    captureBaselineText: options.captureBaselineText !== false,
    promisedControls: options.promisedControls ?? [],
  };

  return page.evaluate((cfg) => {
    const reader = document.querySelector(cfg.readerSelector);
    if (!reader) throw new Error(`Reading frame probe could not find ${cfg.readerSelector}`);

    const desc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    const origScrollTo = reader.scrollTo.bind(reader);
    const origScrollBy = reader.scrollBy.bind(reader);
    const origScrollIntoView = Element.prototype.scrollIntoView;

    const escapeAttr = (value) =>
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(String(value))
        : String(value).replace(/["\\]/g, "\\$&");

    const resolveTargetNode = (spec) => {
      if (!spec) return null;
      if (spec.selector) return reader.querySelector(spec.selector);
      const scope = spec.turnId
        ? (reader.querySelector(`[data-turn-id="${escapeAttr(spec.turnId)}"]`) ?? reader)
        : reader;
      if (spec.itemId) {
        const item = scope.querySelector(`[data-side-item-id="${escapeAttr(spec.itemId)}"]`);
        if (!item) return null;
        if (spec.blockIndex == null) return item;
        const root = item.querySelector(".conversation-markdown");
        if (!root) return null;
        const children = [...root.children].filter((el) => el instanceof HTMLElement);
        const container =
          children.length === 1 && children[0].tagName === "DIV" && children[0].children.length > 0
            ? children[0]
            : root;
        return container.children[spec.blockIndex] ?? null;
      }
      if (spec.turnId) return reader.querySelector(`[data-turn-id="${escapeAttr(spec.turnId)}"]`);
      return null;
    };

    const measureTop = (node) => {
      if (!node || !node.isConnected) return null;
      return node.getBoundingClientRect().top - reader.getBoundingClientRect().top;
    };

    const initialNode = resolveTargetNode(cfg.anchor);
    const baselineTop = measureTop(initialNode);
    const baselineText =
      cfg.anchor?.expectedText !== undefined
        ? cfg.anchor.expectedText
        : cfg.captureBaselineText && initialNode
          ? (initialNode.textContent ?? "")
          : null;
    const fallbackInitialNode = cfg.anchor?.fallbackTarget
      ? resolveTargetNode(cfg.anchor.fallbackTarget)
      : null;
    const fallbackBaselineTop =
      cfg.anchor?.fallbackTarget?.expectedOffset ?? measureTop(fallbackInitialNode) ?? baselineTop;
    const baselineScrollHeight = reader.scrollHeight;
    const baselineLiveText =
      reader.querySelector(`[data-side-item-id="${escapeAttr(cfg.liveItemId)}"]`)?.textContent ??
      "";

    const probe = {
      baselineTop,
      fallbackBaselineTop,
      baselineText,
      baselineScrollHeight,
      writes: [],
      frames: [],
      disconnections: [],
      selectorMisses: [],
      paragraphMismatches: [],
      controlViolations: [],
      counts: {
        nodeDisconnections: 0,
        equivalentDomReplacements: 0,
        fallbackResolutions: 0,
        selectorMisses: 0,
        wrongParagraphMatches: 0,
        lostControls: 0,
        lostFocus: 0,
      },
      excursions: {
        maxPositiveDrift: 0,
        maxNegativeDrift: 0,
        peakAbsDrift: 0,
      },
      frame: 0,
      active: true,
    };

    // 归档前插和补偿可能在同一布局效果中完成，不能等 MutationObserver 或下一帧。
    const measureArchive = () => {
      const archive = reader.querySelector(cfg.archiveSelector);
      const anchor = resolveTargetNode(cfg.anchor);
      if (
        !archive ||
        !anchor ||
        !(archive.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_FOLLOWING)
      ) {
        throw new Error("Missing archive or stable anchor after archive");
      }
      // 折叠过程组的内部状态也会变化。只计入回读条目及其后续挂载的子节点。
      const older = archive.querySelector(`[data-side-item-id="${escapeAttr(cfg.olderItemId)}"]`);
      const top = measureTop(anchor);
      const scrollTop = desc.get.call(reader);
      return {
        frame: probe.frame,
        top,
        scrollTop,
        docTop: top + scrollTop,
        nodes: older ? 1 + older.getElementsByTagName("*").length : 0,
      };
    };
    const onWheel = () => {
      probe.firstWheelFrame = probe.frame;
      probe.firstWheelTimestamp = performance.now();
      probe.wheelTrace = [measureArchive()];
    };
    if (cfg.archiveSelector)
      reader.addEventListener("wheel", onWheel, { capture: true, once: true, passive: true });

    const recordWrite = (kind, apply, extra = {}) => {
      const pre = probe.wheelTrace && measureArchive();
      const before = desc.get.call(reader);
      const result = apply();
      const after = desc.get.call(reader);
      const write = {
        kind,
        frame: probe.frame,
        before,
        after,
        delta: after - before,
        equalWrite: after === before,
        ...extra,
      };
      probe.writes.push(write);
      if (pre) probe.wheelTrace.push({ pre, write, ...measureArchive() });
      return result;
    };

    Object.defineProperty(reader, "scrollTop", {
      configurable: true,
      get: () => desc.get.call(reader),
      set: (value) => {
        recordWrite("scrollTop", () => desc.set.call(reader, value), { requested: value });
      },
    });

    reader.scrollTo = (...args) => recordWrite("scrollTo", () => origScrollTo(...args));
    reader.scrollBy = (...args) => recordWrite("scrollBy", () => origScrollBy(...args));

    Element.prototype.scrollIntoView = function (...args) {
      const inside = this === reader || reader.contains(this);
      if (!inside) return origScrollIntoView.apply(this, args);
      return recordWrite("scrollIntoView", () => origScrollIntoView.apply(this, args), {
        targetTag: this.tagName?.toLowerCase() ?? null,
        targetItemId: this.closest?.("[data-side-item-id]")?.dataset?.sideItemId ?? null,
      });
    };

    let lastNode = initialNode;
    let lastResolvedKind = initialNode ? "primary" : null;

    const recordDriftExcursion = (drift) => {
      if (drift == null || !Number.isFinite(drift)) return;
      if (drift > probe.excursions.maxPositiveDrift) probe.excursions.maxPositiveDrift = drift;
      if (drift < probe.excursions.maxNegativeDrift) probe.excursions.maxNegativeDrift = drift;
      const abs = Math.abs(drift);
      if (abs > probe.excursions.peakAbsDrift) probe.excursions.peakAbsDrift = abs;
    };

    const sample = () => {
      if (!probe.active) return;
      probe.frame += 1;

      let disconnectedThisFrame = false;
      if (lastNode && !lastNode.isConnected) {
        disconnectedThisFrame = true;
        probe.counts.nodeDisconnections += 1;
        probe.disconnections.push({
          frame: probe.frame,
          lastResolvedKind,
          lastTag: lastNode.tagName?.toLowerCase() ?? null,
        });
      }

      let anchorTop = null;
      let drift = null;
      let resolvedVia = cfg.anchor ? "missing" : "none";
      let domReplaced = false;

      if (cfg.anchor) {
        const currentNode = resolveTargetNode(cfg.anchor);
        if (currentNode && currentNode.isConnected) {
          resolvedVia = "primary";
          domReplaced = Boolean(lastNode && currentNode !== lastNode);
          const actualText = currentNode.textContent ?? "";
          const textMatches = baselineText === null || actualText === baselineText;
          if (!textMatches) {
            probe.counts.wrongParagraphMatches += 1;
            probe.paragraphMismatches.push({
              frame: probe.frame,
              expectedLength: baselineText.length,
              actualLength: actualText.length,
            });
          } else if (disconnectedThisFrame || domReplaced) {
            probe.counts.equivalentDomReplacements += 1;
          }
          anchorTop = measureTop(currentNode);
          drift = anchorTop != null && baselineTop != null ? anchorTop - baselineTop : null;
          recordDriftExcursion(drift);
          lastNode = currentNode;
          lastResolvedKind = "primary";
        } else if (cfg.anchor.fallbackTarget) {
          const fallbackNode = resolveTargetNode(cfg.anchor.fallbackTarget);
          if (fallbackNode && fallbackNode.isConnected) {
            resolvedVia = "fallbackTarget";
            domReplaced = Boolean(lastNode && fallbackNode !== lastNode);
            probe.counts.fallbackResolutions += 1;
            anchorTop = measureTop(fallbackNode);
            drift =
              anchorTop != null && fallbackBaselineTop != null
                ? anchorTop - fallbackBaselineTop
                : null;
            recordDriftExcursion(drift);
            lastNode = fallbackNode;
            lastResolvedKind = "fallbackTarget";
          } else {
            probe.counts.selectorMisses += 1;
            probe.selectorMisses.push({ frame: probe.frame, kind: "primary+fallback" });
            lastNode = null;
            lastResolvedKind = null;
          }
        } else {
          probe.counts.selectorMisses += 1;
          probe.selectorMisses.push({ frame: probe.frame, kind: "primary" });
          lastNode = null;
          lastResolvedKind = null;
        }
      }

      for (const control of cfg.promisedControls) {
        const el = document.querySelector(control.selector);
        if (!el || !el.isConnected) {
          probe.counts.lostControls += 1;
          probe.controlViolations.push({
            frame: probe.frame,
            name: control.name,
            reason: "missing",
          });
          continue;
        }
        if (control.expectFocused && document.activeElement !== el) {
          probe.counts.lostFocus += 1;
          probe.controlViolations.push({
            frame: probe.frame,
            name: control.name,
            reason: "focus-lost",
            activeTag: document.activeElement?.tagName?.toLowerCase() ?? null,
          });
        }
        if (
          control.expectExpanded !== undefined &&
          el.getAttribute("aria-expanded") !== control.expectExpanded
        ) {
          probe.counts.lostControls += 1;
          probe.controlViolations.push({
            frame: probe.frame,
            name: control.name,
            reason: "expanded-mismatch",
            actual: el.getAttribute("aria-expanded"),
            expected: control.expectExpanded,
          });
        }
        if (
          control.expectScrollLeft !== undefined &&
          Math.abs(el.scrollLeft - control.expectScrollLeft) > (control.scrollLeftTolerance ?? 1)
        ) {
          probe.counts.lostControls += 1;
          probe.controlViolations.push({
            frame: probe.frame,
            name: control.name,
            reason: "scrollLeft-mismatch",
            actual: el.scrollLeft,
            expected: control.expectScrollLeft,
          });
        }
      }

      const scrollTop = desc.get.call(reader);
      const scrollHeight = reader.scrollHeight;
      const clientHeight = reader.clientHeight;
      const remaining = scrollHeight - clientHeight - scrollTop;
      const olderLanded = Boolean(
        reader.querySelector(`[data-side-item-id="${escapeAttr(cfg.olderItemId)}"]`),
      );
      const liveNode = reader.querySelector(`[data-side-item-id="${escapeAttr(cfg.liveItemId)}"]`);
      const liveText = liveNode?.textContent ?? "";
      const deltaLanded = liveText !== baselineLiveText;
      const readerRect = reader.getBoundingClientRect();
      const liveRect = liveNode?.getBoundingClientRect();
      const liveBottomVisible =
        Boolean(liveRect) &&
        liveRect.bottom > readerRect.top &&
        liveRect.bottom <= readerRect.bottom + 2;
      const savedKind =
        JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1") ?? "null")?.views?.[0]
          ?.position?.kind ?? null;

      if (probe.wheelTrace) probe.wheelTrace.push(measureArchive());
      probe.frames.push({
        frame: probe.frame,
        phase: reader.querySelector("section[data-latest-turn=true]")?.dataset.turnStatus,
        reserve: reader.querySelector(".message-response-space")?.offsetHeight,
        anchorTop,
        outerScrollTop: Math.max(
          Math.abs(window.scrollY),
          Math.abs(reader.closest(".conversation-pane")?.scrollTop ?? 0),
        ),
        drift,
        resolvedVia,
        disconnectedThisFrame,
        domReplaced,
        scrollTop,
        scrollHeight,
        clientHeight,
        remaining,
        olderLanded,
        deltaLanded,
        liveLen: liveText.length,
        liveBottomVisible,
        savedKind,
      });
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);

    window.__stopArealReadingFrameProbe = () => {
      reader.removeEventListener("wheel", onWheel, true);
      if (probe.wheelTrace) probe.wheelTrace.push(measureArchive());
      probe.active = false;
      delete reader.scrollTop;
      reader.scrollTo = origScrollTo;
      reader.scrollBy = origScrollBy;
      Element.prototype.scrollIntoView = origScrollIntoView;
      return probe;
    };
  }, config);
}

export async function stopReadingFrameProbe(page) {
  return page.evaluate(() => window.__stopArealReadingFrameProbe());
}

// 只累计两次程序写入之间实际发生的向上滚动，滚到顶时 wheel.deltaY 可能未完全生效。
export function assertUpwardWheelContract(probe) {
  assert.ok(probe.wheelTrace?.length, "missing wheel onset");
  const [start, ...samples] = probe.wheelTrace;
  let last = start;
  let upward = 0;
  let commits = 0;
  for (const sample of samples) {
    const { pre = sample, write } = sample;
    upward += Math.max(0, last.scrollTop - pre.scrollTop);
    // 同一提交的位移只能用于紧随其后的一次补偿，尾部增高不会移动锚点。
    const displacement = pre.docTop - last.docTop;
    const prepended = pre.nodes > last.nodes && displacement > 0;
    if (write?.delta > 2) {
      assert.ok(
        prepended && write.delta <= displacement + 2,
        `reverse pull-back: ${JSON.stringify({ last, sample, displacement })}`,
      );
      commits += 1;
    }
    const residual = sample.top - start.top - upward;
    assert.ok(
      Math.abs(residual) <= 2,
      `anchor drift: ${JSON.stringify({ residual, upward, last, sample })}`,
    );
    last = sample;
  }
  assert.ok(upward > 0, "expected actual upward wheel movement");
  return commits;
}

/**
 * 统计稳定重渲染期间发生的程序化滚动写入（覆盖 scrollTop、scrollTo、scrollBy、scrollIntoView）。
 */
export async function countStableScrollWriteDetails(
  page,
  commits = 10,
  { readerSelector = ".messages" } = {},
) {
  return page.evaluate(
    ({ count, selector }) => {
      const reader = document.querySelector(selector);
      if (!reader) throw new Error(`Could not find ${selector}`);
      const desc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
      const origScrollTo = reader.scrollTo.bind(reader);
      const origScrollBy = reader.scrollBy.bind(reader);
      const origScrollIntoView = Element.prototype.scrollIntoView;
      const writes = [];
      const record = (kind, before, after) =>
        writes.push({ kind, before, after, delta: after - before, equalWrite: after === before });

      Object.defineProperty(reader, "scrollTop", {
        configurable: true,
        get: () => desc.get.call(reader),
        set: (value) => {
          const before = desc.get.call(reader);
          desc.set.call(reader, value);
          record("scrollTop", before, desc.get.call(reader));
        },
      });
      reader.scrollTo = (...args) => {
        const before = desc.get.call(reader);
        const result = origScrollTo(...args);
        record("scrollTo", before, desc.get.call(reader));
        return result;
      };
      reader.scrollBy = (...args) => {
        const before = desc.get.call(reader);
        const result = origScrollBy(...args);
        record("scrollBy", before, desc.get.call(reader));
        return result;
      };
      Element.prototype.scrollIntoView = function (...args) {
        if (this !== reader && !reader.contains(this)) return origScrollIntoView.apply(this, args);
        const before = desc.get.call(reader);
        const result = origScrollIntoView.apply(this, args);
        record("scrollIntoView", before, desc.get.call(reader));
        return result;
      };

      try {
        for (let i = 0; i < count; i += 1) window.rerenderReadingFixture();
        return { total: writes.length, writes };
      } finally {
        delete reader.scrollTop;
        reader.scrollTo = origScrollTo;
        reader.scrollBy = origScrollBy;
        Element.prototype.scrollIntoView = origScrollIntoView;
      }
    },
    { count: commits, selector: readerSelector },
  );
}

export async function countStableScrollWrites(page, commits = 10, options = {}) {
  const { total } = await countStableScrollWriteDetails(page, commits, options);
  return total;
}

/**
 * 连续滚动连续性审计探针（用于分页/驱逐连续上下滚动）：
 * 拦截全部四种滚动 API，并按逻辑 data-side-item-id 重新解析上一帧中心条目，单独统计节点断连与解析缺失。
 */
export async function startContinuousScrollAudit(page, { readerSelector = ".messages" } = {}) {
  return page.evaluate((selector) => {
    const el = document.querySelector(selector);
    if (!el) throw new Error(`Could not find ${selector}`);
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    const origScrollTo = el.scrollTo.bind(el);
    const origScrollBy = el.scrollBy.bind(el);
    const origScrollIntoView = Element.prototype.scrollIntoView;

    const escapeAttr = (value) =>
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(String(value))
        : String(value).replace(/["\\]/g, "\\$&");

    const audit = {
      jumps: [],
      collapses: [],
      disconnections: [],
      selectorMisses: [],
      writes: [],
      progDelta: 0,
      counts: {
        nodeDisconnections: 0,
        equivalentDomReplacements: 0,
        selectorMisses: 0,
      },
      frame: 0,
    };

    const recordProgWrite = (kind, before, after) => {
      const delta = after - before;
      audit.progDelta += delta;
      audit.writes.push({ kind, frame: audit.frame, before, after, delta });
    };

    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => desc.get.call(el),
      set: (value) => {
        const before = desc.get.call(el);
        desc.set.call(el, value);
        recordProgWrite("scrollTop", before, desc.get.call(el));
      },
    });
    el.scrollTo = (...args) => {
      const before = desc.get.call(el);
      const result = origScrollTo(...args);
      recordProgWrite("scrollTo", before, desc.get.call(el));
      return result;
    };
    el.scrollBy = (...args) => {
      const before = desc.get.call(el);
      const result = origScrollBy(...args);
      recordProgWrite("scrollBy", before, desc.get.call(el));
      return result;
    };
    Element.prototype.scrollIntoView = function (...args) {
      if (this !== el && !el.contains(this)) return origScrollIntoView.apply(this, args);
      const before = desc.get.call(el);
      const result = origScrollIntoView.apply(this, args);
      recordProgWrite("scrollIntoView", before, desc.get.call(el));
      return result;
    };

    const pickCenter = () => {
      const box = el.getBoundingClientRect();
      const mid = box.top + box.height * 0.5;
      let best = null;
      let bestDist = Infinity;
      for (const node of el.querySelectorAll("[data-side-item-id]")) {
        const r = node.getBoundingClientRect();
        if (r.height <= 0 || r.bottom <= box.top + 8 || r.top >= box.bottom - 8) continue;
        const dist = Math.abs((r.top + r.bottom) / 2 - mid);
        if (dist < bestDist) {
          bestDist = dist;
          best = node;
        }
      }
      return best;
    };

    let trackedNode = pickCenter();
    let trackedId = trackedNode?.dataset.sideItemId ?? null;
    let prevTop = trackedNode
      ? trackedNode.getBoundingClientRect().top - el.getBoundingClientRect().top
      : null;
    let prevScrollTop = desc.get.call(el);
    let prevHeights = new Map(
      [...el.querySelectorAll("section[data-turn-id]")].map((s) => [
        s.dataset.turnId,
        Math.round(s.getBoundingClientRect().height),
      ]),
    );
    let active = true;

    window.__stopContinuousScrollAudit = () => {
      active = false;
      delete el.scrollTop;
      el.scrollTo = origScrollTo;
      el.scrollBy = origScrollBy;
      Element.prototype.scrollIntoView = origScrollIntoView;
      return audit;
    };

    const tick = () => {
      if (!active) return;
      audit.frame += 1;
      const box = el.getBoundingClientRect();
      const curScrollTop = desc.get.call(el);
      const dScrollTop = curScrollTop - prevScrollTop;
      const progDelta = audit.progDelta;
      audit.progDelta = 0;

      if (trackedId) {
        const disconnected = Boolean(trackedNode && !trackedNode.isConnected);
        if (disconnected) {
          audit.counts.nodeDisconnections += 1;
          audit.disconnections.push({ frame: audit.frame, id: trackedId });
        }
        const resolved = el.querySelector(`[data-side-item-id="${escapeAttr(trackedId)}"]`);
        if (!resolved || !resolved.isConnected) {
          audit.counts.selectorMisses += 1;
          audit.selectorMisses.push({ frame: audit.frame, id: trackedId });
        } else {
          if (disconnected || (trackedNode && resolved !== trackedNode)) {
            audit.counts.equivalentDomReplacements += 1;
          }
          const r = resolved.getBoundingClientRect();
          if (r.height > 0 && prevTop !== null) {
            const actualVisDy = r.top - box.top - prevTop;
            const docShift = actualVisDy + dScrollTop;
            const netVisJump = docShift - progDelta;
            if (Math.abs(netVisJump) > 4) {
              audit.jumps.push({
                frame: audit.frame,
                id: trackedId,
                netVisJump: Math.round(netVisJump),
                docShift: Math.round(docShift),
                progDelta: Math.round(progDelta),
              });
            }
          }
        }
      }

      const nextHeights = new Map();
      for (const s of el.querySelectorAll("section[data-turn-id]")) {
        const id = s.dataset.turnId;
        const h = Math.round(s.getBoundingClientRect().height);
        nextHeights.set(id, h);
        const old = prevHeights.get(id);
        if (old !== undefined && old > 500 && h <= 260) {
          audit.collapses.push({ frame: audit.frame, id, from: old, to: h });
        }
      }
      prevHeights = nextHeights;
      trackedNode = pickCenter();
      trackedId = trackedNode?.dataset.sideItemId ?? null;
      prevTop = trackedNode ? trackedNode.getBoundingClientRect().top - box.top : null;
      prevScrollTop = curScrollTop;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, readerSelector);
}

export async function stopContinuousScrollAudit(page) {
  return page.evaluate(() => window.__stopContinuousScrollAudit());
}

/**
 * 纯函数聚合探针结论，供断言与单元测试复用。
 */
export function evaluateReadingFrameProbe(probe, options = {}) {
  const {
    maxDriftPx = 2,
    allowEquivalentDomReplacement = false,
    allowFallbackTarget = false,
    requireOlderLanded = true,
    requireDeltaLanded = true,
    requireSavedKind = "reading",
    allowEqualWrites = false,
  } = options;

  const counts = {
    nodeDisconnections: probe.counts?.nodeDisconnections ?? 0,
    equivalentDomReplacements: probe.counts?.equivalentDomReplacements ?? 0,
    fallbackResolutions: probe.counts?.fallbackResolutions ?? 0,
    selectorMisses: probe.counts?.selectorMisses ?? 0,
    wrongParagraphMatches: probe.counts?.wrongParagraphMatches ?? 0,
    lostControls: probe.counts?.lostControls ?? 0,
    lostFocus: probe.counts?.lostFocus ?? 0,
  };

  const drifts = (probe.frames ?? [])
    .map((frame) => frame.drift)
    .filter((value) => typeof value === "number" && Number.isFinite(value));
  const maxPositiveDrift =
    probe.excursions?.maxPositiveDrift ?? Math.max(0, ...drifts.filter((d) => d > 0));
  const maxNegativeDrift =
    probe.excursions?.maxNegativeDrift ?? Math.min(0, ...drifts.filter((d) => d < 0));
  const peakAbsDrift =
    probe.excursions?.peakAbsDrift ??
    Math.max(0, Math.abs(maxPositiveDrift), Math.abs(maxNegativeDrift));

  const firstUpdateFrame = (probe.frames ?? []).find(
    (frame) =>
      frame.olderLanded ||
      frame.deltaLanded ||
      Math.abs((frame.scrollHeight ?? probe.baselineScrollHeight) - probe.baselineScrollHeight) >
        0.5,
  );
  const stabilized = (probe.frames ?? []).at(-1);
  const equalWrites = (probe.writes ?? []).filter((write) => write.equalWrite);
  const savedKinds = [...new Set((probe.frames ?? []).map((frame) => frame.savedKind))];

  const failures = [];
  if (counts.selectorMisses > 0) {
    failures.push(`selector misses detected (${counts.selectorMisses})`);
  }
  if (counts.wrongParagraphMatches > 0) {
    failures.push(`wrong paragraph matches detected (${counts.wrongParagraphMatches})`);
  }
  if (counts.lostControls > 0) {
    failures.push(`lost promised controls (${counts.lostControls})`);
  }
  if (counts.lostFocus > 0) {
    failures.push(`lost promised focus (${counts.lostFocus})`);
  }
  if (counts.nodeDisconnections > 0) {
    if (!allowEquivalentDomReplacement && !allowFallbackTarget) {
      failures.push(`unexpected anchor DOM node disconnections (${counts.nodeDisconnections})`);
    } else {
      const accounted =
        (allowEquivalentDomReplacement ? counts.equivalentDomReplacements : 0) +
        (allowFallbackTarget ? counts.fallbackResolutions : 0);
      if (accounted < counts.nodeDisconnections) {
        failures.push(
          `unaccounted anchor DOM disconnections (${counts.nodeDisconnections} disconnected, ${accounted} resolved equivalently)`,
        );
      }
    }
  }
  if (!firstUpdateFrame) {
    failures.push("expected at least one update frame");
  } else if (firstUpdateFrame.drift == null || Math.abs(firstUpdateFrame.drift) > maxDriftPx) {
    failures.push(
      `first-update-frame drift exceeded ${maxDriftPx}px: ${JSON.stringify(firstUpdateFrame)}`,
    );
  }
  if (peakAbsDrift > maxDriftPx) {
    failures.push(
      `peak offset excursion exceeded ${maxDriftPx}px (peakAbs=${peakAbsDrift}px, maxPositive=${maxPositiveDrift}px, maxNegative=${maxNegativeDrift}px)`,
    );
  }
  if (requireOlderLanded && !stabilized?.olderLanded) {
    failures.push("older page prepend did not land in DOM");
  }
  if (requireDeltaLanded && !stabilized?.deltaLanded) {
    failures.push("tail streaming delta did not land in DOM");
  }
  if (stabilized?.drift == null || Math.abs(stabilized.drift) > maxDriftPx) {
    failures.push(`stabilized drift exceeded ${maxDriftPx}px: ${JSON.stringify(stabilized)}`);
  }
  if (
    requireSavedKind !== null &&
    (savedKinds.length !== 1 || savedKinds[0] !== requireSavedKind)
  ) {
    failures.push(
      `expected savedKind [${requireSavedKind}] across all frames, saw ${JSON.stringify(savedKinds)}`,
    );
  }
  if (!allowEqualWrites && equalWrites.length > 0) {
    failures.push(`unexpected equal-value scroll writes: ${JSON.stringify(equalWrites)}`);
  }

  return {
    passed: failures.length === 0,
    failures,
    counts,
    excursions: { maxPositiveDrift, maxNegativeDrift, peakAbsDrift },
    equalWritesCount: equalWrites.length,
    savedKinds,
    firstUpdateFrame,
    stabilized,
  };
}

export function assertHoldingDriftContract(probe, label, options = {}) {
  const summary = evaluateReadingFrameProbe(probe, options);
  assert.equal(
    summary.failures.length,
    0,
    `${label}: reading probe contract failed:\n- ${summary.failures.join("\n- ")}`,
  );
  return summary;
}

export async function checkPauseFrames(page, name) {
  await evaluateFrames(page, async () => {
    for (let n = 0; n < 6; n++) await new Promise(requestAnimationFrame);
  });
  const probe = await stopReadingFrameProbe(page);
  assert.ok(probe.frames.length >= 6 && probe.baselineTop !== null, name);
  assert.equal(probe.counts.selectorMisses, 0, name);
  assert.equal(probe.counts.wrongParagraphMatches, 0, name);
  for (const frame of probe.frames) {
    assert.equal(frame.outerScrollTop, 0, name);
    assert.ok(
      frame.anchorTop !== null && Math.abs(frame.drift) <= 2,
      name + " " + JSON.stringify({ baseline: probe.baselineTop, before: probe.frames[0], frame }),
    );
  }
  console.log(
    "PASS pause frames",
    name,
    probe.frames.length,
    "peak drift",
    probe.excursions.peakAbsDrift,
  );
}

export async function checkColdSwitch(browser, url, evidence) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const reports = [];
  page.on("console", (message) => {
    if (message.type() === "error" && message.text().includes("same key"))
      errors.push(message.text());
  });
  try {
    await page.goto(url + "?cold#hold-history");
    const history = (id) =>
      page
        .getByTestId("chat-view")
        .getByText("History " + id, { exact: true })
        .first();
    const input = page.getByTestId("chat-input");
    await history("home").waitFor();
    const select = async (id) => {
      await page
        .getByTestId("task-item-" + id)
        .first()
        .evaluate((row, id) => {
          const probe = (window.coldProbe = { frames: [], running: true });
          const sample = (ms) => {
            const pane = document.querySelector('[data-testid="chat-view"]');
            const editor = pane?.querySelector('[data-testid="chat-input"]');
            if (!probe.frames.length) {
              probe.editor = editor;
              editor?.focus();
            }
            probe.frames.push({
              ms,
              thread: document.querySelector("[data-thread-id][data-view]")?.dataset.threadId,
              titled: document
                .querySelector(".workspace-header")
                ?.textContent.includes("Session " + id),
              editor:
                editor === probe.editor &&
                (editor?.isContentEditable ||
                  !!pane?.querySelector('[data-testid="pending-message"]')),
              noise:
                /正在启动|正在加载对话|Starting…|Loading conversation/.test(pane?.innerText) ||
                !!pane?.querySelector(
                  '.conversation-loading-editor,[data-slot="skeleton"],.animate-spin',
                ),
              leak: [
                ...(pane?.innerText ?? "").matchAll(/(?:History|Previous request) (\w+)/g),
              ].some((match) => match[1] !== id),
            });
            if (probe.running) requestAnimationFrame(sample);
          };
          row.click();
          requestAnimationFrame(sample);
        }, id);
      await page.waitForFunction(() => window.coldProbe.frames.length > 0);
      const first = await page.evaluate(() => window.coldProbe.frames[0]);
      assert.ok(
        first.editor && first.thread === id && first.titled && !first.leak && !first.noise,
        JSON.stringify(first),
      );
    };
    const finish = async (id) => {
      const frames = await page.evaluate(() => {
        window.coldProbe.running = false;
        return window.coldProbe.frames;
      });
      const bad = frames.filter(
        (f) => f.noise || f.leak || !f.editor || !f.titled || f.thread !== id,
      );
      reports.push({
        id,
        frames: frames.length,
        ms: frames.at(-1).ms - frames[0].ms,
        bad: bad.length,
      });
      assert.deepEqual(bad.slice(0, 2), []);
    };
    const event = (name) => page.waitForFunction((name) => window.coldEvents.includes(name), name);
    // 以实际读请求为屏障，避免截图或输入较慢时错过取消后的慢读提示。
    const releaseHistory = async (id) => {
      await event("session.openPersisted:" + id);
      await page.evaluate((id) => window.dispatchEvent(new Event("release-history:" + id)), id);
      await history(id).waitFor();
    };
    // 读到 B 后立刻回 A。B 的迟到唤醒贯穿下一次冷切，不能接管前台。
    await select("rapid");
    await event("project.activate:rapid");
    await finish("rapid");
    await select("home");
    await history("home").waitFor();
    await finish("home");
    const client = await page.context().newCDPSession(page);
    for (const id of ["cold", "tree", "early", "fail"]) {
      await select(id);
      await client.send("Input.imeSetComposition", {
        text: "中文",
        selectionStart: 2,
        selectionEnd: 2,
      });
      await input.evaluate((el) =>
        el.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            code: "Enter",
            isComposing: true,
            bubbles: true,
          }),
        ),
      );
      if (id !== "tree" && id !== "early") {
        await history(id).waitFor();
        await event("project.activate:" + id);
        const permission = page.getByRole("button", { name: /请求审批/ });
        assert.equal(await permission.count(), 1, "persisted permission label");
        assert.ok(await permission.isDisabled());
        assert.match(await page.getByTestId("chat-view").innerText(), /saved-model/);
      }
      assert.ok(
        await input.evaluate(
          (el) => el === document.activeElement && el.textContent.includes("中文"),
        ),
      );
      await client.send("Input.insertText", { text: "中文" });
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="chat-send-button"]')?.disabled,
      );
      await page.screenshot({ path: evidence + "/cold-" + id + ".png" });
      if (id === "tree" || id === "early") {
        assert.equal(await history(id).count(), 0);
        await page.getByTestId("chat-send-button").click();
      } else {
        await page.keyboard.press("Enter");
        await page.keyboard.press("Enter");
      }
      await page.getByTestId("pending-message").waitFor();
      assert.equal(await page.getByTestId("pending-message").count(), 1);
      assert.match(await page.getByTestId("pending-message").innerText(), /中文/);
      if (id === "tree") {
        await page
          .getByTestId("pending-message")
          .getByRole("button", { name: "取消", exact: true })
          .click();
        await page.getByTestId("pending-message").waitFor({ state: "hidden" });
        assert.match(await input.innerText(), /中文/);
        await page.getByText("历史读取较慢，可先输入").waitFor();
        await releaseHistory(id);
      }
      if (id === "early") {
        await releaseHistory(id);
        assert.match(await page.getByTestId("pending-message").innerText(), /中文/);
        await event("session.send:early");
      }
      if (id === "fail") {
        await page
          .getByTestId("chat-view")
          .getByText(/消息尚未提交，草稿已保留/)
          .first()
          .waitFor();
        assert.match(await input.innerText(), /中文/);
        await history(id).waitFor();
      } else await event("session.open:" + id);
      if (id === "cold") {
        await event("session.send:cold");
        await event("ready:rapid");
      }
      await finish(id);
      await select("home");
      await history("home").waitFor();
      await finish("home");
    }
    const events = await page.evaluate(() => window.coldEvents);
    assert.deepEqual(
      events.filter((e) => e.startsWith("session.send:")),
      ["session.send:cold", "session.send:early"],
    );
    assert.deepEqual(
      events.filter((e) => e.startsWith("project.activate:")),
      [
        "project.activate:rapid",
        "project.activate:cold",
        "project.activate:tree",
        "project.activate:early",
        "project.activate:fail",
      ],
    );
    assert.deepEqual(errors, []);
    return { reports, events };
  } catch (error) {
    await page.screenshot({ path: evidence + "/cold-error.png" });
    console.error(
      errors,
      await page.evaluate(() => [document.body.innerText.slice(0, 480), window.coldEvents]),
    );
    throw error;
  } finally {
    await page.close();
  }
}
