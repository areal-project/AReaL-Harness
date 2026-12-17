import {
  MarkdownSurface,
  MarkdownTable,
  MarkdownTableBody,
  MarkdownTableCell,
  MarkdownTableHead,
  MarkdownTableHeader,
  MarkdownTableRow,
} from "@areal/harness-ui/compositions";
import {
  Profiler,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { CollapsibleText, revealCollapsedInChat } from "../src/CollapsibleText";
import { MessageResponse } from "../src/components/ai-elements/message";
import { Messages } from "../src/Messages";
import { ApplicationIntlProvider } from "../src/i18n/IntlProvider";
import { TooltipProvider } from "@areal/ui-web";
import type { Action, Data, PlatformServices } from "../src/services";
import "../src/styles.css";
import "@areal/harness-ui/surfaces.css";

const params = new URLSearchParams(window.location.search);
const testCase = params.get("case") ?? "rich-turn";

const noop = () => {};
const noopAction = (async () => ({})) as unknown as Action;
const noopReview = async () => ({});

async function makePngBytes(width: number, height: number): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#2b6cb0";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#ffffff";
  ctx.font = "18px sans-serif";
  ctx.fillText("PR3 WorkspaceImage", 20, height / 2);
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (value) => (value ? resolve(value) : reject(Error("PNG encode failed"))),
      "image/png",
    ),
  );
  return new Uint8Array(await blob.arrayBuffer());
}

function makeProject(thread: Data): Data {
  return {
    id: "p3-project",
    root: "/isolated/p3-workspace",
    core: { features: { forkPreview: false } },
    state: {
      connected: true,
      threads: {
        [thread.id]: { ...thread, executionConnected: true },
      },
      interactions: {},
      queues: {},
    },
  };
}

function longLines(prefix: string, count: number): string {
  return Array.from(
    { length: count },
    (_, i) =>
      `${prefix} line ${i + 1}: detailed analysis paragraph keeping stable vertical rhythm.`,
  ).join("\n\n");
}

function wideTableMarkdown(rowCount: number): string {
  const cols = Array.from({ length: 10 }, (_, c) => `Column_Wide_Header_${c + 1}`);
  const header = `| ${cols.join(" | ")} |`;
  const sep = `| ${cols.map(() => "---").join(" | ")} |`;
  const rows = Array.from({ length: rowCount }, (_, r) => {
    const cells = cols.map((_, c) => `Row_${r + 1}_Cell_${c + 1}_LongValueToken`);
    return `| ${cells.join(" | ")} |`;
  });
  return [header, sep, ...rows].join("\n");
}

function richFinalMarkdown(suffix = ""): string {
  return [
    "Final answer intro paragraph before rich blocks.",
    "",
    "```typescript",
    "export function computeSteadyOffset(anchorTop: number, viewportTop: number): number {",
    "  const delta = anchorTop - viewportTop;",
    "  return Math.abs(delta) <= 0.5 ? 0 : delta;",
    "}",
    "const sample = computeSteadyOffset(128, 128);",
    "console.log(sample);",
    "```",
    "",
    "```mermaid",
    "graph LR",
    "  A[StreamingBlock] --> B[FinalStatic]",
    "  B --> C[ZeroJump]",
    "```",
    "",
    "![Generated Chart](./charts/result.png)",
    "",
    wideTableMarkdown(14),
    "",
    "Cross-block reference [Design Spec][spec-ref] and footnote marker[^fn1].",
    "",
    "Tail anchor paragraph one after wide table.",
    "",
    "Tail anchor paragraph two for reader holding below group.",
    "",
    "[spec-ref]: https://example.com/spec",
    "",
    "[^fn1]: Footnote resolved in final static parse.",
    suffix ? `\n\n${suffix}` : "",
  ].join("\n");
}

