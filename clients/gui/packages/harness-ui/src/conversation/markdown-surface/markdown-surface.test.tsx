import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { MarkdownBoundary, MarkdownSurface } from "./markdown-surface.js";

describe("MarkdownBoundary failure-only recovery", () => {
  it("never increments recoveryAttempt across healthy streaming to static transitions", () => {
    const initial = {
      failed: false,
      pendingFailureCapture: false,
      failedText: null,
      failedStreaming: null,
      recoveryAttempt: 0,
    };
    const afterStream = MarkdownBoundary.getDerivedStateFromProps(
      { children: null, text: "hello world", streaming: true },
      initial,
    );
    expect(afterStream).toBeNull();
    const afterStatic = MarkdownBoundary.getDerivedStateFromProps(
      { children: null, text: "hello world", streaming: false },
      initial,
    );
    expect(afterStatic).toBeNull();
  });

  it("recovers on same-length corrected static text and bounds retries on identical failing input", () => {
    let state = {
      failed: false,
      pendingFailureCapture: false,
      failedText: null as string | null,
      failedStreaming: null as boolean | null,
      recoveryAttempt: 0,
    };

    // 1. 捕获渲染错误并锁定失败时的文本与流式态
    state = { ...state, ...MarkdownBoundary.getDerivedStateFromError() };
    const captured = MarkdownBoundary.getDerivedStateFromProps(
      { children: null, text: "abcd", streaming: false },
      state,
    );
    expect(captured).toEqual({
      pendingFailureCapture: false,
      failedText: "abcd",
      failedStreaming: false,
    });
    state = { ...state, ...captured };
    expect(state.failed).toBe(true);

    // 2. 相同失败输入再次渲染时保持回退态，不重试
    const sameInput = MarkdownBoundary.getDerivedStateFromProps(
      { children: null, text: "abcd", streaming: false },
      state,
    );
    expect(sameInput).toBeNull();
    expect(state.failed).toBe(true);
    expect(state.recoveryAttempt).toBe(0);

    // 3. 修正为等长但内容不同的合法静态文本时恢复一次
    const sameLengthCorrected = MarkdownBoundary.getDerivedStateFromProps(
      { children: null, text: "efgh", streaming: false },
      state,
    );
    expect(sameLengthCorrected).toEqual({
      failed: false,
      pendingFailureCapture: false,
      failedText: null,
      failedStreaming: null,
      recoveryAttempt: 1,
    });
    state = { ...state, ...sameLengthCorrected };

    // 4. 若流式阶段抛错，终结为静态时按流式态变化重试一次
    state = { ...state, ...MarkdownBoundary.getDerivedStateFromError() };
    state = {
      ...state,
      ...MarkdownBoundary.getDerivedStateFromProps(
        { children: null, text: "same-text", streaming: true },
        state,
      ),
    };
    const onFinalize = MarkdownBoundary.getDerivedStateFromProps(
      { children: null, text: "same-text", streaming: false },
      state,
    );
    expect(onFinalize).toEqual({
      failed: false,
      pendingFailureCapture: false,
      failedText: null,
      failedStreaming: null,
      recoveryAttempt: 2,
    });
  });

  it("renders valid MarkdownSurface markup in streaming and static modes", () => {
    const streamingHtml = renderToStaticMarkup(
      createElement(MarkdownSurface, { streaming: true, children: "**bold** text" }),
    );
    const staticHtml = renderToStaticMarkup(
      createElement(MarkdownSurface, { streaming: false, children: "**bold** text" }),
    );
    expect(streamingHtml).toContain('data-streamdown="strong"');
    expect(streamingHtml).toContain(">bold<");
    expect(staticHtml).toContain('data-streamdown="strong"');
    expect(staticHtml).toContain(">bold<");
  });
});
