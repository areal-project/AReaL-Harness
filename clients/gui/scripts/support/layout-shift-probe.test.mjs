import assert from "node:assert/strict";
import test from "node:test";
import {
  NETWORK_PRESETS,
  classifyShiftSeverity,
  computeSessionWindowCls,
  renderLayoutShiftMarkdown,
  slugifyName,
  summarizeShifts,
} from "./layout-shift-probe.mjs";

test("computeSessionWindowCls follows Chrome 1s gap and 5s window rules", () => {
  const shifts = [
    // Window 1: t=100..900 -> 0.05 + 0.04 = 0.09
    { t: 100, phase: "load", value: 0.05, afterInput: false, sources: [] },
    { t: 900, phase: "load", value: 0.04, afterInput: false, sources: [] },
    // Expected after-input shift must be excluded by default
    { t: 1200, phase: "load", value: 0.5, afterInput: true, sources: [] },
    // Window 2 (>1s gap from 900): t=2200..6500 -> 0.06 + 0.07 + 0.02 = 0.15
    { t: 2200, phase: "load", value: 0.06, afterInput: false, sources: [] },
    { t: 3100, phase: "load", value: 0.07, afterInput: false, sources: [] },
    { t: 4000, phase: "load", value: 0.02, afterInput: false, sources: [] },
    // Starts a new window (>5s from 2200): t=7300 -> 0.03
    { t: 7300, phase: "load", value: 0.03, afterInput: false, sources: [] },
  ];

  assert.equal(computeSessionWindowCls(shifts, { phase: "load" }), 0.15);
  // Including afterInput at t=1200 bridges t=900 and t=2200 into one 5s window (100..4000): 0.05+0.04+0.5+0.06+0.07+0.02 = 0.74
  assert.equal(computeSessionWindowCls(shifts, { phase: "load", includeAfterInput: true }), 0.74);
});

test("classifyShiftSeverity distinguishes mis-tap, jump, jitter, and after-input", () => {
  assert.equal(
    classifyShiftSeverity({
      value: 0.002,
      afterInput: false,
      sources: [{ node: "button", interactive: true, deltaX: 0, deltaY: 2 }],
    }),
    "mis-tap",
  );
  assert.equal(
    classifyShiftSeverity({
      value: 0.003,
      afterInput: false,
      sources: [{ node: "div.card", interactive: false, deltaX: 0, deltaY: 16 }],
    }),
    "jump",
  );
  assert.equal(
    classifyShiftSeverity({
      value: 0.001,
      afterInput: false,
      sources: [{ node: "span.count", interactive: false, deltaX: 2, deltaY: 0 }],
    }),
    "jitter",
  );
  assert.equal(
    classifyShiftSeverity({
      value: 0.12,
      afterInput: true,
      sources: [{ node: "button", interactive: true, deltaX: 0, deltaY: 40 }],
    }),
    "after-input",
  );
});

test("summarizeShifts separates loadCls, flowCls, and groups topSources", () => {
  const shifts = [
    {
      t: 400,
      phase: "load",
      value: 0.04,
      afterInput: false,
      sources: [
        {
          node: 'div[data-testid="chat-pane"] > button',
          interactive: true,
          from: { x: 10, y: 100, w: 80, h: 32 },
          to: { x: 10, y: 148, w: 80, h: 32 },
          deltaX: 0,
          deltaY: 48,
        },
      ],
    },
    {
      t: 3200,
      phase: "flow:settings",
      value: 0.015,
      afterInput: false,
      sources: [
        {
          node: "div.settings-body",
          interactive: false,
          from: { x: 0, y: 60, w: 400, h: 200 },
          to: { x: 0, y: 80, w: 400, h: 200 },
          deltaX: 0,
          deltaY: 20,
        },
      ],
    },
    {
      t: 3300,
      phase: "flow:settings",
      value: 0.08,
      afterInput: true,
      sources: [{ node: "div.accordion", interactive: false, deltaX: 0, deltaY: 100 }],
    },
  ];

  const summary = summarizeShifts(shifts);
  assert.equal(summary.loadCls, 0.04);
  assert.equal(summary.flowCls, 0.015);
  assert.equal(summary.totalCls, 0.04);
  assert.equal(summary.unexpectedShifts, 2);
  assert.equal(summary.afterInputShifts, 1);
  assert.equal(summary.interactiveShifts, 1);
  assert.equal(summary.topSources[0].node, 'div[data-testid="chat-pane"] > button');
  assert.equal(summary.topSources[0].maxMovePx, 48);
});

test("renderLayoutShiftMarkdown formats summary table and shift coordinates", () => {
  const md = renderLayoutShiftMarkdown(
    "before",
    [
      {
        name: "workbench-home",
        width: "mobile",
        video: "videos/workbench-home-mobile.webm",
        shifts: [
          {
            t: 820,
            phase: "load",
            value: 0.032,
            afterInput: false,
            sources: [
              {
                node: "main > button.send",
                interactive: true,
                from: { x: 20, y: 200, w: 60, h: 32 },
                to: { x: 20, y: 240, w: 60, h: 32 },
                deltaX: 0,
                deltaY: 40,
              },
            ],
          },
        ],
      },
    ],
    { network: "slow4g", surface: "Web Workbench" },
  );
  assert.match(md, /# Layout Shift Audit: before/);
  assert.match(md, /\| workbench-home \| mobile \| 0\.032 \| 0 \| 1 \| 1 \| 0 \|/);
  assert.match(md, /`main > button\.send`/);
  assert.match(md, /Δy=40/);
});

test("presets and slugifyName expose expected defaults", () => {
  assert.ok(NETWORK_PRESETS.slow4g.latency > 0);
  assert.ok(NETWORK_PRESETS["3g"].latency > NETWORK_PRESETS.slow4g.latency);
  assert.equal(slugifyName("Conversation / Image & Diff"), "conversation-image-diff");
});
