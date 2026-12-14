import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertHoldingDriftContract,
  assertUpwardWheelContract,
  evaluateReadingFrameProbe,
} from "./reading-frame-probe.mjs";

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

// 边界独立于探针默认值。首帧与终帧超限也会计入峰值，瞬时偏移则在终帧回落。
for (const [index, phase] of ["first update", "transient peak", "final frame"].entries()) {
  for (const drift of [-2.01, -2, 2, 2.01]) {
    test(`${phase}: enforce the 2px holding limit at ${drift}px`, () => {
      const probe = cleanProbe({ excursions: undefined });
      probe.frames = [0, 1, 2].map((i) => ({
        ...probe.frames[0],
        frame: i + 1,
        anchorTop: probe.baselineTop + (i === index ? drift : 0),
        drift: i === index ? drift : 0,
      }));
      const result = evaluateReadingFrameProbe(probe);
      const frame = JSON.stringify(probe.frames[index]);
      const expected = [];
      if (Math.abs(drift) > 2) {
        if (index === 0) expected.push(`first-update-frame drift exceeded 2px: ${frame}`);
        expected.push(
          `peak offset excursion exceeded 2px (peakAbs=2.01px, maxPositive=${Math.max(0, drift)}px, maxNegative=${Math.min(0, drift)}px)`,
        );
        if (index === 2) expected.push(`stabilized drift exceeded 2px: ${frame}`);
      }
      assert.deepEqual(result.failures, expected);
      assert.equal(result.passed, Math.abs(drift) <= 2);
    });
  }
}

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

function wheelReplay({
  prepend = 320,
  tail = 0,
  compensation = prepend,
  pullback = 0,
  adjacent = false,
} = {}) {
  const point = (scrollTop, growth, frame = 1) => ({
    frame,
    scrollTop,
    docTop: 500 + growth,
    top: 500 + growth - scrollTop,
    nodes: growth ? 12 : 10,
    scrollHeight: 1600 + growth + tail,
  });
  const wheelTrace = [{ ...point(90, 0), scrollHeight: 1600 }];
  // 原生滚动实际只移动 70px。DOM 提交与补偿之间没有 rAF 采样。
  let scrollTop = 20;
  const write = (delta, frame) => {
    const pre = point(scrollTop, prepend, frame);
    scrollTop += delta;
    wheelTrace.push({ pre, write: { delta }, ...point(scrollTop, prepend, frame) });
  };
  if (compensation) write(compensation, 1);
  if (adjacent) wheelTrace.push(point(scrollTop, prepend, 2));
  if (pullback) write(pullback, adjacent ? 2 : 1);
  wheelTrace.push(point(scrollTop, prepend, 3));
  return { wheelTrace };
}

test("tall committed prepend preserves actual wheel movement", () => {
  assert.equal(assertUpwardWheelContract(wheelReplay({ prepend: 1600 })), 1);
});

for (const [name, options] of [
  ["same-frame pullback", {}],
  ["tail growth cannot fund another write", { tail: 24 }],
  ["adjacent frame cannot reuse compensation", { adjacent: true }],
  ["streaming Turn 1 without prepend", { prepend: 0, tail: 24 }],
]) {
  test(name, () => {
    assert.throws(
      () => assertUpwardWheelContract(wheelReplay({ ...options, pullback: 20 })),
      /reverse pull-back/,
    );
  });
}

test("under-compensation leaves residual anchor drift", () => {
  assert.throws(
    () => assertUpwardWheelContract(wheelReplay({ compensation: 300 })),
    /anchor drift/,
  );
});
