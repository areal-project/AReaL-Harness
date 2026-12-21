import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
  applyConversationPatch,
  threadStructuralRevision,
  type JsonObject,
} from "../../../packages/client/src/read-state.js";
import { projectReadingWindow, type ReadingWindow } from "../host-snapshot.js";
import type { Observation } from "../host-services.js";
import { catalogs } from "../i18n/messages.js";
import type { Data } from "../services.js";
import { MemoTaskItem } from "../TaskListItem.js";
import { conversationCatalog } from "./conversationCatalog.js";
import {
  conversationStageScanCount,
  projectConversationStage,
  resetConversationStageCache,
} from "./conversationStage.js";

function makeEmptyReadingWindow(thread: Observation["thread"]): ReadingWindow {
  return {
    session: {
      sequence: 1,
      snapshot: { thread } as unknown as JsonObject,
    } as unknown as ReadingWindow["session"],
    observation: {
      thread,
      history: { complete: true },
    } as unknown as Observation,
    identity: "p1:t1",
    viewGeneration: "gen-1",
    pages: [],
    stalePages: [],
    pageRecords: [],
    targets: new Map(),
    items: new Map(),
    loading: new Map(),
    complete: true,
  };
}

function shallowEqual(a: Record<string, unknown> | null, b: Record<string, unknown>): boolean {
  if (!a) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysB) {
    if (!Object.is(a[key], b[key])) return false;
  }
  return true;
}

function renderLocalizedTaskItem(
  locale: "zh-CN" | "en",
  props: Partial<Parameters<typeof MemoTaskItem>[0]>,
): string {
  return renderToStaticMarkup(
    createElement(
      IntlProvider,
      { locale, defaultLocale: locale, messages: catalogs[locale] },
      createElement(MemoTaskItem, {
        id: "t1",
        title: "Build sidebar",
        active: false,
        pinned: false,
        running: true,
        attention: false,
        failed: false,
        archived: false,
        disabled: false,
        onSelect() {},
        onRename() {},
        onPin() {},
        onArchive() {},
        ...props,
      }),
    ),
  );
}

beforeEach(() => {
  resetConversationStageCache();
});

