import { sessionActions } from "../../features/chat/actions";
import type { ChatHostAdapter, Interaction, Review, TimelineTurn } from "../../features/chat/types";

// 合法 1x1 蓝色 PNG base64（原生 <Image> 离线无网稳定解码），精确计算字节长度（70 B）。
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const VALID_PNG_BYTES =
  (VALID_PNG_BASE64.length / 4) * 3 -
  (VALID_PNG_BASE64.endsWith("==") ? 2 : VALID_PNG_BASE64.endsWith("=") ? 1 : 0);

const BLOB_IMG_URI = "areal://blob/" + "1".repeat(64);
const BLOB_MEDIA_URI = "areal://blob/" + "2".repeat(64);
const BLOB_ERR_URI = "areal://blob/" + "3".repeat(64);
const DIGEST_A = "a".repeat(64);

export const RICH_OWNER = {
  connectionId: "conn-rich-1",
  gatewayGeneration: "gw-rich-1",
  subscriptionId: "sub-rich-1",
  projectId: "proj-areal",
  serviceGeneration: "svc-rich-1",
  threadId: "thread-rich-1",
  sequence: 1,
};

export const DECISION_OWNER = {
  connectionId: "conn-dec-1",
  gatewayGeneration: "gw-dec-1",
  subscriptionId: "sub-dec-1",
  projectId: "proj-areal",
  serviceGeneration: "svc-dec-1",
  threadId: "thread-dec-1",
  sequence: 1,
};

