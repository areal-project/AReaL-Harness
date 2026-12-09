import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { MessageResponse } from "./message-response-renderer.js";
import { MessageCodeBlock } from "./message-code-block.js";
import { TurnTranscriptProvider } from "../../messages/turnTranscriptContext.js";
import { TurnUiStateStore } from "../../messages/turnUiStateStore.js";
import { TurnTimelineNoticeItem } from "../../ConversationTimeline.js";
import { SentUserMessage } from "../../SentUserMessage.js";
import type { Action } from "../../services.js";

vi.mock("katex/contrib/copy-tex", () => ({}));
vi.mock("../../i18n/IntlProvider.js", () => ({
  useI18n: () => ({ t: (id: string) => id }),
}));
vi.mock("../../settings/preferences.js", () => ({
  useCodePreferences: () => ({ fontSizePx: 13 }),
}));

function reply(markdown: string) {
  const images: string[] = [];
  const cards: Array<[string, string]> = [];
  const markup = renderToStaticMarkup(
    createElement(MessageResponse, {
      children: markdown,
      preserveLineBreaks: true,
      fileLinks: true,
      onOpenFileLink: () => {},
      onRenderImage: (uri: string) => {
        images.push(uri);
        return createElement("span", { "data-image": uri });
      },
      onRenderFileCard: (path: string, label: string) => {
        cards.push([path, label]);
        return path.endsWith(".pdf") ? createElement("span", { "data-card": path }) : null;
      },
    }),
  );
  return { markup, images, cards };
}

