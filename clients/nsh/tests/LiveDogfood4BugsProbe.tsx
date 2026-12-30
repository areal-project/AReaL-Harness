import { host, mount, signal, Text, View } from "nsh";
import { Button } from "nsh-longbridge";
import { AppShell } from "../app-shell/AppShell";
import { DraftComposerView } from "../features/chat/DraftComposerView";
import type { ReceiptCheckResult, ShellHostAdapter } from "../features/chat/types";
import { TerminalPane, type TerminalChannelLike } from "../features/terminal/TerminalPane";
import { WindowFocusGuard } from "../shared/focusGuard";
import { uiLocale } from "../shared/i18n";
import type { HostNotice } from "../transports/nativeDesktop";
import { createProductionAdapter } from "./visual/ProductionMatrixApp";

function readScene(): string {
  return String(host.params?.scene ?? "draft-slash");
}

function DraftSlashScene() {
  const skillRequests = signal<string[]>([]);
  const mockHost: ShellHostAdapter = {
    ...createProductionAdapter("chat"),
    connectionIdentity: () => ({ connectionId: "conn-draft-slash", generation: "gen-1" }),
    authority: () => ({
      hostId: "host-draft",
      principal: "local",
      nativeDesktop: true,
      capabilities: {
        canSend: true,
        canLoadHistory: true,
        canCheckReceipt: true,
        canTerminal: true,
        canRestartHostWhenIdle: false,
        readMethods: ["manage.read", "plugins.read", "desktop.command"],
        writeMethods: [],
      },
    }),
    composerModels: async () => ({
      projectId: "proj-draft",
      serviceGeneration: "svc-1",
      gatewayGeneration: "gw-1",
      grantRevision: 1,
      models: [
        {
          providerId: "anthropic",
          providerName: "Anthropic",
          modelId: "claude-sonnet-4",
          displayName: "Claude Sonnet 4",
          available: true,
          isDefault: true,
        },
      ],
      profiles: [{ id: "default", revision: "rev-1", name: "Default" }],
      defaultProfile: { id: "default", revision: "rev-1" },
      lastAcceptedModel: null,
      features: {
        conversation: true,
        promptPrediction: false,
        ordinaryTurnSubmit: true,
        idleQueueSteer: false,
        editLastMessage: false,
        permissionPresets: true,
        permissionFullAccess: true,
        forkPreview: false,
        sideExecutableV2: false,
        sidePreview: false,
        sideWorkspaceRead: false,
        goals: true,
        tasks: false,
        processes: true,
        executions: false,
      },
    }),
    workbenchRead: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
      if (method === "manage.read" && params?.operation === "skills") {
        skillRequests.set([...skillRequests(), JSON.stringify(params)]);
        const threadId = params.threadId;
        const agentProfile = params.agentProfile as { id?: string; revision?: string } | undefined;
        // 严格模拟 Core `areal/skill/list` (`core/app-server/src/desktop.rs:671-681`) 契约。
        if (!threadId && (!agentProfile?.id || !agentProfile?.revision)) {
          throw new Error("provide threadId or agentProfile");
        }
        return {
          data: [
            {
              id: "skill-deploy-check",
              revision: "rev-skill-1",
              name: "deploy-check",
              description: "Verify deployment readiness",
              source: "project",
              available: true,
            },
          ],
        } as T;
      }
      if (method === "plugins.read") {
        return { data: [], errors: [] } as T;
      }
      return { entries: [], truncated: false } as T;
    },
  };

  return (
    <View class="flex-1 bg-background p-4">
      <Text testID="probe.skillRequests">{() => skillRequests().join(" | ")}</Text>
      <DraftComposerView
        host={mockHost}
        project={{ projectId: "proj-draft", serviceGeneration: "svc-1" }}
        projectName="AReaL-Harness"
        sourceRoot="/tmp/areal-draft"
        projectThreads={[]}
        onCreated={() => true}
      />
    </View>
  );
}