export function createRichChatFixture(options?: {
  failDeferredBody?: boolean;
  unavailableFiles?: boolean;
  onCopy?: (text: string) => void;
}) {
  const calls: string[] = [];
  const turns: TimelineTurn[] = [
    {
      id: "turn-history-1",
      status: "completed",
      durationMs: 1420,
      usage: { inputTokens: 1240, cachedInputTokens: 640, outputTokens: 320 },
      items: [
        {
          id: "u-0",
          type: "userMessage",
          text: "",
          content: [
            {
              type: "text",
              text: "Inspect the chat stream layout, verify stdout/stderr ordering, and show changed files with inline diffs.",
            },
            {
              type: "image",
              name: "layout-spec.png",
              uri: BLOB_IMG_URI,
              mimeType: "image/png",
              sizeBytes: VALID_PNG_BYTES,
            },
          ],
        },
        {
          id: "r-1",
          type: "reasoning",
          text: "",
          summary: [
            "Checking rows.ts projection boundaries and Stage A contracts before rendering native cards.",
            "Ensuring 1,500-turn virtualization keeps stable row references.",
          ],
        },
        {
          id: "t-read-1",
          type: "dynamicToolCall",
          text: "",
          tool: "fs_read",
          status: "completed",
          success: true,
          durationMs: 38,
          arguments: { path: "clients/nsh/features/chat/projection.ts" },
          contentItems: [
            { type: "inputText", text: "export function projectItem(item, turnId) { ... }" },
          ],
        },
        {
          id: "t-search-1",
          type: "dynamicToolCall",
          text: "",
          tool: "search_files",
          status: "completed",
          success: true,
          durationMs: 64,
          arguments: { query: "DecisionController", path: "clients/nsh/features/chat" },
          contentItems: [
            { type: "inputText", text: "decisions.ts:127: export class DecisionController" },
          ],
        },
        {
          id: "t-edit-1",
          type: "dynamicToolCall",
          text: "",
          tool: "fs_write",
          status: "completed",
          success: true,
          durationMs: 92,
          arguments: { path: "clients/nsh/features/chat/Transcript.tsx" },
          contentItems: [
            {
              type: "inputText",
              text: JSON.stringify({
                path: "workspace://repo/clients/nsh/features/chat/Transcript.tsx",
                size: 4210,
              }),
            },
          ],
        },
        {
          id: "t-cmd-1",
          type: "dynamicToolCall",
          text: "",
          tool: "run_command",
          status: "completed",
          success: true,
          durationMs: 840,
          arguments: { argv: ["node", "verification/chat-stream-wire.mjs"], cwd: "clients/nsh" },
          contentItems: [
            {
              type: "inputText",
              text: JSON.stringify({
                processId: "proc-1",
                state: "running",
                stdout: "Connecting to isolated Host…\n",
                stderr: "warn: debug fixture mode\n",
                nextCursor: "c1",
              }),
            },
          ],
        },
        {
          id: "t-cmd-read-1",
          type: "dynamicToolCall",
          text: "",
          tool: "read_process",
          status: "completed",
          success: true,
          arguments: { processId: "proc-1" },
          contentItems: [
            {
              type: "inputText",
              text: JSON.stringify({
                processId: "proc-1",
                state: "exited",
                stdout: "30 schema validated, INVALID_PARAMS=0 COMMAND_FAILED=0\n",
                exitCode: 0,
                truncated: true,
              }),
            },
          ],
        },
        {
          id: "t-plan-1",
          type: "dynamicToolCall",
          text: "",
          tool: "plan_update",
          status: "completed",
          success: true,
          arguments: {
            steps: [
              { title: "Wire ToolEventCard & CommandDetailsView", status: "completed" },
              { title: "Render TurnFileSummaryCard & inline DiffView", status: "completed" },
              { title: "Verify Light & Dark 2x Retina screenshots", status: "inProgress" },
            ],
          },
        },
        {
          id: "t-sub-1",
          type: "dynamicToolCall",
          text: "",
          tool: "agent_spawn",
          status: "completed",
          success: true,
          durationMs: 510,
          arguments: {
            role: "Visual QA Checker",
            task: "Inspect Light and Dark native captures for contrast and truncation",
          },
          contentItems: [{ type: "inputText", text: "All checks passed with zero overlap." }],
        },
        {
          id: "a-1",
          type: "agentMessage",
          text: "I wired the native **ToolEventCard**, **TurnExecutionGroup**, **CommandDetailsView**, and **TurnFileSummaryCard** directly to Stage A projections and verified stdout/stderr ordering.",
        },
      ],
    },
    {
      id: "turn-deferred-2",
      status: "completed",
      durationMs: 2850,
      usage: { inputTokens: 2150, outputTokens: 480 },
      trace: {
        activities: [
          {
            id: "act-m1",
            kind: "model",
            status: "failed",
            logicalId: "req-1",
            error: "rate_limited",
          },
          {
            id: "act-w1",
            kind: "retryWait",
            status: "completed",
            logicalId: "req-1",
            retryDelayMs: 600,
          },
          {
            id: "act-m2",
            kind: "model",
            status: "completed",
            logicalId: "req-1",
          },
          {
            id: "act-c1",
            kind: "compaction",
            status: "completed",
          },
        ],
      },
      items: [
        {
          id: "u-2",
          type: "userMessage",
          text: "",
          content: [
            {
              type: "text",
              text: "Also verify deferred history detail loading and generated media preview.",
            },
            {
              type: "file",
              name: "broken-blob.txt",
              uri: BLOB_ERR_URI,
              mimeType: "text/plain",
              sizeBytes: 120,
            },
          ],
        },
        {
          id: "t-def-1",
          type: "historyDeferred",
          originalType: "dynamicToolCall",
          text: "",
          cursor: "frag-1",
          version: "v1",
          totalBytes: 256,
          preview: {
            id: "t-def-1",
            type: "dynamicToolCall",
            text: "",
            tool: "run_command",
            status: "completed",
            arguments: { argv: ["git", "status", "--short"] },
            detailsOmitted: true,
          },
        },
        {
          id: "m-1",
          type: "agentMedia",
          text: "",
          modality: "image",
          media: {
            name: "rendered-preview.png",
            uri: BLOB_MEDIA_URI,
            mimeType: "image/png",
            sizeBytes: VALID_PNG_BYTES,
          },
        },
        {
          id: "a-2",
          type: "agentMessage",
          text: "Deferred history fragments and artifact previews are wired through `workflow.loadDetail` with explicit loading and error recovery.",
        },
      ],
    },
    {
      id: "turn-failed-3",
      status: "failed",
      durationMs: 410,
      error: {
        message: "Container runtime scope reached maximum concurrent tool quota.",
        outcome: { code: "RUNTIME_SCOPE_EXHAUSTED" },
      },
      items: [
        {
          id: "u-3",
          type: "userMessage",
          text: "Run an extra diagnostic probe after completion.",
        },
      ],
    },
  ];

  const transcriptFileDiff = {
    path: "clients/nsh/features/chat/Transcript.tsx",
    additions: 3,
    deletions: 1,
    hunks: [
      {
        oldStart: 910,
        oldLines: 2,
        newStart: 910,
        newLines: 4,
        lines: [
          { kind: "context", text: "const view = r.view;", oldLine: 910, newLine: 910 },
          { kind: "del", text: "return <Text>{r.text}</Text>;", oldLine: 911, newLine: null },
          { kind: "add", text: "if (view.kind === 'dynamicToolCall') {", oldLine: null, newLine: 911 },
          { kind: "add", text: "  return <ToolEventCard tool={view.tool} ... />;", oldLine: null, newLine: 912 },
          { kind: "add", text: "}", oldLine: null, newLine: 913 },
        ],
      },
    ],
  };

  const decisionFileDiff = {
    path: "clients/nsh/features/chat/DecisionCards.tsx",
    additions: 3,
    deletions: 0,
    hunks: [
      {
        oldStart: 1,
        oldLines: 0,
        newStart: 1,
        newLines: 3,
        lines: [
          { kind: "add", text: "export function DecisionCards(props: DecisionCardsProps) {", oldLine: null, newLine: 1 },
          { kind: "add", text: "  const decisions = props.workflow.decisions;", oldLine: null, newLine: 2 },
          { kind: "add", text: "}", oldLine: null, newLine: 3 },
        ],
      },
    ],
  };

  const buildDiffPayload = (turnId: string, itemId: string | null) => ({
    threadId: RICH_OWNER.threadId,
    turnId,
    itemId,
    partial: false,
    diff: options?.unavailableFiles
      ? {
          state: "unavailable",
          notice: "Git baseline snapshot expired for this historical turn.",
          head: "",
          base: "",
          files: [],
        }
      : {
          state: "available",
          notice: "",
          base: "c3baf717",
          head: "working-tree",
          // 与真实 Host review.rs 对齐：按 itemId 限定单工具 Diff，整轮（itemId=null）返回全部文件。
          files:
            itemId === "t-edit-1"
              ? [transcriptFileDiff]
              : [transcriptFileDiff, decisionFileDiff],
        },
  });

  const fullDeferredItem = {
    sourceThreadId: RICH_OWNER.threadId,
    sourceTurnId: "turn-deferred-2",
    sourceItemId: "t-def-1",
    item: {
      id: "t-def-1",
      type: "dynamicToolCall",
      text: "",
      tool: "run_command",
      status: "completed",
      success: true,
      durationMs: 115,
      arguments: { argv: ["git", "status", "--short"], cwd: "clients/nsh" },
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify({
            stdout: "M features/chat/Transcript.tsx\nA features/chat/DecisionCards.tsx\n",
            stderr: "",
            exitCode: 0,
          }),
        },
      ],
    },
  };
  const deferredRaw = JSON.stringify(fullDeferredItem);
  const deferredBytes = new TextEncoder().encode(deferredRaw).length;
  turns[1].items[1].totalBytes = deferredBytes;

  const adapter: ChatHostAdapter = {
    openThread: async () => ({
      identity: RICH_OWNER,
      access: { kind: "live" },
      writable: true,
      snapshot: {
        thread: {
          id: RICH_OWNER.threadId,
          turns,
          desktop: {
            configuration: {
              revision: 1,
              model: { providerId: "openai", modelId: "gpt-5.4" },
              options: { permissionPreset: "ask" },
            },
          },
        },
        history: { view: "own", complete: true },
      },
    }),
    actions: (identity) =>
      sessionActions(
        identity,
        async <T,>(method: string, params: Record<string, unknown>) => {
          calls.push(method);
          if (method === "review.read") {
            const turnId = String(params.turnId ?? "turn-history-1");
            const itemId = params.itemId == null ? null : String(params.itemId);
            const payload = buildDiffPayload(turnId, itemId);
            const json = JSON.stringify(payload);
            const totalBytes = new TextEncoder().encode(json).length;
            return {
              projectId: identity.projectId,
              threadId: identity.threadId,
              turnId: payload.turnId,
              itemId: payload.itemId,
              connectionId: identity.connectionId,
              gatewayGeneration: identity.gatewayGeneration,
              serviceGeneration: identity.serviceGeneration,
              artifacts: [],
              review: { offset: 0, totalBytes, chunk: json, encoding: "json-utf8" },
              nextCursor: null,
            } as T;
          }
          if (method === "session.history") {
            if (options?.failDeferredBody) {
              throw Object.assign(new Error("History snapshot rotated"), { code: "TARGET_CHANGED" });
            }
            return {
              ...identity,
              view: "conversation",
              page: {
                snapshotId: "snap-frag-1",
                complete: true,
                nextCursor: null,
                data: [
                  {
                    sourceThreadId: identity.threadId,
                    sourceTurnId: "turn-deferred-2",
                    sourceItemId: "t-def-1",
                    fragment: {
                      version: "v1",
                      text: deferredRaw,
                      offsetUtf8: 0,
                      nextOffsetUtf8: deferredBytes,
                      totalBytes: deferredBytes,
                    },
                  },
                ],
              },
            } as T;
          }
          if (method === "attachment.read") {
            if (params.uri === BLOB_ERR_URI) {
              throw Object.assign(new Error("Blob not found in local store"), { code: "NOT_FOUND" });
            }
            return {
              projectId: identity.projectId,
              serviceGeneration: identity.serviceGeneration,
              threadId: identity.threadId,
              uri: String(params.uri),
              mimeType: "image/png",
              offset: 0,
              totalBytes: VALID_PNG_BYTES,
              nextOffset: null,
              base64: VALID_PNG_BASE64,
            } as T;
          }
          if (method === "artifact.read") {
            if (params.uri === BLOB_ERR_URI) {
              throw Object.assign(new Error("Blob not found in local store"), { code: "NOT_FOUND" });
            }
            return {
              connectionId: identity.connectionId,
              gatewayGeneration: identity.gatewayGeneration,
              subscriptionId: identity.subscriptionId,
              projectId: identity.projectId,
              serviceGeneration: identity.serviceGeneration,
              threadId: identity.threadId,
              sourceThreadId: String(params.sourceThreadId ?? identity.threadId),
              turnId: String(params.turnId ?? "turn-deferred-2"),
              itemId: String(params.itemId ?? "m-1"),
              uri: String(params.uri),
              mimeType: "image/png",
              sequence: identity.sequence,
              view: "conversation",
              offset: 0,
              totalBytes: VALID_PNG_BYTES,
              nextOffset: null,
              base64: VALID_PNG_BASE64,
              raster: { mime: "image/png", width: 1, height: 1 },
            } as T;
          }
          throw Object.assign(new Error(`Unexpected read ${method}`), { code: "UNSUPPORTED" });
        },
        async () => {
          throw new Error("Read-only fixture");
        },
      ),
    sendTurn: async () => ({ outcome: "accepted" }),
    checkCommandReceipt: async () => ({ outcome: "accepted" }),
    onSessionEvent: () => () => {},
  };

  return {
    adapter,
    calls,
    clipboardWriter: async (text: string) => {
      options?.onCopy?.(text);
      return "written" as const;
    },
  };
}