// =============================================================================
// Case 1: Markdown recovery (same-length correction + bounded identical retry)
// =============================================================================
function MarkdownRecoveryHarness() {
  const [text, setText] = useState("fail-1234");
  const [streaming, setStreaming] = useState(false);
  const [tick, setTick] = useState(0);
  const [throwSet, setThrowSet] = useState<string[]>(["fail-1234", "loop-1234"]);
  const throwCountsRef = useRef<Record<string, number>>({});
  const mountCountsRef = useRef({ pMounts: 0 });
  const throwSetRef = useRef(throwSet);
  throwSetRef.current = throwSet;

  const components = useMemo(
    () => ({
      p: function GuardedParagraph({ children }: ComponentProps<"p">) {
        const content = String(children ?? "");
        if (throwSetRef.current.includes(content)) {
          throwCountsRef.current[content] = (throwCountsRef.current[content] ?? 0) + 1;
          throw new Error(`Injected markdown error for ${content}`);
        }
        return <p data-recovered-p="">{children}</p>;
      },
    }),
    [],
  );

  useEffect(() => {
    Object.assign(window, {
      __p3: {
        setState: (next: { text?: string; streaming?: boolean; throwSet?: string[] }) => {
          flushSync(() => {
            if (next.throwSet !== undefined) setThrowSet(next.throwSet);
            if (next.text !== undefined) setText(next.text);
            if (next.streaming !== undefined) setStreaming(next.streaming);
          });
        },
        rerenderSame: () => {
          flushSync(() => setTick((v) => v + 1));
        },
        getThrowCounts: () => ({ ...throwCountsRef.current }),
        getMountCounts: () => ({ ...mountCountsRef.current }),
      },
    });
  }, []);

  return (
    <main data-case="markdown-recovery" data-tick={tick} style={{ padding: 24 }}>
      <MarkdownSurface streaming={streaming} components={components}>
        {text}
      </MarkdownSurface>
    </main>
  );
}

// =============================================================================
// Case 2: 8→9 entry progress group chunk stability
// =============================================================================
function makeProgressItems(pairCount: number): Data[] {
  const items: Data[] = [
    { id: "u1", type: "userMessage", content: [{ type: "text", text: "Run 9 progress entries" }] },
  ];
  for (let i = 1; i <= pairCount; i++) {
    items.push({
      id: `c-${i}`,
      type: "agentMessage",
      phase: "commentary",
      text: `Commentary step ${i}.`,
    });
    items.push({
      id: `t-${i}`,
      type: "dynamicToolCall",
      tool: "run_command",
      status: "completed",
      success: true,
      arguments: { command: `echo step-${i}` },
      contentItems: [{ type: "inputText", text: `Output payload for step ${i}` }],
    });
  }
  return items;
}

function Chunk8To9Harness() {
  const [items, setItems] = useState<Data[]>(() => makeProgressItems(4)); // 4 pairs = 8 entries
  const thread = useMemo<Data>(
    () => ({
      id: "thread-chunk",
      status: "active",
      turns: [{ id: "turn-chunk", status: "inProgress", startedAt: 1_760_000_000, items }],
    }),
    [items],
  );
  const project = useMemo(() => makeProject(thread), [thread]);

  useEffect(() => {
    Object.assign(window, {
      __p3: {
        appendNinthEntry: () => {
          flushSync(() => {
            setItems((prev) => [
              ...prev,
              {
                id: "c-5",
                type: "agentMessage",
                phase: "commentary",
                text: "Ninth entry crossing chunk boundary.",
              },
            ]);
          });
        },
      },
    });
  }, []);

  return (
    <main style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
      <Messages
        project={project}
        thread={thread}
        action={noopAction}
        dark={false}
        onLink={noop}
        onFile={noop}
        onReview={noop}
        readTurnReview={noopReview}
        showTurnNavigation={false}
        reserveResponseSpace={false}
      />
    </main>
  );
}

