import { View, mount, signal } from "nsh";
import { Button } from "nsh-longbridge";
import { Window } from "nsh/desktop";
import { ChatFeature } from "../features/chat/ChatFeature";
import { sessionActions } from "../features/chat/actions";
import type {
  ChatHostAdapter,
  Interaction,
  Review,
  TimelineItem,
  TimelineTurn,
} from "../features/chat/types";
import { WINDOW_BACKDROP } from "../ui-kit/design";

const OWNER = {
  connectionId: "conn-r1-1",
  gatewayGeneration: "gw-r1-1",
  subscriptionId: "sub-r1-1",
  projectId: "proj-r1",
  serviceGeneration: "svc-r1-1",
  threadId: "thread-r1",
  sequence: 1,
};

const DIGEST_B = "b".repeat(64);

function makeDeferredRecord(id: string, tool: string, previewObs: Record<string, unknown>, fullObs: Record<string, unknown>, argv?: string[]) {
  const fullEntry = {
    sourceThreadId: OWNER.threadId,
    sourceTurnId: "turn-r1",
    sourceItemId: id,
    item: {
      id,
      type: "dynamicToolCall",
      text: "",
      tool,
      status: "completed",
      success: true,
      arguments: argv ? { argv, cwd: "clients/nsh" } : { processId: "proc-r1" },
      contentItems: [{ type: "inputText", text: JSON.stringify(fullObs) }],
    },
  };
  const raw = JSON.stringify(fullEntry);
  const totalBytes = new TextEncoder().encode(raw).length;
  return {
    raw,
    totalBytes,
    item: {
      id,
      type: "historyDeferred",
      originalType: "dynamicToolCall",
      text: "",
      cursor: `cur-${id}`,
      version: "v1",
      totalBytes,
      preview: {
        id,
        type: "dynamicToolCall",
        text: "",
        tool,
        status: "completed",
        arguments: argv ? { argv, cwd: "clients/nsh" } : { processId: "proc-r1" },
        contentItems: [{ type: "inputText", text: JSON.stringify(previewObs) }],
      },
    },
  };
}

const mergedStart = makeDeferredRecord(
  "cmd-def-start",
  "run_command",
  { processId: "proc-r1", state: "running" },
  { processId: "proc-r1", state: "running", stdout: "chunk-one\n", nextCursor: "p1" },
  ["echo", "hello world"],
);
const mergedRead = makeDeferredRecord(
  "cmd-def-read",
  "read_process",
  { processId: "proc-r1", state: "exited", exitCode: 7 },
  { processId: "proc-r1", state: "exited", stderr: "chunk-two-err\n", exitCode: 7 },
);

const grpDeferredCmd = makeDeferredRecord(
  "grp-t3",
  "run_command",
  { processId: "proc-grp3", state: "exited", exitCode: 0 },
  { processId: "proc-grp3", state: "exited", stdout: "grp3-auto-body-output\n", exitCode: 0 },
  ["echo", "needle-unique-target-c"],
);

const deferredUserRaw = JSON.stringify({
  sourceThreadId: OWNER.threadId,
  sourceTurnId: "turn-r1",
  sourceItemId: "u-def-1",
  item: {
    id: "u-def-1",
    type: "userMessage",
    text: "Loaded full archived user message body",
  },
});
const deferredUserBytes = new TextEncoder().encode(deferredUserRaw).length;

let procPhase = 0;

