import {
  modelTrajectory,
  selectionQuote,
  turnIndex,
  turnUsage,
  type ChatTurn,
} from "./advancedProjection";
import type { AdvancedSnapshot, AdvancedTranscript } from "./advancedController";
import type { WorkbenchFeedbackDraft } from "../../../client-ts/generated/host-protocol";

export const fixtureFeedback: WorkbenchFeedbackDraft = {
  id: "11111111-1111-4111-8111-111111111111",
  projectId: "alias",
  threadId: "thread",
  turnId: "turn",
  itemId: "answer",
  rating: "up",
  reason: "The example works.",
  analysis: "",
  state: "draft",
  createdAt: 10,
  contextSha256: "a".repeat(64),
  submissionUnknown: false,
};
export const fixtureTurn: ChatTurn = {
  id: "turn",
  status: "completed",
  durationMs: 2480,
  configuration: { revision: 3, model: { providerId: "fixture", modelId: "example" } },
  usage: { inputTokens: 240, cachedInputTokens: 100, outputTokens: 120 },
  generation: {
    durationMs: 2000,
    outputTokens: 120,
    measuredRequests: 1,
    unmeasuredRequests: 0,
    usageRequests: 1,
    missingUsageRequests: 0,
  },
  trace: {
    activities: [
      {
        id: "request",
        kind: "modelRequest",
        label: "Model request",
        status: "completed",
        afterItemId: "question",
        durationMs: 2000,
      },
    ],
  },
  items: [
    {
      id: "question",
      type: "userMessage",
      text: "Read the guide",
      content: [{ type: "text", text: "Read the guide" }],
    },
    { id: "thought", type: "reasoning", text: "", summary: ["Checking the setup instructions."] },
    {
      id: "tool",
      type: "dynamicToolCall",
      tool: "read_file",
      callId: "read",
      text: "",
      arguments: { path: "README.md" },
      execution: { durationMs: 120, outcome: "completed" },
      contentItems: [{ type: "text", text: "Run the tests." }],
    },
    { id: "answer", type: "agentMessage", text: "Run the tests.\nThen open the preview." },
  ],
};
export const fixtureTranscript: AdvancedTranscript = {
  configuration: fixtureTurn.configuration!,
  writable: true,
  turns: [
    {
      ...fixtureTurn,
      id: "previous",
      inheritedFrom: "source",
      items: [{ type: "userMessage", id: "initial", text: "Explore the repo" }],
    },
    fixtureTurn,
  ],
  rows: [
    { turnId: "previous", key: "chat.turn/previous/initial" },
    { turnId: "turn", key: "chat.turn/turn/question" },
  ],
};
const selection = {
  sourceSessionId: "thread",
  sourceRowId: "chat.turn/turn/answer",
  text: fixtureTurn.items[3].text,
  startUtf16: 0,
  endUtf16: 14,
};
const snapshot: AdvancedSnapshot = {
  editableItemId: "question",
  editDisabled: true,
  edit: {
    itemId: "question",
    expectedTurnId: "turn",
    expectedConfigRevision: 3,
    text: "Read the updated guide",
  },
  optimisticText: "Read the updated guide",
  editedTurnId: undefined,
  operations: [
    {
      lane: "editMessage",
      kind: "editMessage",
      state: "unknown",
      requestId: "22222222-2222-4222-8222-222222222222",
    },
  ],
  references: [],
  history: undefined,
  handoff: undefined,
  forkable: ["turn"],
  forkError: undefined,
  feedback: [
    {
      turnId: "turn",
      itemId: "answer",
      draft: fixtureFeedback,
      rating: "up",
      reason: fixtureFeedback.reason,
    },
  ],
  availability: {
    enabled: true,
    connected: true,
    opted_in: true,
    installation: null,
    account: null,
    destination: null,
  },
  reads: {},
  session: undefined,
  usage: fixtureTranscript.turns.map((t) => ({ turnId: t.id, usage: turnUsage(t) })),
  trajectoryTurns: new Set<string>(),
  trajectory: { turnId: "turn", data: [] },
  rail: turnIndex(fixtureTranscript.turns, fixtureTranscript.rows),
  active: "turn",
  quote: selectionQuote(selection, "composer"),
};
export const advancedFixtures = {
  snapshot,
  trajectory: modelTrajectory(fixtureTurn),
  side: selectionQuote(selection, "side"),
};