// =============================================================================
// Case 3: Rich-turn streaming→static + >8-line commentary + TurnProgress auto-collapse
// =============================================================================
function RichTurnHarness() {
  const [pngBytes, setPngBytes] = useState<Uint8Array | null>(null);
  const imageReadCountRef = useRef(0);

  useEffect(() => {
    void makePngBytes(240, 180).then(setPngBytes);
  }, []);

  const [turns, setTurns] = useState<Data[]>(() => [
    {
      id: "turn-hist-1",
      status: "completed",
      durationMs: 3000,
      items: [
        { id: "h-u1", type: "userMessage", content: [{ type: "text", text: "Earlier prompt" }] },
        {
          id: "h-a1",
          type: "agentMessage",
          phase: "final_answer",
          text: longLines("History context", 14),
        },
      ],
    },
    {
      id: "turn-rich",
      status: "inProgress",
      startedAt: Math.floor(Date.now() / 1000) - 10,
      items: [
        {
          id: "r-u1",
          type: "userMessage",
          content: [{ type: "text", text: "Generate rich report" }],
        },
        {
          id: "r-c1",
          type: "agentMessage",
          phase: "commentary",
          text: longLines("Long commentary analysis", 32),
        },
      ],
    },
  ]);

  const fileOpen = useCallback<NonNullable<PlatformServices["fileOpen"]>>(
    async (req) => {
      if (req.operation === "readImage") {
        imageReadCountRef.current += 1;
        return { bytes: pngBytes ?? new Uint8Array(), mimeType: "image/png" };
      }
      return {} as Record<string, never>;
    },
    [pngBytes],
  );

  const thread = useMemo<Data>(() => ({ id: "thread-rich", status: "active", turns }), [turns]);
  const project = useMemo(() => makeProject(thread), [thread]);

  useEffect(() => {
    Object.assign(window, {
      __p3: {
        getImageReadCount: () => imageReadCountRef.current,
        appendToolAndRichDraft: () => {
          flushSync(() => {
            setTurns((prev) =>
              prev.map((turn) =>
                turn.id !== "turn-rich"
                  ? turn
                  : {
                      ...turn,
                      items: [
                        ...turn.items,
                        {
                          id: "r-t1",
                          type: "dynamicToolCall",
                          tool: "run_command",
                          status: "completed",
                          success: true,
                          arguments: { command: "python analyze.py" },
                          contentItems: [{ type: "inputText", text: "Analysis completed." }],
                        },
                        {
                          id: "r-c2",
                          type: "agentMessage",
                          phase: "commentary",
                          text: longLines("Second progress commentary", 10),
                        },
                        {
                          id: "r-final",
                          type: "agentMessage",
                          phase: "final_answer",
                          text: richFinalMarkdown(),
                        },
                      ],
                    },
              ),
            );
          });
        },
        appendStreamingTailToken: (token: string) => {
          flushSync(() => {
            setTurns((prev) =>
              prev.map((turn) =>
                turn.id !== "turn-rich"
                  ? turn
                  : {
                      ...turn,
                      items: turn.items.map((item: Data) =>
                        item.id === "r-final"
                          ? { ...item, text: `${item.text}\n\n${token}` }
                          : item,
                      ),
                    },
              ),
            );
          });
        },
        completeRichTurn: () => {
          flushSync(() => {
            setTurns((prev) =>
              prev.map((turn) =>
                turn.id !== "turn-rich"
                  ? turn
                  : {
                      ...turn,
                      status: "completed",
                      durationMs: 14_000,
                    },
              ),
            );
          });
        },
      },
    });
  }, []);

  if (!pngBytes) return <p>Preparing PNG...</p>;
  return (
    <main
      data-testid="chat-view"
      style={{ height: "100vh", display: "flex", flexDirection: "column" }}
    >
      <Messages
        project={project}
        thread={thread}
        action={noopAction}
        dark={false}
        fileOpen={fileOpen}
        onLink={noop}
        onFile={noop}
        onReview={noop}
        readTurnReview={noopReview}
        showTurnNavigation={false}
        reserveResponseSpace={false}
      />
    </main>
  );
}