export function createDecisionFixture(options?: {
  rememberAllowed?: boolean;
  initialSelectQuestion?: boolean;
  submitMode?: "accept" | "unknown" | "reject";
  receiptOutcome?: "unknown" | "accepted" | "rejected";
}) {
  const rememberAllowed = options?.rememberAllowed ?? true;
  const submitMode = options?.submitMode ?? "accept";
  const receiptOutcome = options?.receiptOutcome ?? "unknown";
  let reviewSeq = 0;
  let lastCommandId = "";

  const approvalReview: Review = {
    turnId: "turn-dec-1",
    interactionId: "req-approve-1",
    kind: "approval",
    reviewToken: "rev-tok-1",
    argumentsDigest: DIGEST_A,
    body: {
      tool: "run_command",
      reason: "Execute verification suite against isolated loopback Host",
      effectiveArguments: {
        argv: ["pnpm", "--dir", "clients/nsh", "test:wire", "--isolated"],
        cwd: "/workspace/AReaL-Harness",
      },
      effectivePermissions: {
        rememberAllowed,
        reviewFallback: "timeout",
      },
    },
  };

  const questionReview: Review = {
    turnId: "turn-dec-1",
    interactionId: "req-question-2",
    kind: "syncQuestion",
    reviewToken: "rev-tok-2",
    argumentsDigest: null,
    body: {
      questions: [
        {
          id: "q-scope",
          title: "Which target should receive the release patch?",
          options: ["macOS arm64 desktop", "Linux headless CI", "All desktop targets"],
          allowFreeText: false,
        },
        {
          id: "q-notes",
          title: "Include a rollout note or pick a preset",
          options: ["Standard staged rollout", "Canary only"],
          allowFreeText: true,
        },
      ],
    },
  };

  const interactions: Interaction[] = options?.initialSelectQuestion
    ? [
        { turnId: "turn-dec-1", requestId: "req-question-2", status: "pending", kind: "question" },
        {
          turnId: "turn-dec-1",
          requestId: "req-approve-1",
          status: "pending",
          kind: "approval",
          tool: "run_command",
          argumentsDigest: DIGEST_A,
          effectivePermissions: { rememberAllowed, reviewFallback: "timeout" },
        },
      ]
    : [
        {
          turnId: "turn-dec-1",
          requestId: "req-approve-1",
          status: "pending",
          kind: "approval",
          tool: "run_command",
          argumentsDigest: DIGEST_A,
          effectivePermissions: { rememberAllowed, reviewFallback: "timeout" },
        },
        { turnId: "turn-dec-1", requestId: "req-question-2", status: "pending", kind: "question" },
      ];

  const adapter: ChatHostAdapter = {
    openThread: async () => ({
      identity: DECISION_OWNER,
      access: { kind: "live" },
      writable: true,
      snapshot: {
        thread: {
          id: DECISION_OWNER.threadId,
          turns: [
            {
              id: "turn-dec-1",
              status: "inProgress",
              items: [
                {
                  id: "u-dec-1",
                  type: "userMessage",
                  text: "Run the isolated verification suite and prepare the rollout configuration.",
                },
                {
                  id: "a-dec-1",
                  type: "agentMessage",
                  text: "I have two pending decisions ready below before proceeding with execution.",
                },
              ],
            },
          ],
          desktop: {
            configuration: {
              revision: 1,
              model: { providerId: "openai", modelId: "gpt-5.4" },
              options: { permissionPreset: "ask" },
            },
            interactions,
          },
        },
        history: { view: "own", complete: true },
      },
    }),
    actions: (identity) =>
      sessionActions(
        identity,
        async <T,>(method: string, params: Record<string, unknown>) => {
          if (method === "attention.read") {
            const target =
              params.interactionId === "req-question-2" ? questionReview : approvalReview;
            const bodyJson = JSON.stringify(target.body);
            const totalBytes = new TextEncoder().encode(bodyJson).length;
            return {
              projectId: identity.projectId,
              serviceGeneration: identity.serviceGeneration,
              threadId: identity.threadId,
              turnId: target.turnId,
              interactionId: target.interactionId,
              kind: target.kind,
              status: "pending",
              expiresAt: null,
              argumentsDigest: target.argumentsDigest,
              review: {
                encoding: "json-utf8",
                offset: 0,
                totalBytes,
                chunk: bodyJson,
              },
              complete: true,
              nextCursor: null,
              reviewToken: `${target.reviewToken}-${++reviewSeq}`,
              ...(target.body.tool ? { tool: target.body.tool } : {}),
              ...(target.body.effectiveArguments !== undefined
                ? { effectiveArguments: target.body.effectiveArguments }
                : {}),
              ...(target.body.effectivePermissions !== undefined
                ? { effectivePermissions: target.body.effectivePermissions }
                : {}),
              ...(target.body.questions !== undefined ? { questions: target.body.questions } : {}),
            } as T;
          }
          if (method === "command.read") {
            const cmdId = String(params.commandId ?? "");
            return {
              commandId: cmdId || lastCommandId,
              method: "interaction.respond",
              target: {
                threadId: identity.threadId,
                turnId: "turn-dec-1",
                interactionId: "req-approve-1",
              },
              admissionState: receiptOutcome,
              submissionUnknown: receiptOutcome === "unknown",
            } as T;
          }
          throw new Error(`Unexpected read ${method}`);
        },
        async <T,>(method: string, params: Record<string, unknown>) => {
          if (method === "interaction.respond") {
            lastCommandId = String(params.commandId ?? "");
            if (submitMode === "unknown") {
              throw Object.assign(new Error("Transport closed while awaiting receipt"), {
                submissionUnknown: true,
              });
            }
            if (submitMode === "reject") {
              throw Object.assign(new Error("Policy rejected request"), {
                code: "POLICY_DENIED",
                submissionUnknown: false,
              });
            }
            return {
              commandId: lastCommandId,
              admissionState: "accepted",
              submissionUnknown: false,
            } as T;
          }
          throw new Error(`Unexpected write ${method}`);
        },
      ),
    sendTurn: async () => ({ outcome: "accepted" }),
    checkCommandReceipt: async () => ({ outcome: "accepted" }),
    onSessionEvent: () => () => {},
  };

  return { adapter };
}
