import { describe, expect, it } from "vite-plus/test";
import {
  formatTraceClockParts,
  formatTraceDuration,
  formatTraceExactTime,
  formatTraceIsoTimestamp,
  isQuietTraceEntry,
  splitHighlightSegments,
  traceEntryPreview,
  traceNeedsPolling,
  traceStatusTone,
} from "./ModelTrajectoryHelpers.js";
import type { TraceNode } from "./trajectory-inspection.js";

describe("formatTraceDuration", () => {
  it("formats sub-minute durations in seconds and longer durations in minutes or hours", () => {
    expect(formatTraceDuration(undefined, "zh-CN", "未记录")).toBe("未记录");
    expect(formatTraceDuration(250, "zh-CN", "未记录")).toBe("0.3秒");
    expect(formatTraceDuration(12_200, "zh-CN", "未记录")).toBe("12秒");
    expect(formatTraceDuration(386_800, "zh-CN", "未记录")).toBe("6 分 27 秒");
    expect(formatTraceDuration(2_166_300, "zh-CN", "未记录")).toBe("36 分 6 秒");
    expect(formatTraceDuration(3_720_000, "zh-CN", "未记录")).toBe("1 小时 2 分");
    expect(formatTraceDuration(600_000, "en", "Not recorded")).toBe("10m");
    expect(formatTraceDuration(386_000, "en", "Not recorded")).toBe("6m 26s");
  });

  it("formats millisecond timestamps into RFC3339, exact local time, and clock parts without fabricating missing values", () => {
    expect(formatTraceIsoTimestamp(undefined)).toBeUndefined();
    expect(formatTraceIsoTimestamp(null)).toBeUndefined();
    expect(formatTraceIsoTimestamp(Number.NaN)).toBeUndefined();
    expect(formatTraceExactTime(undefined)).toBeUndefined();
    expect(formatTraceClockParts(undefined)).toBeUndefined();

    const sampleMs = new Date(2026, 11, 7, 16, 42, 5, 89).getTime();
    expect(formatTraceExactTime(sampleMs)).toBe("2026-12-07 16:42:05.089");
    expect(formatTraceClockParts(sampleMs)).toEqual({
      hms: "16:42:05",
      millis: ".089",
    });
    const iso = formatTraceIsoTimestamp(sampleMs);
    expect(iso).toMatch(/^2026-12-07T16:42:05\.089[+-]\d{2}:\d{2}$/);
    expect(new Date(iso!).getTime()).toBe(sampleMs);
  });
});

describe("traceEntryPreview", () => {
  const options = {
    locale: "zh-CN",
    firstContentLabel: "首次内容等待",
    noContentLabel: "未收到内容",
    unrecordedLabel: "未记录",
  };

  it("summarizes model and retryWait activities without leaking raw JSON", () => {
    expect(
      traceEntryPreview(
        {
          id: "m1",
          role: "reasoning",
          label: "qwen-test",
          text: '{"durationMs":386761,"error":"LLM_RESPONSE_FAILED"}',
          status: "failed",
          activity: { kind: "model", firstContentMs: null, error: "LLM_RESPONSE_FAILED" },
        },
        options,
      ),
    ).toBe("未收到内容");

    expect(
      traceEntryPreview(
        {
          id: "m2",
          role: "reasoning",
          label: "qwen-test",
          text: '{"firstContentMs":1500}',
          status: "completed",
          activity: { kind: "model", firstContentMs: 1500 },
        },
        options,
      ),
    ).toBe("首次内容等待 1.5秒");

    expect(
      traceEntryPreview(
        {
          id: "w1",
          role: "reasoning",
          label: "retry wait",
          text: '{"kind":"retryWait","retryDelayMs":500}',
          status: "completed",
          activity: { kind: "retryWait", retryDelayMs: 500 },
        },
        options,
      ),
    ).toBe("0.5秒");
  });

  it("summarizes tool call arguments and collapses multiline message previews", () => {
    expect(
      traceEntryPreview(
        {
          id: "t1",
          role: "tool-call",
          label: "工具调用 · run_command",
          text: JSON.stringify({ callId: "c1", arguments: { command: "pnpm test\n--watch" } }),
        },
        options,
      ),
    ).toBe("pnpm test --watch");

    expect(
      traceEntryPreview(
        {
          id: "u1",
          role: "user",
          label: "用户消息",
          text: "第一行\n\n  第二行  ",
        },
        options,
      ),
    ).toBe("第一行 第二行");
  });
});

describe("traceNeedsPolling and visual helpers", () => {
  const baseNode: TraceNode = {
    threadId: "t1",
    title: "Test",
    turns: [{ id: "turn-1", status: "completed", items: [] }],
    children: [],
    errors: [],
    readAtMs: 1000,
    stateConfirmed: true,
  };

  it("stops polling when all turns, queue items, and subagents are settled", () => {
    expect(traceNeedsPolling(undefined)).toBe(true);
    expect(traceNeedsPolling(baseNode)).toBe(false);
    expect(
      traceNeedsPolling({
        ...baseNode,
        turns: [{ id: "turn-1", status: "inProgress", items: [] }],
      }),
    ).toBe(true);
    expect(
      traceNeedsPolling({
        ...baseNode,
        children: [{ execution: { executionId: "c1", settled: false }, nodes: [] }],
      }),
    ).toBe(true);
  });

  it("maps statuses to tones, detects quiet retryWait rows, and highlights matches", () => {
    expect(traceStatusTone("inProgress")).toBe("info");
    expect(traceStatusTone("completed")).toBe("success");
    expect(traceStatusTone("failed")).toBe("danger");
    expect(traceStatusTone("interrupted")).toBe("warning");
    expect(
      isQuietTraceEntry({
        id: "w",
        role: "reasoning",
        label: "wait",
        text: "",
        activity: { kind: "retryWait" },
      }),
    ).toBe(true);
    expect(splitHighlightSegments("Alpha beta ALPHA", "alpha")).toEqual([
      { text: "Alpha", match: true },
      { text: " beta ", match: false },
      { text: "ALPHA", match: true },
    ]);
  });
});