function TerminalFocusAndWriteErrorScene() {
  const focusGuard = new WindowFocusGuard("main", {
    isAppActive: () => true,
    keyWindowId: () => "main",
  });
  focusGuard.setActiveThread("proj-term:thread-term");
  // 模拟用户刚在 composer 输入后点击打开终端的场景。
  focusGuard.setFirstResponder("composer");

  const open = signal(false);
  const narrow = signal(false);
  const writeCount = signal(0);
  const resizeCount = signal(0);
  const terminateCount = signal(0);
  const responderLabel = signal(focusGuard.getFirstResponder());

  const makeChannel = (): TerminalChannelLike => {
    let seq = 0;
    return {
      async call(operation, rawParams) {
        const params = JSON.parse(rawParams) as Record<string, unknown>;
        if (operation === "processSubmission") {
          return JSON.stringify({ confirmed: true, result: { closed: true, cleanupConfirmed: true } });
        }
        if (operation === "processStart") {
          return JSON.stringify({ leaseId: "lease-1", streamGeneration: "gen-1" });
        }
        if (operation === "processRead") {
          seq += 1;
          if (seq === 1) {
            return JSON.stringify({
              streamGeneration: "gen-1",
              seq: 1,
              byteCursor: 2,
              dataBase64: btoa("$ "),
              gap: false,
              truncated: false,
              closed: false,
              exitCode: null,
            });
          }
          await new Promise((resolve) => setTimeout(resolve, 60));
          return JSON.stringify({
            streamGeneration: "gen-1",
            seq,
            byteCursor: 2,
            dataBase64: "",
            gap: false,
            truncated: false,
            closed: false,
            exitCode: null,
          });
        }
        if (operation === "processSubscribe") {
          return JSON.stringify({ accepted: false });
        }
        if (operation === "processWrite") {
          writeCount.set(writeCount() + 1);
          const decoded = atob(String(params.dataBase64 ?? ""));
          if (decoded.includes("!")) {
            throw new Error("PTY write EPIPE");
          }
          return JSON.stringify({ accepted: true });
        }
        if (operation === "processResize") {
          resizeCount.set(resizeCount() + 1);
          return JSON.stringify({ accepted: true });
        }
        if (operation === "processTerminate") {
          terminateCount.set(terminateCount() + 1);
          return JSON.stringify({ accepted: true });
        }
        return JSON.stringify({});
      },
      close() {},
    };
  };

  return (
    <View class="flex-1 bg-background p-3 gap-2">
      <View class="flex-row gap-2 items-center">
        <Button
          testID="probe.openTerminal"
          onPress={() => {
            if (!focusGuard.isComposing()) {
              const current = focusGuard.getFirstResponder();
              if (current !== "palette" && current !== "find") {
                focusGuard.setFirstResponder("other");
              }
            }
            responderLabel.set(focusGuard.getFirstResponder());
            open.set(true);
          }}
        >
          Open Terminal
        </Button>
        <Button
          testID="probe.focusComposer"
          onPress={() => {
            focusGuard.setFirstResponder("composer");
            responderLabel.set(focusGuard.getFirstResponder());
          }}
        >
          Focus Composer
        </Button>
        <Button
          testID="probe.resizeTerminal"
          onPress={() => narrow.set(!narrow())}
        >
          Resize Terminal
        </Button>
        <Text testID="probe.responder">{() => responderLabel()}</Text>
        <Text testID="probe.writeCount">{() => String(writeCount())}</Text>
        <Text testID="probe.resizeCount">{() => String(resizeCount())}</Text>
        <Text testID="probe.terminateCount">{() => String(terminateCount())}</Text>
      </View>
      {() =>
        open() ? (
          <View class={narrow() ? "w-[640px]" : "w-full"}>
            <TerminalPane
              hostId="host-term"
              principal="local"
              projectId="proj-term"
              threadId="thread-term"
              focusGuard={focusGuard}
              connectChannel={makeChannel}
              close={() => open.set(false)}
            />
          </View>
        ) : null
      }
    </View>
  );
}