describe("PR-S2 Round 3 B2: applyConversationPatch -> projectReadingWindow -> conversationStage -> MemoTaskItem", () => {
  it("produces 0 stage scans and 0 MemoTaskItem re-renders across 30 text/reasoning deltas, immediately updates on non-tail tool completion, and triggers 1 re-render on plan_update", () => {
    let rawSnapshot: JsonObject = {
      thread: {
        id: "t1",
        turns: [
          {
            id: "turn-1",
            status: "inProgress",
            items: [
              {
                id: "u1",
                type: "userMessage",
                content: [{ type: "text", text: "Run checks and finish" }],
              },
              {
                id: "tool-a",
                type: "dynamicToolCall",
                tool: "run_command",
                arguments: { command: "pnpm test" },
                status: "inProgress",
              },
              {
                id: "tool-b",
                type: "dynamicToolCall",
                tool: "read_file",
                status: "completed",
                success: true,
              },
              {
                id: "reason-1",
                type: "reasoning",
                text: "Checking output",
                status: "inProgress",
              },
              {
                id: "msg-1",
                type: "agentMessage",
                text: "Initial",
                status: "inProgress",
              },
            ],
          },
        ],
      },
    };
    const readingWindow = makeEmptyReadingWindow(
      rawSnapshot.thread as unknown as Observation["thread"],
    );
    const library = { projects: {}, threads: {} };

    let memoRenderCount = 0;
    let lastMemoProps: Record<string, unknown> | null = null;

    const projectAndCheckMemo = (snapshot: JsonObject) => {
      const rawThread = snapshot.thread as unknown as Observation["thread"];
      // 模拟 host-snapshot.ts: 经过阅读窗口包装后仍保留原始 structuralRevision。
      const projectedThread = projectReadingWindow(rawThread, readingWindow, "fresh");
      const owner: Data = {
        id: "p1",
        root: "/workspace/demo",
        summariesLoaded: true,
        summariesFreshness: "fresh",
        summaries: [{ id: "t1", name: "Build sidebar", updatedAt: 1700000000 }],
        state: {
          connected: true,
          threads: { t1: projectedThread },
          interactions: {},
        },
      };
      const [row] = conversationCatalog([owner], library, { projectId: "p1", threadId: "t1" });
      // 仅传递标量 props 穿过 SidebarTaskRow -> MemoTaskItem 边界。
      const scalarProps = {
        id: row.summary.id,
        title: row.title,
        running: row.running,
        attention: row.attention,
        failed: row.failed,
        stageKind: row.stageKind,
        stageStepDone: row.stageStepDone,
        stageStepTotal: row.stageStepTotal,
        stageToolCategory: row.stageToolCategory,
        stageErrorCode: row.stageErrorCode,
      };
      if (!shallowEqual(lastMemoProps, scalarProps)) {
        memoRenderCount += 1;
        lastMemoProps = scalarProps;
      }
      return { row, projectedThread };
    };

    // Initial mount: tool-a (command) is running.
    const initial = projectAndCheckMemo(rawSnapshot);
    expect(initial.row.stageKind).toBe("tool");
    expect(initial.row.stageToolCategory).toBe("command");
    expect(initial.projectedThread.structuralRevision).toBe(
      threadStructuralRevision(rawSnapshot.thread as JsonObject),
    );
    const scansAfterInit = conversationStageScanCount();
    const rendersAfterInit = memoRenderCount;
    expect(scansAfterInit).toBe(1);
    expect(rendersAfterInit).toBe(1);

    // 30 streaming text & reasoning deltas (both textAppend and text-only value patches).
    for (let i = 1; i <= 30; i += 1) {
      rawSnapshot =
        i % 2 === 1
          ? applyConversationPatch(rawSnapshot, {
              turns: [{ id: "turn-1", items: [{ id: "msg-1", textAppend: ` chunk-${i}` }] }],
            })
          : applyConversationPatch(rawSnapshot, {
              turns: [
                {
                  id: "turn-1",
                  items: [
                    {
                      id: "reason-1",
                      value: {
                        id: "reason-1",
                        type: "reasoning",
                        text: `Checking output step ${i}`,
                        status: "inProgress",
                      },
                    },
                  ],
                },
              ],
            });
      const step = projectAndCheckMemo(rawSnapshot);
      expect(step.row.stageKind).toBe("tool");
      expect(step.row.stageToolCategory).toBe("command");
    }
    expect(conversationStageScanCount()).toBe(scansAfterInit);
    expect(memoRenderCount).toBe(rendersAfterInit);

    // Non-tail tool A completes inside [A running, B completed, reasoning, text].
    rawSnapshot = applyConversationPatch(rawSnapshot, {
      turns: [
        {
          id: "turn-1",
          items: [
            {
              id: "tool-a",
              value: {
                id: "tool-a",
                type: "commandExecution",
                tool: "shell",
                command: "pnpm test",
                status: "completed",
                success: true,
              },
            },
          ],
        },
      ],
    });
    const afterNonTail = projectAndCheckMemo(rawSnapshot);
    expect(afterNonTail.row.stageKind).toBe("working");
    expect(afterNonTail.row.stageToolCategory).toBeUndefined();
    expect(conversationStageScanCount()).toBe(scansAfterInit + 1);
    expect(memoRenderCount).toBe(rendersAfterInit + 1);

    // plan_update item arrives -> transitions to plan 2/3 with exactly 1 re-render.
    const planItem = {
      id: "plan-1",
      type: "dynamicToolCall",
      tool: "plan_update",
      status: "completed",
      success: true,
      arguments: {
        steps: [
          { id: "s1", text: "Inspect", status: "completed" },
          { id: "s2", text: "Implement", status: "inProgress" },
          { id: "s3", text: "Verify", status: "pending" },
        ],
      },
    };
    rawSnapshot = applyConversationPatch(rawSnapshot, {
      turns: [
        {
          id: "turn-1",
          order: ["u1", "tool-a", "tool-b", "reason-1", "msg-1", "plan-1"],
          items: [{ id: "plan-1", value: planItem }],
        },
      ],
    });
    const afterPlan = projectAndCheckMemo(rawSnapshot);
    expect(afterPlan.row.stageKind).toBe("plan");
    expect(afterPlan.row.stageStepDone).toBe(2);
    expect(afterPlan.row.stageStepTotal).toBe(3);
    expect(memoRenderCount).toBe(rendersAfterInit + 2);

    // Localized rendering in zh-CN and en.
    expect(
      renderLocalizedTaskItem("zh-CN", {
        stageKind: "plan",
        stageStepDone: 2,
        stageStepTotal: 3,
      }),
    ).toContain("计划 2/3");
    expect(
      renderLocalizedTaskItem("en", {
        stageKind: "plan",
        stageStepDone: 2,
        stageStepTotal: 3,
      }),
    ).toContain("Plan 2/3");
  });

  it("emits generic needsYou for background summaries (N5), distinguishes live approval/question, formats failed error codes, and keeps idle rows single-line", () => {
    const bgNeedsYou = projectConversationStage(
      { id: "p1", state: { connected: true, interactions: {} } },
      "t-bg",
      { kind: "needsYou", message: "userState.conversation.needsYou" },
      undefined,
    );
    expect(bgNeedsYou).toEqual({ stageKind: "needsYou" });
    expect(
      renderLocalizedTaskItem("zh-CN", { running: false, attention: true, stageKind: "needsYou" }),
    ).toContain("需要处理");
    expect(
      renderLocalizedTaskItem("en", { running: false, attention: true, stageKind: "needsYou" }),
    ).toContain("Needs attention");

    const liveApproval = projectConversationStage(
      {
        id: "p1",
        state: {
          connected: true,
          interactions: {
            "t-app": { revision: 1, data: [{ status: "pending", kind: "approval" }] },
          },
        },
      },
      "t-app",
      { kind: "needsYou", message: "userState.conversation.needsYou" },
      { id: "t-app", turns: [] },
    );
    expect(liveApproval).toEqual({ stageKind: "approval" });
    expect(
      renderLocalizedTaskItem("zh-CN", { running: false, attention: true, stageKind: "approval" }),
    ).toContain("等待审批");
    expect(
      renderLocalizedTaskItem("en", { running: false, attention: true, stageKind: "approval" }),
    ).toContain("Waiting for approval");

    const liveQuestion = projectConversationStage(
      {
        id: "p1",
        state: {
          connected: true,
          interactions: {
            "t-q": { revision: 1, data: [{ status: "pending", kind: "question" }] },
          },
        },
      },
      "t-q",
      { kind: "needsYou", message: "userState.conversation.needsYou" },
      { id: "t-q", turns: [] },
    );
    expect(liveQuestion).toEqual({ stageKind: "question" });
    expect(
      renderLocalizedTaskItem("en", { running: false, attention: true, stageKind: "question" }),
    ).toContain("Waiting for answer");

    const failedStage = projectConversationStage(
      { id: "p1", state: { connected: true, interactions: {} } },
      "t-fail",
      { kind: "failed", message: "userState.conversation.failed" },
      {
        id: "t-fail",
        turns: [{ id: "turn-1", status: "failed", error: { code: "TIMEOUT" } }],
      },
    );
    expect(failedStage).toEqual({ stageKind: "failed", stageErrorCode: "TIMEOUT" });
    const failedHtmlEn = renderLocalizedTaskItem("en", {
      running: false,
      failed: true,
      stageKind: "failed",
      stageErrorCode: "TIMEOUT",
    });
    expect(failedHtmlEn).toContain('data-state="idle"');
    expect(failedHtmlEn).not.toContain('data-status="failed"');
    expect(failedHtmlEn).toContain(catalogs.en["errors.TIMEOUT"]);

    const idleStage = projectConversationStage(
      { id: "p1", state: { connected: true, interactions: {} } },
      "t-idle",
      { kind: "idle", message: "userState.conversation.idle" },
      { id: "t-idle", turns: [] },
    );
    expect(idleStage).toEqual({ stageKind: "none" });
    expect(renderLocalizedTaskItem("en", { running: false, stageKind: "none" })).not.toContain(
      'data-testid="task-stage-subtext"',
    );
  });
});