function buildTurns(): TimelineTurn[] {
  const procItems: TimelineItem[] = [
    {
      id: "cmd-still-running",
      type: "dynamicToolCall",
      text: "",
      tool: "run_command",
      status: "completed",
      success: true,
      arguments: { argv: ["tail", "-f", "service.log"] },
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify({
            processId: "proc-live",
            commandStatus: "running",
            state: "running",
            stdout: "listening on 127.0.0.1\n",
          }),
        },
      ],
    },
  ];
  if (procPhase === 1) {
    // 在途 read_process（inProgress、无 contentItems、仅 execution.outcome），不得把运行中进程误标为 Done
    procItems.push({
      id: "cmd-live-read",
      type: "dynamicToolCall",
      text: "",
      tool: "read_process",
      status: "inProgress",
      arguments: { processId: "proc-live" },
      contentItems: [],
      execution: { outcome: "inProgress" },
    });
  } else if (procPhase >= 2) {
    procItems.push({
      id: "cmd-live-read",
      type: "dynamicToolCall",
      text: "",
      tool: "read_process",
      status: "completed",
      success: true,
      arguments: { processId: "proc-live" },
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify({
            processId: "proc-live",
            commandStatus: "succeeded",
            state: "exited",
            exitCode: 0,
            stdout: "service exited cleanly\n",
          }),
        },
      ],
    });
  }

  return [
    {
      id: "turn-r1",
      status: "completed",
      items: [
        // P2-2: 非工具延期消息（可加载 + 超限 4 MiB）
        {
          id: "u-def-1",
          type: "historyDeferred",
          originalType: "userMessage",
          text: "",
          cursor: "cur-u-def-1",
          version: "v1",
          totalBytes: deferredUserBytes,
        },
        {
          id: "a-def-over",
          type: "historyDeferred",
          originalType: "agentMessage",
          text: "",
          cursor: "cur-a-over",
          version: "v1",
          totalBytes: 5 * 1024 * 1024,
        },
        // P2-1: 同折叠工具组内 3 条均包含同一搜索词（普通读取 / 已完成编辑 / 延期命令）
        {
          id: "grp-t1",
          type: "dynamicToolCall",
          text: "",
          tool: "fs_read",
          status: "completed",
          success: true,
          arguments: { path: "src/needle-unique-target-a.ts" },
          contentItems: [{ type: "inputText", text: "ok-grp-1" }],
        },
        {
          id: "grp-t2",
          type: "dynamicToolCall",
          text: "",
          tool: "fs_write",
          status: "completed",
          success: true,
          arguments: { path: "src/needle-unique-target-b.ts" },
          contentItems: [{ type: "inputText", text: "ok-grp-2" }],
        },
        grpDeferredCmd.item,
        // 分隔消息，让后续工具各自独立呈现
        {
          id: "a-sep-1",
          type: "agentMessage",
          text: "Checking running process and deferred merged command.",
        },
        // P1-3: running -> 在途 read_process -> 最终退出
        ...procItems,
        {
          id: "a-sep-2",
          type: "agentMessage",
          text: "Merged deferred command below.",
        },
        // P1-2: 历史延期合并命令（启动项 + read_process 均为 historyDeferred）
        mergedStart.item,
        mergedRead.item,
      ],
    },
  ];
}

let receiptFail = true;
let reviewSeq = 0;

const browserApproval: Review = {
  turnId: "turn-r1",
  interactionId: "int-browser",
  kind: "approval",
  reviewToken: "tok-b",
  argumentsDigest: DIGEST_B,
  body: {
    tool: "browser_v1",
    effectiveArguments: {
      plan: {
        url: "https://portal.example.test/login",
        origin: "https://portal.example.test",
        operation: "steps",
        steps: [
          {
            action: { kind: "fill", value: "qa@example.com" },
            target: { role: "textbox", name: "Email", ref: "ref-42" },
          },
        ],
      },
    },
    effectivePermissions: { rememberAllowed: false },
  },
};

const protoQuestions: Review = {
  turnId: "turn-r1",
  interactionId: "int-proto",
  kind: "syncQuestion",
  reviewToken: "tok-q",
  argumentsDigest: null,
  body: {
    questions: [
      { id: "constructor", title: "Pick constructor value", options: ["alpha", "beta"], allowFreeText: false },
      { id: "toString", title: "Enter toString note", options: ["preset"], allowFreeText: true },
      { id: "__proto__", title: "Confirm proto choice", options: ["safe-opt"], allowFreeText: false },
    ],
  },
};

const interactions: Interaction[] = [
  {
    turnId: "turn-r1",
    requestId: "int-browser",
    status: "pending",
    kind: "approval",
    tool: "browser_v1",
    argumentsDigest: DIGEST_B,
  },
  {
    turnId: "turn-r1",
    requestId: "int-proto",
    status: "pending",
    kind: "question",
  },
];

