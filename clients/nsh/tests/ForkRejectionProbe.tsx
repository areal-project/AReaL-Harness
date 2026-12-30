import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import {
  createAdvancedChat,
  type AdvancedSnapshot,
} from "../features/chat/advancedController";
import { fixtureTranscript } from "../features/chat/advancedFixtures";
import {
  ForkActionButton,
  ForkErrorNotice,
  ForkUnknownNotice,
} from "../features/chat/ForkActionAndInheritedHeader";
import { uiLocale } from "../shared/i18n";
import { createOrdinaryHostWsAdapter } from "../transports/localHostTransport";

const REASONS = [
  "MODEL_CONTEXT_INCOMPATIBLE",
  "ANCHOR_NOT_FOUND",
  "THREAD_ARCHIVED",
] as const;

type RejectionReason = (typeof REASONS)[number];

/**
 * 端到端探针：经真实 localHostTransport -> advancedRpc -> advancedController -> ForkErrorNotice
 * 回放 Host `desktop.command` 的明确拒绝信封，验证中英文具体原因展示。
 */
function ForkRejectionProbe() {
  const ready = signal(false);
  const currentReason = signal<RejectionReason>("MODEL_CONTEXT_INCOMPATIBLE");
  const snap = signal<AdvancedSnapshot | undefined>(undefined);
  let controller: ReturnType<typeof createAdvancedChat> | undefined;

  void (async () => {
    const queue: Array<string | null> = [];
    let waiter: ((value: string | null) => void) | undefined;
    const push = (frame: string | null) => {
      if (waiter) {
        const resolve = waiter;
        waiter = undefined;
        resolve(frame);
      } else {
        queue.push(frame);
      }
    };

    const connection = { connectionId: "conn-fork", gatewayGeneration: "gw-fork" };
    const host = createOrdinaryHostWsAdapter(
      () => ({
        origin: "http://127.0.0.1:1",
        websocketUrl: "ws://127.0.0.1:1/host/socket",
        hostId: "host-fork",
        generation: connection.gatewayGeneration,
        principal: "local-desktop",
        ticket: "a".repeat(64),
      }),
      async () => ({
        read: () =>
          queue.length > 0
            ? Promise.resolve(queue.shift()!)
            : new Promise((resolve) => {
                waiter = resolve;
              }),
        async close() {
          push(null);
        },
        async write(raw: string) {
          const frame = JSON.parse(raw) as {
            id: string;
            method: string;
            params?: { command?: string; request?: { requestId?: string } };
          };
          if (frame.method === "hello") {
            push(
              JSON.stringify({
                version: 1,
                id: frame.id,
                result: {
                  ...connection,
                  version: 1,
                  transport: "loopback",
                  hostId: "host-fork",
                  generation: connection.gatewayGeneration,
                  scopes: ["observe", "submit", "approve", "manage"],
                  methods: ["session.open", "shell.subscribe"],
                  writeMethods: ["desktop.command", "command.read"],
                  negotiatedCapabilities: [
                    "gui-read-v1",
                    "gui-write-v1",
                    "sessionOpenAutoV1",
                    "conversationTextAppendV1",
                  ],
                },
              }),
            );
            return;
          }
          if (frame.method === "shell.subscribe") {
            push(
              JSON.stringify({
                version: 1,
                id: frame.id,
                result: {
                  ...connection,
                  subscriptionId: "shell-fork",
                  snapshot: {
                    navigation: [{ sourceId: "source-fork", state: "available" }],
                    projects: [{ projectId: "project-fork", serviceGeneration: "svc-fork" }],
                  },
                },
              }),
            );
            return;
          }
          if (frame.method === "session.open") {
            push(
              JSON.stringify({
                version: 1,
                id: frame.id,
                result: {
                  ...connection,
                  projectId: "project-fork",
                  serviceGeneration: "svc-fork",
                  threadId: "thread-fork",
                  subscriptionId: "sub-fork",
                  sequence: 1,
                  snapshot: { thread: { id: "thread-fork" } },
                },
              }),
            );
            return;
          }
          if (frame.method === "desktop.command" && frame.params?.command === "fork") {
            const reason = currentReason();
            const requestId = frame.params.request?.requestId;
            push(
              JSON.stringify({
                version: 1,
                id: frame.id,
                error: {
                  code: "COMMAND_FAILED",
                  message: reason,
                  reason,
                  commandId: requestId,
                  submissionUnknown: false,
                  admissionState: "rejected",
                  diagnosticId: "diag-fork-reject",
                },
              }),
            );
          }
        },
      }),
    );

    await host.subscribeShell(() => {});
    const opened = await host.openThread("project-fork", "thread-fork");
    const owner = {
      identity: opened.identity,
      hostId: "host-fork",
      principal: "local-desktop",
      alias: { sourceId: "source-fork", projectId: "project-fork" },
    };
    controller = createAdvancedChat(host, owner, fixtureTranscript);
    controller.subscribe(() => {
      if (controller) snap.set(controller.snapshot());
    });
    snap.set(controller.snapshot());
    ready.set(true);
  })();

  return (
    <Window id="main" title="Fork rejection probe" defaultSize={{ width: 900, height: 640 }}>
      <View class="flex-1 flex-col gap-3 p-4">
        <View class="flex-row gap-2">
          <Button testID="probe.locale.en" onPress={() => uiLocale.set("en")}>
            EN
          </Button>
          <Button testID="probe.locale.zh" onPress={() => uiLocale.set("zh-CN")}>
            ZH
          </Button>
          {REASONS.map((reason, index) => (
            <Button
              testID={`probe.reason.${reason}`}
              onPress={() => currentReason.set(reason)}
            >
              {`Case ${index + 1}`}
            </Button>
          ))}
        </View>
        {() => {
          if (!ready() || !snap() || !controller) return null;
          const activeController = controller;
          return (
            <View class="flex-col gap-3" testID="probe.ready">
              <ForkActionButton
                turnId="turn"
                snapshot={() => snap()!}
                onFork={(turnId) => {
                  void activeController.fork(turnId);
                }}
              />
              <ForkUnknownNotice
                snapshot={() => snap()!}
                onCheckStatus={() => {
                  void activeController.check("fork");
                }}
              />
              <ForkErrorNotice
                snapshot={() => snap()!}
                onDismiss={() => activeController.dismissForkError()}
              />
            </View>
          );
        }}
      </View>
    </Window>
  );
}

mount(() => <ForkRejectionProbe />);