// =============================================================================
// Case 4: Cold lazy MessageResponse hold/release
// =============================================================================
function ColdLazyHarness() {
  const thread = useMemo<Data>(
    () => ({
      id: "thread-cold",
      status: "active",
      turns: [
        {
          id: "cold-turn-1",
          status: "completed",
          durationMs: 1500,
          items: [
            {
              id: "cold-u1",
              type: "userMessage",
              content: [{ type: "text", text: "Cold test 1" }],
            },
            {
              id: "cold-a1",
              type: "agentMessage",
              phase: "final_answer",
              text: Array.from(
                { length: 24 },
                (_, i) => `Cold paragraph ${i}. Stable anchor target sentence for lazy settlement.`,
              ).join("\n\n"),
            },
          ],
        },
        {
          id: "cold-turn-2",
          status: "completed",
          durationMs: 1200,
          items: [
            {
              id: "cold-u2",
              type: "userMessage",
              content: [{ type: "text", text: "Cold test 2" }],
            },
            {
              id: "cold-a2",
              type: "agentMessage",
              phase: "final_answer",
              text: Array.from(
                { length: 16 },
                (_, i) => `Tail cold paragraph ${i}. Following bottom continuity check.`,
              ).join("\n\n"),
            },
          ],
        },
      ],
    }),
    [],
  );
  const project = useMemo(() => makeProject(thread), [thread]);

  return (
    <main style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
      <Messages
        project={project}
        thread={thread}
        action={noopAction}
        dark={false}
        onLink={noop}
        onFile={noop}
        onReview={noop}
        readTurnReview={noopReview}
        showTurnNavigation={false}
        reserveResponseSpace={false}
      />
    </main>
  );
}

// =============================================================================
// Case 5: Table dock observation (absent -> mounted -> replaced, same-size toggle, 0 token storm)
// =============================================================================
function SampleWideTable({ id }: { id: string }) {
  const cols = Array.from({ length: 10 }, (_, c) => `Col_${c + 1}`);
  const rows = Array.from({ length: 28 }, (_, r) => r);
  return (
    <div data-table-id={id} style={{ marginBottom: 32 }}>
      <MarkdownTable>
        <MarkdownTableHeader>
          <MarkdownTableRow>
            {cols.map((col) => (
              <MarkdownTableHead key={col}>{`${col}_WideHeaderText`}</MarkdownTableHead>
            ))}
          </MarkdownTableRow>
        </MarkdownTableHeader>
        <MarkdownTableBody>
          {rows.map((r) => (
            <MarkdownTableRow key={r}>
              {cols.map((col) => (
                <MarkdownTableCell
                  key={col}
                >{`${id}_R${r}_${col}_LongContentValue`}</MarkdownTableCell>
              ))}
            </MarkdownTableRow>
          ))}
        </MarkdownTableBody>
      </MarkdownTable>
    </div>
  );
}