describe("agent reply workspace media", () => {
  it("represents a preserved newline once while retaining repeated spaces", () => {
    const { markup } = reply("first  line\nsecond  line\nthird line");
    expect(markup).toContain("first  line");
    expect(markup).toContain("second  line");
    expect(markup.match(/<br\s*\/?>/g)).toHaveLength(2);
    expect(markup).not.toMatch(/<br\s*\/?>\n/);
  });
  it("keeps relative file locations when the reply has no media renderer or root hint", () => {
    const cards: string[] = [];
    renderToStaticMarkup(
      createElement(MessageResponse, {
        children: "[line](src/a%20b.ts#L120)",
        fileLinks: true,
        onOpenFileLink: () => {},
        onRenderFileCard: (path: string) => {
          cards.push(path);
          return null;
        },
      }),
    );
    expect(cards).toEqual(["./src/a b.ts#L120"]);
  });

  it("keeps bare relative image paths instead of blocking them", () => {
    const { markup, images } = reply("![表 1](out/rsi-paper-tables/表1.png)");
    expect(markup).not.toContain("blocked");
    expect(images).toEqual(["./out/rsi-paper-tables/表1.png"]);
  });

  it("passes authored relative and absolute paths through URL hardening unchanged", () => {
    const { images } = reply("![a](./out/a.png)\n\n![b](../b.png)\n\n![c](/home/me/repo/c.png)");
    expect(images).toEqual(["./out/a.png", "../b.png", "/home/me/repo/c.png"]);
  });

  it("restores local HTML file URI links with filename escapes decoded exactly once", () => {
    const { markup, cards } = reply(
      "[页面](file:///tmp/%E4%B8%AD%E6%96%87%20%2520%23L12%3F.html)\n\n[HTM](file://localhost/tmp/page.HTM)\n\n[Windows](file:///C:/output/a%20b.html)",
    );
    expect(cards).toEqual([
      ["/tmp/中文 %20#L12?.html", "页面"],
      ["/tmp/page.HTM", "HTM"],
      ["/C:/output/a b.html", "Windows"],
    ]);
    expect(markup).not.toContain("blocked");
    expect(markup).toContain("markdown-file-reference");
  });

  it("keeps nonlocal, malformed, and non-HTML file URI links blocked", () => {
    const { cards, images } = reply(
      "[remote](file://server/tmp/page.html)\n\n[bad](file:///tmp/%ZZ.html)\n\n[text](file:///tmp/a.txt)\n\n[slash](file:///%2fserver/page.html)\n\n[backslash](file:///%5c%5cserver/page.html)\n\n![HTML](file:///tmp/page.html)",
    );
    expect(cards).toEqual([]);
    expect(images).toEqual([]);
  });

  it("opens the document from historical URI fragments, queries, and escaped extensions", () => {
    const { markup, cards } = reply(
      "[section](file:///tmp/page.html#quiz)\n\n[query](file:///tmp/page.html?v=1)\n\n[escaped](file:///tmp/a%23b.%68tml)",
    );
    expect(cards).toEqual([
      ["/tmp/page.html", "section"],
      ["/tmp/page.html", "query"],
      ["/tmp/a#b.html", "escaped"],
    ]);
    expect(markup).not.toContain("blocked");
  });

  it("keeps Core media URIs and rejects file URLs", () => {
    const { markup, images } = reply("![a](areal://blob/abc)\n\n![b](file:///etc/passwd)");
    expect(images).toEqual(["areal://blob/abc"]);
    expect(markup).not.toContain("/etc/passwd");
  });

  it("offers a file card for a paragraph holding only one file link", () => {
    const { markup, cards } = reply("[论文表格 PDF](out/tables.pdf)");
    expect(cards).toEqual([["./out/tables.pdf", "论文表格 PDF"]]);
    expect(markup).toContain('data-card="./out/tables.pdf"');
  });

  it("keeps inline file links clickable when the host declines a card", () => {
    const { markup } = reply("查看高清 [PNG](out/a.png) · 下载 [ZIP](out/a.zip)");
    expect(markup).not.toContain("blocked");
    expect(markup).toContain("markdown-file-reference");
  });

  it("persists MessageCodeBlock wrap/showSource in turnUiStateStore and enables eagerHighlight in virtualized transcripts", () => {
    vi.stubGlobal("document", {
      documentElement: { classList: { contains: () => false } },
    });
    try {
      const store = new TurnUiStateStore();
      const ownerKey = JSON.stringify(["proj-1", "thread-1", false]);
      const stateKey = `${JSON.stringify(["main", ownerKey, "turn-1", "item-1", 0])}:code:0`;
      store.setEntry("main", ownerKey, `${stateKey}:wrap`, true);
      store.setEntry("main", ownerKey, `${stateKey}:showSource`, true);

      const html = renderToStaticMarkup(
        createElement(
          TurnTranscriptProvider,
          { value: { viewId: "main", ownerKey, virtualized: true, uiStateStore: store } },
          createElement(MessageCodeBlock, {
            code: "graph TD; A-->B;",
            language: "mermaid",
            streaming: false,
            fontSizePx: 13,
            readerScope: "scope-1",
            stateKey,
            onExpandDiagram: vi.fn(),
          }),
        ),
      );
      expect(html).toContain('aria-label="content.diagramSource" aria-pressed="true"');
      expect(html).toContain('aria-label="禁用自动换行" aria-pressed="true"');
      expect(html).toContain('class="conversation-code-preview" hidden=""');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("persists TurnTimelineNoticeItem detailOpen and SentUserMessage CollapsibleText expanded across remount and reveal", () => {
    const store = new TurnUiStateStore();
    const ownerKey = JSON.stringify(["proj-1", "thread-1", false]);
    const revealStore = store.getDisclosureRevealStore("main", ownerKey);

    store.setEntry("main", ownerKey, "timeline-notice:retry-1:detailOpen", true);
    const noticeHtml = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        { value: { viewId: "main", ownerKey, uiStateStore: store } },
        createElement(TurnTimelineNoticeItem, {
          notice: {
            id: "retry-1",
            type: "timelineNotice",
            noticeKind: "retry",
            retry: {
              id: "retry-1",
              attempts: 3,
              state: "exhausted",
              error: "upstream timeout detail",
            },
          },
        }),
      ),
    );
    expect(noticeHtml).toContain('aria-expanded="true"');
    expect(noticeHtml).toContain("turn-retry-detail");

    // SentUserMessage CollapsibleText responds to persisted state and DisclosureRevealStore.
    revealStore.requestReveal("turn-u1", "user-msg-1");
    const userHtml = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        { value: { viewId: "main", ownerKey, revealStore, uiStateStore: store } },
        createElement(SentUserMessage, {
          item: {
            id: "user-msg-1",
            type: "userMessage",
            content: [{ type: "text", text: "Long prompt body" }],
          },
          owner: ownerKey,
          project: { id: "proj-1", root: "/tmp" },
          localThread: { id: "thread-1" },
          action: vi.fn() as unknown as Action,
          dark: false,
          editable: false,
          onExpand: vi.fn(),
          mediaSource: { turnId: "turn-u1", itemId: "user-msg-1" },
        }),
      ),
    );
    expect(userHtml).toContain('data-expanded="true"');
  });
});