function ReceiptAndToastScene() {
  uiLocale.set("en");
  let nextReceipt: ReceiptCheckResult = {
    outcome: "accepted",
    turnId: "15650dc3-f533-4df6-8460-0123de9cca1e",
  };
  let noticeHandler: ((notice: string | HostNotice) => void) | undefined;

  const baseAdapter = createProductionAdapter("chat");
  let publish: ((event: string) => void) | undefined;
  let sequence = 1;
  const adapter: ShellHostAdapter = {
    ...baseAdapter,
    onSessionEvent(listener) {
      publish = listener;
      return () => { if (publish === listener) publish = undefined; };
    },
    sendTurn: async ({ connectionId, gatewayGeneration, subscriptionId, projectId, serviceGeneration, threadId }) => {
      // 首轮完成后才能继续测试空闲发送的拒绝和未知回执，否则后续消息会排入首轮队列。
      if (nextReceipt.outcome === "accepted" && nextReceipt.turnId) {
        const id = nextReceipt.turnId;
        publish?.(JSON.stringify({
          event: "session.updated", view: "conversation",
          identity: { connectionId, gatewayGeneration, subscriptionId, projectId, serviceGeneration, threadId, sequence: ++sequence },
          patch: {
            order: ["turn-1", "turn-2", id],
            turns: [{ id, head: { id, status: "completed" }, order: ["reply"],
              items: [{ id: "reply", value: { id: "reply", type: "agentMessage", text: "Clean send complete" } }] }],
          },
        }));
      }
      return nextReceipt;
    },
  };

  return (
    <View class="flex-1">
      <View class="flex-row gap-2 p-2 bg-background">
        <Button
          testID="probe.receipt.accepted"
          onPress={() => {
            nextReceipt = {
              outcome: "accepted",
              turnId: "15650dc3-f533-4df6-8460-0123de9cca1e",
            };
          }}
        >
          Mode Accepted
        </Button>
        <Button
          testID="probe.receipt.rejected"
          onPress={() => {
            nextReceipt = {
              outcome: "rejected",
              code: "TARGET_CHANGED",
              message: "Conversation configuration changed",
              noMutation: true,
            };
          }}
        >
          Mode Rejected
        </Button>
        <Button
          testID="probe.receipt.unknown"
          onPress={() => {
            nextReceipt = { outcome: "stillUnknown" };
          }}
        >
          Mode Unknown
        </Button>
        <Button
          testID="probe.notice.activeCompletion"
          onPress={() => {
            noticeHandler?.({
              id: "notice-active-1",
              kind: "completion",
              projectId: "proj-1",
              threadId: "thread-1",
              body: "Active thread title",
            });
          }}
        >
          Active Completion Notice
        </Button>
        <Button
          testID="probe.notice.otherFocusedCompletion"
          onPress={() => {
            noticeHandler?.({
              id: "notice-other-1",
              kind: "completion",
              projectId: "proj-1",
              threadId: "thread-2",
              body: "Background thread title",
            });
          }}
        >
          Other Focused Completion
        </Button>
        <Button
          testID="probe.notice.zhFallbackApproval"
          onPress={() => {
            noticeHandler?.({
              id: "notice-approval-1",
              kind: "approval",
              projectId: "proj-1",
              threadId: "thread-2",
              body: "打开任务查看详情",
            });
          }}
        >
          ZH Fallback Approval
        </Button>
      </View>
      <AppShell
        adapter={adapter}
        demo={false}
        registerNoticeHandler={(handler) => {
          noticeHandler = handler;
        }}
      />
    </View>
  );
}

mount(() => {
  const scene = readScene();
  if (scene === "terminal-focus-write") return <TerminalFocusAndWriteErrorScene />;
  if (scene === "receipt-and-toast") return <ReceiptAndToastScene />;
  return <DraftSlashScene />;
});