function TableDockHarness() {
  const [dockMode, setDockMode] = useState<"absent" | "first" | "replaced">("absent");
  const [dockHeight, setDockHeight] = useState(120);
  const [showBackButton, setShowBackButton] = useState(false);
  const [tokens, setTokens] = useState<string[]>([]);
  const tableCount = Number(params.get("tables") ?? "3");

  useEffect(() => {
    Object.assign(window, {
      __p3: {
        setDockMode: (mode: "absent" | "first" | "replaced") => flushSync(() => setDockMode(mode)),
        setDockHeight: (h: number) => flushSync(() => setDockHeight(h)),
        setShowBackButton: (show: boolean) => flushSync(() => setShowBackButton(show)),
        appendToken: (token: string) => flushSync(() => setTokens((prev) => [...prev, token])),
      },
    });
  }, []);

  return (
    <section
      data-testid="chat-view"
      style={{
        position: "relative",
        height: "100vh",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
      }}
    >
      <div
        className="messages-wrap"
        style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
      >
        <div className="messages" style={{ flex: 1, overflowY: "auto", padding: "16px 32px" }}>
          <div className="message-column" style={{ maxWidth: 680, margin: "0 auto" }}>
            {Array.from({ length: tableCount }, (_, i) => (
              <SampleWideTable key={i} id={`tbl-${i}`} />
            ))}
            <div data-testid="streaming-tokens">
              {tokens.map((tok, i) => (
                <p key={i} data-side-item-id={`tok-${i}`}>
                  {tok}
                </p>
              ))}
            </div>
          </div>
        </div>
      </div>
      {dockMode === "first" && (
        <div
          key="dock-1"
          data-v4-composer-dock="true"
          data-dock-instance="first"
          style={{
            position: "relative",
            height: dockHeight,
            flexShrink: 0,
            borderTop: "1px solid #ccc",
            background: "#f8f8f8",
          }}
        >
          <div
            data-v4-back-to-bottom-anchor="composer-dock"
            style={{ position: "absolute", top: -48, right: 16 }}
          >
            {showBackButton && (
              <button type="button" style={{ height: 40, width: 120 }}>
                Back to bottom
              </button>
            )}
          </div>
          <span>Composer Dock 1</span>
        </div>
      )}
      {dockMode === "replaced" && (
        <div
          key="dock-2"
          data-v4-composer-dock="true"
          data-dock-instance="replaced"
          style={{
            position: "relative",
            height: dockHeight,
            flexShrink: 0,
            borderTop: "1px solid #ccc",
            background: "#eef2ff",
          }}
        >
          <div
            data-v4-back-to-bottom-anchor="composer-dock"
            style={{ position: "absolute", top: -48, right: 16 }}
          >
            {showBackButton && (
              <button type="button" style={{ height: 40, width: 120 }}>
                Back to bottom
              </button>
            )}
          </div>
          <span>Composer Dock 2</span>
        </div>
      )}
    </section>
  );
}

// =============================================================================
// Case 6: CollapsibleText (chat tall user, commentary, focus, embedded natural-flow, standalone)
// =============================================================================
function CollapsibleTextHarness() {
  const [commentaryStreaming, setCommentaryStreaming] = useState(true);
  const revealLogRef = useRef<string[]>([]);

  useEffect(() => {
    Object.assign(window, {
      __p3: {
        settleCommentary: () => flushSync(() => setCommentaryStreaming(false)),
        getRevealLog: () => [...revealLogRef.current],
      },
    });
  }, []);

  const longParagraphs = (prefix: string) => (
    <div>
      {Array.from({ length: 24 }, (_, i) => (
        <p key={i} style={{ margin: "0 0 8px" }}>
          {prefix} line {i + 1}: long text content designed to exceed the 8-line preview clamp.
          {i === 18 && (
            <button type="button" data-testid={`${prefix}-deep-button`}>
              Deep Focus Control
            </button>
          )}
        </p>
      ))}
    </div>
  );

  return (
    <main
      style={{
        display: "grid",
        gridTemplateColumns: "1fr 1fr 1fr",
        gap: 16,
        padding: 16,
        height: "100vh",
      }}
    >
      {/* 1. Chat scroll container (.messages) */}
      <div
        className="messages"
        data-testid="chat-collapsible-scroller"
        style={{ height: 420, overflowY: "auto", border: "1px solid #ccc", padding: 12 }}
      >
        <div className="message-column">
          <div data-testid="chat-user-tall">
            <CollapsibleText
              onRequestReveal={(el) => {
                revealLogRef.current.push("chat-user-reveal");
                revealCollapsedInChat(el);
              }}
            >
              {longParagraphs("user")}
            </CollapsibleText>
          </div>
          <div data-testid="chat-commentary-live" style={{ marginTop: 24 }}>
            <CollapsibleText
              active={!commentaryStreaming}
              onRequestReveal={(el) => {
                revealLogRef.current.push("chat-commentary-reveal");
                revealCollapsedInChat(el);
              }}
            >
              {longParagraphs("commentary")}
            </CollapsibleText>
          </div>
          <div style={{ height: 300 }}>Bottom spacer</div>
        </div>
      </div>

      {/* 2. Embedded natural-flow (no internal .messages overflow) */}
      <div
        data-testid="embedded-natural-flow"
        style={{ height: 420, overflowY: "auto", border: "1px solid #ccc", padding: 12 }}
      >
        <div className="messages" style={{ overflow: "visible" }}>
          <div data-testid="embedded-collapsible">
            <CollapsibleText onRequestReveal={revealCollapsedInChat}>
              {longParagraphs("embedded")}
            </CollapsibleText>
          </div>
          <div style={{ height: 300 }}>Trailing natural flow</div>
        </div>
      </div>

      {/* 3. Standalone / ContextPane (no onRequestReveal) */}
      <div
        data-testid="standalone-pane"
        style={{ height: 420, overflowY: "auto", border: "1px solid #ccc", padding: 12 }}
      >
        <div data-testid="standalone-collapsible">
          <CollapsibleText>{longParagraphs("standalone")}</CollapsibleText>
        </div>
        <div style={{ height: 300 }}>Trailing standalone</div>
      </div>
    </main>
  );
}

