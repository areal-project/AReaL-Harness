import { mount, Scroll, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import type { WorkbenchHost } from "../app-shell/contracts";
import { KeyedStore } from "../features/chat/chatFormat";
import type { LoadState } from "../features/chat/decisions";
import { groupTurnExecutionItems, toolEvent } from "../features/chat/projection";
import { ToolEventCard, type ToolEventStores } from "../features/chat/ToolEventCard";
import { TurnExecutionGroup } from "../features/chat/TurnExecutionGroup";
import type { TimelineItem, TurnFileSummary } from "../features/chat/types";
import type { ExistingThreadWorkflow } from "../features/chat/workflows";
import { ReviewPane, type ReviewTurnSummary } from "../features/diff/Review";
import { createDeterministicTestAdapter } from "../transports/localHostTransport";

const mode = signal<
  "toolcards" | "changes" | "changesEmpty" | "changesManyEmpty" | "changesProbeFailure"
>("toolcards");

const deferredHistoryItem: TimelineItem = {
  id: "t-read-history",
  type: "historyDeferred",
  originalType: "dynamicToolCall",
  text: "",
  preview: {
    id: "t-read-history",
    type: "dynamicToolCall",
    text: "",
    tool: "read_history",
    status: "completed",
    success: true,
    durationMs: 35,
    arguments: { query: "last 12 turns" },
  },
};

const groupItems: TimelineItem[] = [
  {
    id: "t-grp-read",
    type: "dynamicToolCall",
    text: "",
    tool: "fs_read",
    status: "completed",
    success: true,
    durationMs: 18,
    arguments: { path: "clients/nsh/features/chat/ToolEventCard.tsx" },
    contentItems: [{ type: "text", text: "Lines 450-540 loaded (91 lines)." }],
  },
  {
    id: "t-grp-search",
    type: "dynamicToolCall",
    text: "",
    tool: "search_files",
    status: "completed",
    success: true,
    durationMs: 42,
    arguments: { pattern: "Deferred" },
    contentItems: [{ type: "text", text: "0 matches remaining." }],
  },
  {
    id: "t-grp-cmd-ok",
    type: "dynamicToolCall",
    text: "",
    tool: "run_command",
    status: "completed",
    success: true,
    durationMs: 1840,
    arguments: { command: "npm --prefix clients/nsh run lint" },
    contentItems: [
      {
        type: "text",
        text: JSON.stringify({
          state: "exited",
          commandStatus: "succeeded",
          exitCode: 0,
          stdout: "NSH style: 197 files, 0 errors\n",
        }),
      },
    ],
  },
  {
    id: "t-grp-cmd-fail",
    type: "dynamicToolCall",
    text: "",
    tool: "run_command",
    status: "completed",
    success: false,
    durationMs: 2410,
    arguments: { command: "tsc --noEmit" },
    contentItems: [
      {
        type: "text",
        text: JSON.stringify({
          state: "exited",
          commandStatus: "failed",
          exitCode: 1,
          stderr: "error TS2339: Property does not exist\n",
        }),
      },
    ],
  },
];

const runningToolItem: TimelineItem = {
  id: "t-running",
  type: "dynamicToolCall",
  text: "",
  tool: "run_command",
  status: "running",
  arguments: { command: "nsh test --target macos --headless" },
};

const executionGroup = groupTurnExecutionItems(groupItems)[0];

const workflow: ExistingThreadWorkflow = {
  actions: () => ({
    body: async (_turnId: string, item: TimelineItem): Promise<TimelineItem> => ({
      id: item.id,
      type: "dynamicToolCall",
      text: "",
      tool: "read_history",
      status: "completed",
      success: true,
      durationMs: 35,
      arguments: { query: "last 12 turns" },
      contentItems: [{ type: "text", text: '{"turnsLoaded": 12, "truncated": false}' }],
    }),
    files: async (): Promise<TurnFileSummary> => ({
      state: "available",
      files: [],
      base: "base",
      head: "head",
      notice: "",
      partial: false,
    }),
  }),
  loadDetail: async <T,>(
    fn: (actions: NonNullable<ReturnType<ExistingThreadWorkflow["actions"]>>) => Promise<T>,
    publish: (state: LoadState<T>) => void,
  ) => {
    publish({ kind: "loading" });
    try {
      const actions = workflow.actions();
      if (!actions) throw Error("No actions");
      const value = await fn(actions);
      publish({ kind: "ready", value });
    } catch (error) {
      publish({
        kind: "error",
        code: "LOAD_FAILED",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },
} as unknown as ExistingThreadWorkflow;

const toolStores: ToolEventStores = {
  expandedTools: new KeyedStore<boolean>(),
  toolDetails: new KeyedStore<LoadState<TimelineItem>>(),
  toolDiffs: new KeyedStore<LoadState<TurnFileSummary>>(),
  rawRecords: new KeyedStore<boolean>(),
};
const expandedGroups = new KeyedStore<boolean>();

const TEN_TURNS: ReviewTurnSummary[] = [
  { id: "turn-10", number: 10, prompt: "Polish ToolEventCard & remove Deferred badge", fileCount: 2, additions: 28, deletions: 46, hasChanges: true },
  { id: "turn-9", number: 9, prompt: "Add visual regression test for collapsed tool rows", fileCount: 1, additions: 34, deletions: 4, hasChanges: true },
  { id: "turn-8", number: 8, prompt: "Explain why ReviewPane stacks 3 rows", fileCount: 0, hasChanges: false },
  { id: "turn-7", number: 7, prompt: "Replace flat Turn strip with single scope selector", fileCount: 3, additions: 79, deletions: 71, hasChanges: true },
  { id: "turn-6", number: 6, prompt: "Check Alma Changes panel behavior", fileCount: 0, hasChanges: false },
  { id: "turn-5", number: 5, prompt: "Fix TurnFileSummaryCard jump target", fileCount: 1, additions: 11, deletions: 5, hasChanges: true },
  { id: "turn-4", number: 4, prompt: "Humanize read_history tool verb label", fileCount: 1, additions: 6, deletions: 1, hasChanges: true },
  { id: "turn-3", number: 3, prompt: "3", fileCount: 0, hasChanges: false },
  { id: "turn-2", number: 2, prompt: "2", fileCount: 0, hasChanges: false },
  { id: "turn-1", number: 1, prompt: "1", fileCount: 0, hasChanges: false },
];

const MANY_EMPTY_COMMAND_TURNS: ReviewTurnSummary[] = Array.from({ length: 24 }, (_, idx) => {
  const num = 24 - idx;
  return {
    id: `cmd-turn-${num}`,
    number: num,
    prompt: `git status #${num}`,
  };
});

const PROBE_FAILURE_TURNS: ReviewTurnSummary[] = [
  { id: "confirmed-turn", number: 2, prompt: "Confirmed edit turn" },
  { id: "flaky-turn", number: 1, prompt: "Transient lookup failure turn" },
];

function createReviewHost(emptyWorkingTree: boolean): WorkbenchHost {
  const hunk = {
    oldStart: 455,
    oldLines: 1,
    newStart: 455,
    newLines: 1,
    lines: [
      { kind: "del", text: "  ...l2CardStyle(scheme, { expanded })" },
      { kind: "add", text: "  ...(expanded ? l2CardStyle(scheme, { expanded: true }) : {})" },
    ],
  };
  return {
    ...createDeterministicTestAdapter(),
    async command<T>() {
      return { applied: true, head: "head-1" } as T;
    },
    async request<T>(_method: string, fields?: Record<string, unknown>) {
      const request = fields?.request as {
        operation: string;
        scope?: string;
        turnId?: string;
      };
      if (request.operation === "gitState") {
        return {
          root: "/repo",
          branch: "feat/nsh-ux",
          head: "abcdef1234",
          token: "git-token-1",
          staged: emptyWorkingTree ? [] : ["clients/nsh/features/chat/chatFormat.ts"],
          unstaged: emptyWorkingTree
            ? []
            : [
                "clients/nsh/features/chat/ToolEventCard.tsx",
                "clients/nsh/features/chat/TurnExecutionGroup.tsx",
                "clients/nsh/features/diff/Review.tsx",
              ],
          remotes: ["origin"],
        } as T;
      }
      if (request.turnId) {
        return {
          token: `tok-${request.turnId}`,
          root: "/repo",
          head: "abcdef1234",
          base: "base",
          turnId: request.turnId,
          files: [
            {
              path: "clients/nsh/features/diff/Review.tsx",
              additions: 52,
              deletions: 68,
              hunks: [hunk],
            },
            {
              path: "clients/nsh/features/chat/ToolEventCard.tsx",
              additions: 27,
              deletions: 3,
              hunks: [hunk],
            },
          ],
        } as T;
      }
      if (emptyWorkingTree) {
        return {
          token: `tok-empty-${request.scope}`,
          root: "/repo",
          head: "abcdef1234",
          base: "base",
          scope: request.scope,
          files: [],
        } as T;
      }
      return {
        token: `tok-${request.scope}`,
        root: "/repo",
        head: "abcdef1234",
        base: "base",
        scope: request.scope,
        files:
          request.scope === "staged"
            ? [
                {
                  path: "clients/nsh/features/chat/chatFormat.ts",
                  additions: 6,
                  deletions: 1,
                  hunks: [hunk],
                },
              ]
            : [
                {
                  path: "clients/nsh/features/chat/ToolEventCard.tsx",
                  additions: 28,
                  deletions: 46,
                  hunks: [hunk],
                },
                {
                  path: "clients/nsh/features/chat/TurnExecutionGroup.tsx",
                  additions: 13,
                  deletions: 22,
                  hunks: [hunk],
                },
                {
                  path: "clients/nsh/features/diff/Review.tsx",
                  additions: 43,
                  deletions: 19,
                  hunks: [hunk],
                },
              ],
      } as T;
    },
  };
}

const activeReviewHost = createReviewHost(false);
const emptyReviewHost = createReviewHost(true);

function createManyEmptyCommandHost(): WorkbenchHost {
  return {
    ...createDeterministicTestAdapter(),
    async command<T>() {
      return { applied: true, head: "head-1" } as T;
    },
    async request<T>(_method: string, fields?: Record<string, unknown>) {
      const request = fields?.request as {
        operation: string;
        scope?: string;
        turnId?: string;
      };
      if (request.operation === "gitState") {
        return {
          root: "/repo",
          branch: "feat/nsh-ux",
          head: "abcdef1234",
          token: "git-token-empty",
          staged: [],
          unstaged: [],
          remotes: ["origin"],
        } as T;
      }
      if (request.turnId) {
        return {
          token: `tok-${request.turnId}`,
          root: "/repo",
          head: "abcdef1234",
          base: "base",
          turnId: request.turnId,
          files: [],
        } as T;
      }
      return {
        token: `tok-empty-${request.scope}`,
        root: "/repo",
        head: "abcdef1234",
        base: "base",
        scope: request.scope,
        files: [],
      } as T;
    },
  };
}

function createProbeFailureHost(): WorkbenchHost {
  let flakyAttempts = 0;
  const hunk = {
    oldStart: 10,
    oldLines: 0,
    newStart: 10,
    newLines: 1,
    lines: [{ kind: "add" as const, text: "+ recovered turn diff" }],
  };
  return {
    ...createDeterministicTestAdapter(),
    async command<T>() {
      return { applied: true, head: "head-1" } as T;
    },
    async request<T>(_method: string, fields?: Record<string, unknown>) {
      const request = fields?.request as {
        operation: string;
        scope?: string;
        turnId?: string;
      };
      if (request.operation === "gitState") {
        return {
          root: "/repo",
          branch: "feat/nsh-ux",
          head: "abcdef1234",
          token: "git-token-flaky",
          staged: [],
          unstaged: ["clients/nsh/features/diff/Review.tsx"],
          remotes: ["origin"],
        } as T;
      }
      if (request.turnId === "flaky-turn") {
        flakyAttempts += 1;
        if (flakyAttempts === 1) {
          throw new Error("Stale review");
        }
        return {
          token: "tok-flaky-recovered",
          root: "/repo",
          head: "abcdef1234",
          base: "base",
          turnId: "flaky-turn",
          files: [
            {
              path: "clients/nsh/features/diff/Review.tsx",
              additions: 12,
              deletions: 3,
              hunks: [hunk],
            },
          ],
        } as T;
      }
      if (request.turnId === "confirmed-turn") {
        return {
          token: "tok-confirmed-turn",
          root: "/repo",
          head: "abcdef1234",
          base: "base",
          turnId: "confirmed-turn",
          files: [
            {
              path: "clients/nsh/features/diff/Review.tsx",
              additions: 5,
              deletions: 1,
              hunks: [hunk],
            },
          ],
        } as T;
      }
      return {
        token: `tok-${request.scope}`,
        root: "/repo",
        head: "abcdef1234",
        base: "base",
        scope: request.scope,
        files: [
          {
            path: "clients/nsh/features/diff/Review.tsx",
            additions: 5,
            deletions: 1,
            hunks: [hunk],
          },
        ],
      } as T;
    },
  };
}

const manyEmptyCommandHost = createManyEmptyCommandHost();
const probeFailureHost = createProbeFailureHost();

mount(() => (
  <Window id="main" title="NSH UX 1A + 3A Probe">
    <View class="flex-1 bg-background">
      <View class="flex-row items-center gap-2 px-3 py-2 border-b border-border">
        <Button
          size="xs"
          variant={mode() === "toolcards" ? "secondary" : "ghost"}
          testID="probe.scene.toolcards"
          onPress={() => mode.set("toolcards")}
        >
          Tool Cards (1A)
        </Button>
        <Button
          size="xs"
          variant={mode() === "changes" ? "secondary" : "ghost"}
          testID="probe.scene.changes"
          onPress={() => mode.set("changes")}
        >
          Changes (3A)
        </Button>
        <Button
          size="xs"
          variant={mode() === "changesEmpty" ? "secondary" : "ghost"}
          testID="probe.scene.changesEmpty"
          onPress={() => mode.set("changesEmpty")}
        >
          Changes Empty (3A)
        </Button>
        <Button
          size="xs"
          variant={mode() === "changesManyEmpty" ? "secondary" : "ghost"}
          testID="probe.scene.changesManyEmpty"
          onPress={() => mode.set("changesManyEmpty")}
        >
          24 Empty Cmd Turns
        </Button>
        <Button
          size="xs"
          variant={mode() === "changesProbeFailure" ? "secondary" : "ghost"}
          testID="probe.scene.changesProbeFailure"
          onPress={() => mode.set("changesProbeFailure")}
        >
          Probe Failure
        </Button>
      </View>

      {() => {
        const current = mode();
        if (current === "toolcards") {
          return (
            <Scroll class="flex-1">
              <View class="p-4 gap-3 max-w-[720px]">
                <Text class="text-xs font-semibold text-muted-foreground">
                  Single deferred read_history call
                </Text>
                <ToolEventCard
                  turnId="turn-1"
                  tool={toolEvent(deferredHistoryItem)}
                  workflow={workflow}
                  stores={toolStores}
                />

                <Text class="text-xs font-semibold text-muted-foreground">
                  Consecutive tool group
                </Text>
                {executionGroup ? (
                  <TurnExecutionGroup
                    turnId="turn-2"
                    group={executionGroup}
                    workflow={workflow}
                    expandedGroups={expandedGroups}
                    toolStores={toolStores}
                  />
                ) : null}

                <Text class="text-xs font-semibold text-muted-foreground">
                  Running tool call
                </Text>
                <ToolEventCard
                  turnId="turn-3"
                  tool={toolEvent(runningToolItem)}
                  workflow={workflow}
                  stores={toolStores}
                />
              </View>
            </Scroll>
          );
        }

        const sceneHost =
          current === "changesEmpty"
            ? emptyReviewHost
            : current === "changesManyEmpty"
              ? manyEmptyCommandHost
              : current === "changesProbeFailure"
                ? probeFailureHost
                : activeReviewHost;
        const sceneTurns =
          current === "changesEmpty"
            ? TEN_TURNS.filter((t) => !t.hasChanges)
            : current === "changesManyEmpty"
              ? MANY_EMPTY_COMMAND_TURNS
              : current === "changesProbeFailure"
                ? PROBE_FAILURE_TURNS
                : TEN_TURNS;

        return (
          <View class="flex-1">
            <ReviewPane
              host={sceneHost}
              project={{
                projectId: "p-ux",
                alias: { projectId: "p-ux", sourceId: "src-1" },
                name: "AReaL-Harness",
                workspace: "/repo",
              }}
              target={{ projectId: "p-ux", threadId: "t-ux" }}
              turns={sceneTurns}
              close={() => {}}
            />
          </View>
        );
      }}
    </View>
  </Window>
));
