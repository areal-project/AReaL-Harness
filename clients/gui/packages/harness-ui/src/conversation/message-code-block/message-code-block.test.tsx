import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { CodeViewer } from "../../components/code-viewer/code-viewer.js";
import { MessageCodeBlock } from "./message-code-block.js";

describe("MessageCodeBlock contract (R-MESSAGECODEBLOCK-002)", () => {
  it("renders inline preview alongside source toggle when closed, and source only when no preview is supplied", () => {
    const withPreview = renderToStaticMarkup(
      <MessageCodeBlock
        code="graph TD; A-->B;"
        language="mermaid"
        streaming={false}
        fontSizePx={13}
        CodeComponent={({ code }) => <pre>{code}</pre>}
        preview={<div data-testid="mermaid-preview">diagram</div>}
      />,
    );
    expect(withPreview).toContain('aria-label="预览图形"');
    expect(withPreview).toContain('aria-label="查看源码"');
    expect(withPreview).toContain('data-testid="mermaid-preview"');

    const codeOnly = renderToStaticMarkup(
      <MessageCodeBlock
        code="graph TD; A-->"
        language="mermaid"
        streaming
        fontSizePx={13}
        CodeComponent={({ code }) => <pre>{code}</pre>}
      />,
    );
    expect(codeOnly).not.toContain('aria-label="预览图形"');
    expect(codeOnly).toContain("graph TD; A--&gt;");
  });

  it("reserves intrinsic minHeight matching line count and line height to avoid post-paint code jumps", () => {
    let capturedStyle: Record<string, unknown> | undefined;
    renderToStaticMarkup(
      <MessageCodeBlock
        code={"line 1\nline 2\nline 3\nline 4"}
        language="ts"
        streaming={false}
        fontSizePx={12}
        CodeComponent={({ code, style }) => {
          capturedStyle = style as Record<string, unknown> | undefined;
          return <pre>{code}</pre>;
        }}
      />,
    );
    expect(capturedStyle?.["--diffs-line-height"]).toBe("20px");
    expect(capturedStyle?.minHeight).toBe("80px");

    let emptyStyle: Record<string, unknown> | undefined;
    renderToStaticMarkup(
      <MessageCodeBlock
        code=""
        language="text"
        streaming={false}
        fontSizePx={12}
        CodeComponent={({ style }) => {
          emptyStyle = style as Record<string, unknown> | undefined;
          return <pre />;
        }}
      />,
    );
    expect(emptyStyle?.minHeight).toBeUndefined();
  });

  it("uses lightweight plain <pre><code> fast path in CodeViewer while syntax highlighting and line numbers are disabled", () => {
    const markup = renderToStaticMarkup(
      <CodeViewer
        code={"const x = 1;\nconsole.log(x);"}
        language="ts"
        showLineNumbers={false}
        enableSyntaxHighlighting={false}
        transparentBackground
      />,
    );
    expect(markup).toContain("<pre");
    expect(markup).toContain("<code>const x = 1;\nconsole.log(x);</code>");
    expect(markup).not.toContain("diffs-container");
  });

  it("supports optional controlled wrap, showSource, and eagerHighlight props", () => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    try {
      let capturedWrap: boolean | undefined;
      let capturedHighlight: boolean | undefined;
      const html = renderToStaticMarkup(
        <MessageCodeBlock
          code="graph TD; A-->B;"
          language="mermaid"
          streaming={false}
          fontSizePx={13}
          wrap
          showSource
          eagerHighlight
          preview={<div data-testid="mermaid-preview">diagram</div>}
          CodeComponent={({ code, wrapLongLines, enableSyntaxHighlighting }) => {
            capturedWrap = wrapLongLines;
            capturedHighlight = enableSyntaxHighlighting;
            return <pre>{code}</pre>;
          }}
        />,
      );
      expect(capturedWrap).toBe(true);
      expect(capturedHighlight).toBe(true);
      expect(html).toContain('aria-label="禁用自动换行"');
      expect(html).toContain('aria-label="查看源码"');
      expect(html).toContain('aria-pressed="true"');

      let lazyHighlight: boolean | undefined;
      renderToStaticMarkup(
        <MessageCodeBlock
          code="const x = 1;"
          language="ts"
          streaming={false}
          fontSizePx={13}
          CodeComponent={({ code, enableSyntaxHighlighting }) => {
            lazyHighlight = enableSyntaxHighlighting;
            return <pre>{code}</pre>;
          }}
        />,
      );
      expect(lazyHighlight).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