// =============================================================================
// Case 7: Profiled streaming with wide tables
// =============================================================================
function ProfileTablesHarness() {
  const [tokens, setTokens] = useState<string[]>([]);
  const commitsRef = useRef(0);
  const tableCount = Number(params.get("tables") ?? "10");

  useEffect(() => {
    Object.assign(window, {
      __p3: {
        appendToken: (token: string) => flushSync(() => setTokens((prev) => [...prev, token])),
        resetCommits: () => {
          commitsRef.current = 0;
        },
        getCommits: () => commitsRef.current,
      },
    });
  }, []);

  return (
    <Profiler
      id="profile-tables"
      onRender={() => {
        commitsRef.current += 1;
      }}
    >
      <section
        data-testid="chat-view"
        style={{ height: "100vh", display: "flex", flexDirection: "column", overflow: "hidden" }}
      >
        <div className="messages" style={{ flex: 1, overflowY: "auto", padding: "16px 32px" }}>
          <div className="message-column" style={{ maxWidth: 680, margin: "0 auto" }}>
            {Array.from({ length: tableCount }, (_, i) => (
              <SampleWideTable key={i} id={`prof-${i}`} />
            ))}
            <div data-testid="profile-stream">
              {tokens.map((tok, i) => (
                <p key={i} data-side-item-id={`ptok-${i}`}>
                  {tok}
                </p>
              ))}
            </div>
          </div>
        </div>
        <div data-v4-composer-dock="true" style={{ height: 110, flexShrink: 0 }}>
          Dock
        </div>
      </section>
    </Profiler>
  );
}

function App() {
  return (
    <ApplicationIntlProvider>
      <TooltipProvider>
        {testCase === "prose-links" ? (
          <main className="assistant-message">
            <MessageResponse fileLinks onOpenFileLink={noop} onOpenExternalUrl={noop} webPreviews>
              {[
                "See [https://example.org/" + "long".repeat(20) + "](https://example.org/guide).",
                "## Read [src/renderer/components/markdown/MessageResponse.tsx](./src/MessageResponse.tsx)",
                "[Preview](http://localhost/preview)",
              ].join("\n\n")}
            </MessageResponse>
          </main>
        ) : testCase === "markdown-recovery" ? (
          <MarkdownRecoveryHarness />
        ) : testCase === "chunk-8-to-9" ? (
          <Chunk8To9Harness />
        ) : testCase === "cold-lazy" ? (
          <ColdLazyHarness />
        ) : testCase === "table-dock" ? (
          <TableDockHarness />
        ) : testCase === "collapsible-text" ? (
          <CollapsibleTextHarness />
        ) : testCase === "profile-tables" ? (
          <ProfileTablesHarness />
        ) : (
          <RichTurnHarness />
        )}
      </TooltipProvider>
    </ApplicationIntlProvider>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