const adapter: ChatHostAdapter = {
  openThread: async () => ({
    identity: OWNER,
    access: { kind: "live" },
    writable: true,
    snapshot: {
      thread: {
        id: OWNER.threadId,
        turns: buildTurns(),
        desktop: { interactions },
      },
      history: { view: "own", complete: true },
    },
  }),
  actions: (identity) =>
    sessionActions(
      identity,
      async <T,>(method: string, params: Record<string, unknown>) => {
        if (method === "review.read") {
          const itemId = params.itemId == null ? null : String(params.itemId);
          const payload = {
            threadId: identity.threadId,
            turnId: String(params.turnId ?? "turn-r1"),
            itemId,
            partial: false,
            diff: {
              state: "available",
              notice: "",
              base: "base-r1",
              head: "head-r1",
              files: [
                {
                  path: "src/needle-unique-target-b.ts",
                  additions: 1,
                  deletions: 0,
                  hunks: [
                    {
                      oldStart: 1,
                      oldLines: 0,
                      newStart: 1,
                      newLines: 1,
                      lines: [{ kind: "add", text: "export const grp2AutoDiff = true;" }],
                    },
                  ],
                },
              ],
            },
          };
          const json = JSON.stringify(payload);
          return {
            projectId: identity.projectId,
            threadId: identity.threadId,
            turnId: payload.turnId,
            itemId: payload.itemId,
            connectionId: identity.connectionId,
            gatewayGeneration: identity.gatewayGeneration,
            serviceGeneration: identity.serviceGeneration,
            artifacts: [],
            review: {
              offset: 0,
              totalBytes: new TextEncoder().encode(json).length,
              chunk: json,
              encoding: "json-utf8",
            },
            nextCursor: null,
          } as T;
        }
        if (method === "session.history") {
          const cursor = String(params.cursor ?? "");
          const entry =
            cursor === "cur-cmd-def-start"
              ? { id: "cmd-def-start", raw: mergedStart.raw, totalBytes: mergedStart.totalBytes }
              : cursor === "cur-cmd-def-read"
                ? { id: "cmd-def-read", raw: mergedRead.raw, totalBytes: mergedRead.totalBytes }
                : cursor === "cur-grp-t3"
                  ? {
                      id: "grp-t3",
                      raw: grpDeferredCmd.raw,
                      totalBytes: grpDeferredCmd.totalBytes,
                    }
                  : { id: "u-def-1", raw: deferredUserRaw, totalBytes: deferredUserBytes };
          return {
            ...identity,
            view: "conversation",
            page: {
              snapshotId: "snap-r1",
              complete: true,
              nextCursor: null,
              data: [
                {
                  sourceThreadId: identity.threadId,
                  sourceTurnId: "turn-r1",
                  sourceItemId: entry.id,
                  fragment: {
                    version: "v1",
                    text: entry.raw,
                    offsetUtf8: 0,
                    nextOffsetUtf8: entry.totalBytes,
                    totalBytes: entry.totalBytes,
                  },
                },
              ],
            },
          } as T;
        }
        if (method === "attention.read") {
          const target =
            params.interactionId === "int-proto" ? protoQuestions : browserApproval;
          const bodyJson = JSON.stringify(target.body);
          return {
            ...identity,
            ...target,
            reviewToken: `${target.reviewToken}-${++reviewSeq}`,
            status: "pending",
            complete: true,
            review: {
              encoding: "json-utf8",
              offset: 0,
              totalBytes: new TextEncoder().encode(bodyJson).length,
              chunk: bodyJson,
            },
            ...target.body,
          } as T;
        }
        if (method === "command.read") {
          if (receiptFail) {
            receiptFail = false;
            throw Object.assign(new Error("Gateway temporarily unreachable"), {
              code: "RECEIPT_TIMEOUT",
            });
          }
          return {
            commandId: String(params.commandId ?? ""),
            method: "interaction.respond",
            target: {
              threadId: identity.threadId,
              turnId: "turn-r1",
              interactionId: "int-browser",
            },
            admissionState: "accepted",
            submissionUnknown: false,
          } as T;
        }
        throw new Error(`Unexpected read ${method}`);
      },
      async <T,>(method: string, params: Record<string, unknown>) => {
        if (method === "interaction.respond") {
          if (params.interactionId === "int-browser") {
            throw Object.assign(new Error("Socket lost before receipt"), {
              submissionUnknown: true,
            });
          }
          return { admissionState: "accepted", submissionUnknown: false } as T;
        }
        throw new Error(`Unexpected write ${method}`);
      },
    ),
  sendTurn: async () => ({ outcome: "accepted" }),
  checkCommandReceipt: async () => ({ outcome: "accepted" }),
  onSessionEvent: () => () => {},
};

const mounted = signal(true);
const findOpen = signal(false);
const findStepSignal = signal<{ direction: "next" | "prev"; seq: number }>({
  direction: "next",
  seq: 0,
});

mount(() => (
  <Window id="main" title="R1 Fix Verification Probe" backdrop={WINDOW_BACKDROP} defaultSize={{ width: 1100, height: 840 }}>
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", gap: 6, padding: 6 }}>
        <Button size="xs" variant="outline" testID="probe.remount" onPress={() => {
          mounted.set(false);
          queueMicrotask(() => mounted.set(true));
        }}>
          Remount thread
        </Button>
        <Button size="xs" variant="outline" testID="probe.nextProcPhase" onPress={() => {
          procPhase += 1;
          mounted.set(false);
          queueMicrotask(() => mounted.set(true));
        }}>
          Next proc phase
        </Button>
        <Button size="xs" variant="outline" testID="probe.openFind" onPress={() => findOpen.set(true)}>
          Open find
        </Button>
        <Button size="xs" variant="outline" testID="probe.findNext" onPress={() => {
          const cur = findStepSignal();
          findStepSignal.set({ direction: "next", seq: cur.seq + 1 });
        }}>
          Find next
        </Button>
      </View>
      {() =>
        mounted() ? (
          <ChatFeature
            demo={false}
            findOpen={findOpen()}
            findStepSignal={findStepSignal()}
            onFindClose={() => findOpen.set(false)}
            adapter={adapter}
            projectId={OWNER.projectId}
            threadId={OWNER.threadId}
            capabilities={{
              canSend: true,
              canInterrupt: true,
              canApprove: true,
              canLoadHistory: true,
              canCheckReceipt: true,
            }}
          />
        ) : null
      }
    </View>
  </Window>
));
