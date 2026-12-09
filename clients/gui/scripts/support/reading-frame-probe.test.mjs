import assert from "node:assert/strict";
import { test } from "node:test";
import { assertHoldingDriftContract, evaluateReadingFrameProbe } from "./reading-frame-probe.mjs";

function cleanProbe(overrides = {}) {
  return {
    baselineTop: 60,
    baselineScrollHeight: 2000,
    writes: [
      {
        kind: "scrollTop",
        frame: 1,
        before: 400,
        requested: 1200,
        after: 1200,
        delta: 800,
        equalWrite: false,
      },
    ],
    frames: [
      {
        frame: 1,
        anchorTop: 60.5,
        drift: 0.5,
        resolvedVia: "primary",
        disconnectedThisFrame: false,
        domReplaced: false,
        scrollTop: 1200,
        scrollHeight: 2800,
        remaining: 800,
        olderLanded: true,
        deltaLanded: true,
        savedKind: "reading",
      },
      {
        frame: 2,
        anchorTop: 59.5,
        drift: -0.5,
        resolvedVia: "primary",
        disconnectedThisFrame: false,
        domReplaced: false,
        scrollTop: 1200,
        scrollHeight: 2820,
        remaining: 820,
        olderLanded: true,
        deltaLanded: true,
        savedKind: "reading",
      },
    ],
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
      maxPositiveDrift: 0.5,
      maxNegativeDrift: -0.5,
      peakAbsDrift: 0.5,
    },
    ...overrides,
  };
}

test("clean holding probe passes contract with zero disconnections and <=2px excursion", () => {
  const summary = assertHoldingDriftContract(cleanProbe(), "clean");
  assert.equal(summary.passed, true);
  assert.equal(summary.excursions.peakAbsDrift, 0.5);
});

test("distinctly flags selector misses, wrong paragraphs, reverse excursions, and lost controls/focus", () => {
  const probe = cleanProbe({
    counts: {
      nodeDisconnections: 1,
      equivalentDomReplacements: 0,
      fallbackResolutions: 0,
      selectorMisses: 2,
      wrongParagraphMatches: 1,
      lostControls: 1,
      lostFocus: 1,
    },
    excursions: {
      maxPositiveDrift: 1,
      maxNegativeDrift: -9.5,
      peakAbsDrift: 9.5,
    },
  });
  const summary = evaluateReadingFrameProbe(probe);
  assert.equal(summary.passed, false);
  assert.ok(summary.failures.some((msg) => msg.includes("selector misses detected (2)")));
  assert.ok(summary.failures.some((msg) => msg.includes("wrong paragraph matches detected (1)")));
  assert.ok(summary.failures.some((msg) => msg.includes("lost promised controls (1)")));
  assert.ok(summary.failures.some((msg) => msg.includes("lost promised focus (1)")));
  assert.ok(summary.failures.some((msg) => msg.includes("maxNegative=-9.5px")));
  assert.ok(
    summary.failures.some((msg) => msg.includes("unexpected anchor DOM node disconnections")),
  );
});

test("distinguishes equivalent single-commit DOM replacement from true anchor loss", () => {
  const replacedProbe = cleanProbe({
    counts: {
      nodeDisconnections: 1,
      equivalentDomReplacements: 1,
      fallbackResolutions: 0,
      selectorMisses: 0,
      wrongParagraphMatches: 0,
      lostControls: 0,
      lostFocus: 0,
    },
  });

  // 默认严格模式拒绝无解释的节点断连
  assert.equal(evaluateReadingFrameProbe(replacedProbe).passed, false);
  // 允许等效 DOM 替换（如最终 Markdown 渲染）时，无 selectorMisses/wrongParagraphMatches 则通过
  assert.equal(
    evaluateReadingFrameProbe(replacedProbe, { allowEquivalentDomReplacement: true }).passed,
    true,
  );

  // 若发生断连但未解析回等效节点，即使开启 allowEquivalentDomReplacement 仍失败
  const lostProbe = cleanProbe({
    counts: {
      nodeDisconnections: 2,
      equivalentDomReplacements: 1,
      fallbackResolutions: 0,
      selectorMisses: 0,
      wrongParagraphMatches: 0,
      lostControls: 0,
      lostFocus: 0,
    },
  });
  assert.equal(
    evaluateReadingFrameProbe(lostProbe, { allowEquivalentDomReplacement: true }).passed,
    false,
  );
});

test("allows declared fallback header target resolution when progress anchor intentionally disappears", () => {
  const collapsedProgressProbe = cleanProbe({
    counts: {
      nodeDisconnections: 1,
      equivalentDomReplacements: 0,
      fallbackResolutions: 1,
      selectorMisses: 0,
      wrongParagraphMatches: 0,
      lostControls: 0,
      lostFocus: 0,
    },
  });

  assert.equal(evaluateReadingFrameProbe(collapsedProgressProbe).passed, false);
  assert.equal(
    evaluateReadingFrameProbe(collapsedProgressProbe, { allowFallbackTarget: true }).passed,
    true,
  );
});

test("flags equal-value scroll writes across scrollTop, scrollTo, scrollBy, and scrollIntoView", () => {
  for (const kind of ["scrollTop", "scrollTo", "scrollBy", "scrollIntoView"]) {
    const probe = cleanProbe({
      writes: [{ kind, frame: 1, before: 500, after: 500, delta: 0, equalWrite: true }],
    });
    const summary = evaluateReadingFrameProbe(probe);
    assert.equal(summary.passed, false, `expected ${kind} equalWrite to fail`);
    assert.ok(summary.failures.some((msg) => msg.includes(kind)));
  }
});
