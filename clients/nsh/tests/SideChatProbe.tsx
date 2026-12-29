import { hostRpcError } from "../shared/hostRpcError";
import { Storage, Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import {
  AppShell,
  createThreadPersistenceStore,
  type DraftStorageBackend,
} from "../app-shell/AppShell";
import type { WorkbenchHost } from "../app-shell/contracts";
import type {
  OpenSessionResult,
  ShellFrame,
  SideCommandParams,
} from "../features/chat/types";
import {
  createSideChatStore,
  type SideChatController,
  type SideStorageBackend,
} from "../features/side/sideController";
import { SurfaceButton } from "../ui-kit/SurfacePrimitives";

const PROJECT_ID = "proj-side-probe";
const MAIN_THREAD = "thread-main-1";
const SIDE_THREAD_1 = "thread-side-1";
const SIDE_THREAD_2 = "thread-side-2";

function createMemoryStorage(): DraftStorageBackend & SideStorageBackend {
  const map = new Map<string, string>();
  return {
    async getItem(key: string) {
      return map.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      map.set(key, value);
    },
    async removeItem(key: string) {
      map.delete(key);
    },
  };
}

function SideChatProbeApp() {
  const mainListeners = new Set<(eventJson: string) => void>();
  const disconnectListeners = new Set<() => void>();
  const watchedListeners = new Map<string, Set<(eventJson: string) => void>>();
  let mainSeq = 1;
  let sideSeq = 1;
  let connSeq = 1;
  let watchCount = 0;
  let unwatchCount = 0;
  let startCount = 0;
  let recoverCount = 0;
  let dropNextStart = false;
  let seedTwoDiscussions = false;
  let pendingRecoverThread = "";
  let pendingRecoverReqId = "";
  let sideExecutableV2 = false;
  let activeSideSubId = "";
  let activeSideThreadId = "";
  let lastWatchedThreadId = "";
  let sideController: SideChatController | null = null;
  let shellControls: {
    openSide: () => void;
    closeSide: () => void;
    openFind: () => void;
    closeFind: () => void;
    getFocusResponder: () => string;
  } | null = null;

  const statusLine = signal("ready");
  const storage = createMemoryStorage();
  const threadStore = createThreadPersistenceStore("side-probe-main", storage);
  const sideStore = createSideChatStore("side-probe-side", storage);

  const emitMainChunk = (chunk: string) => {
    mainSeq += 1;
    const payload = JSON.stringify({
      event: "session.updated",
      view: "conversation",
      identity: {
        connectionId: `conn-probe-${connSeq}`,
        gatewayGeneration: `gw-${connSeq}`,
        subscriptionId: `sub-main-${connSeq}`,
        projectId: PROJECT_ID,
        serviceGeneration: "svc-1",
        threadId: MAIN_THREAD,
        sequence: mainSeq,
      },
      patch: {
        turns: [
          {
            id: "turn-main-0",
            items: [{ id: "item-main-0", textAppend: chunk }],
          },
        ],
      },
    });
    for (const listener of mainListeners) listener(payload);
  };

  const emitSideChunk = (chunk: string) => {
    if (!activeSideSubId || !activeSideThreadId) return;
    sideSeq += 1;
    const payload = JSON.stringify({
      event: "session.updated",
      view: "conversation",
      identity: {
        connectionId: `conn-probe-${connSeq}`,
        gatewayGeneration: `gw-${connSeq}`,
        subscriptionId: activeSideSubId,
        projectId: PROJECT_ID,
        serviceGeneration: "svc-1",
        threadId: activeSideThreadId,
        sequence: sideSeq,
      },
      patch: {
        turns: [
          {
            id: `turn-${activeSideThreadId}`,
            items: [{ id: `item-${activeSideThreadId}-answer`, textAppend: chunk }],
          },
        ],
      },
    });
    const subs = watchedListeners.get(activeSideSubId);
    if (subs) {
      for (const listener of subs) listener(payload);
    }
  };

  const adapter: WorkbenchHost = {
    composerLive: owner => owner.subscriptionId === "sub-main-" + connSeq,
    authority: () => ({
      hostId: "host-probe",
      principal: "principal-probe",
      capabilities: {
        canSend: true,
        canLoadHistory: false,
        canCheckReceipt: true,
        canManage: true,
        canWatchSide: true,
        canSideRead: true,
        canSideSubmit: true,
      },
    }),
    async subscribeShell(listener) {
      const frame: ShellFrame = {
        connectionId: `conn-probe-${connSeq}`,
        gatewayGeneration: `gw-${connSeq}`,
        subscriptionId: `shell-probe-${connSeq}`,
        sequence: 1,
        snapshot: {
          projects: [
            {
              projectId: PROJECT_ID,
              serviceGeneration: "svc-1",
              summaries: {
                items: [{ id: MAIN_THREAD, name: "Main Conversation" }],
              },
            },
          ],
          navigation: [],
        },
      };
      listener(frame);
    },
    async openThread(projectId, threadId): Promise<OpenSessionResult> {
      mainSeq = 1;
      return {
        identity: {
          connectionId: `conn-probe-${connSeq}`,
          gatewayGeneration: `gw-${connSeq}`,
          subscriptionId: `sub-main-${connSeq}`,
          projectId,
          serviceGeneration: "svc-1",
          threadId,
          sequence: mainSeq,
        },
        writable: true,
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            updatedAt: 1,
            desktop: { configuration: { revision: 1 } },
            turns: [
              {
                id: "turn-main-0",
                status: "completed",
                items: [
                  { id: "item-main-0", type: "agentMessage", text: "Main baseline loaded" },
                ],
              },
            ],
          },
          history: { view: "own", complete: true },
        },
      };
    },
    async watchThread(projectId, threadId, serviceGeneration): Promise<OpenSessionResult> {
      watchCount += 1;
      sideSeq = 1;
      activeSideSubId = `sub-side-${watchCount}`;
      activeSideThreadId = threadId;
      lastWatchedThreadId = threadId;
      const isSecond = threadId === SIDE_THREAD_2;
      return {
        identity: {
          connectionId: `conn-probe-${connSeq}`,
          gatewayGeneration: `gw-${connSeq}`,
          subscriptionId: activeSideSubId,
          projectId,
          serviceGeneration: serviceGeneration ?? "svc-1",
          threadId,
          sequence: sideSeq,
        },
        writable: true,
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            updatedAt: 2,
            conversation: {
              kind: "side",
              origin: { sourceThreadId: MAIN_THREAD },
              policy: { kind: "sideReadOnlyV1", workspaceAccess: "none" },
              referenceSnapshot: { snapshotId: "snap-derived-001" },
            },
            turns: [
              {
                id: `turn-${threadId}`,
                status: "completed",
                items: [
                  // 使用真实 Core userMessage content 数组格式（绝不伪造 item.text）！
                  {
                    id: `item-${threadId}-user`,
                    type: "userMessage",
                    content: [
                      {
                        type: "text",
                        text: isSecond
                          ? "Second discussion question"
                          : "Explain derived context",
                      },
                    ],
                  },
                  {
                    id: `item-${threadId}-answer`,
                    type: "agentMessage",
                    text: isSecond ? "Second side answer" : "Side answer baseline",
                  },
                ],
              },
            ],
          },
          history: { view: "own", complete: true },
        },
      };
    },
    async unwatchThread(identity) {
      unwatchCount += 1;
      watchedListeners.delete(identity.subscriptionId);
      if (activeSideSubId === identity.subscriptionId) {
        activeSideSubId = "";
        activeSideThreadId = "";
      }
      statusLine.set(`unwatched=${unwatchCount} watched=${watchCount}`);
    },
    onWatchedSessionEvent(subscriptionId, listener) {
      let subs = watchedListeners.get(subscriptionId);
      if (!subs) {
        subs = new Set();
        watchedListeners.set(subscriptionId, subs);
      }
      subs.add(listener);
      return () => {
        subs?.delete(listener);
      };
    },
    onDisconnect(listener) {
      disconnectListeners.add(listener);
      return () => disconnectListeners.delete(listener);
    },
    async sideCapabilities() {
      return { sideExecutableV2 };
    },
    async sideCommand<T>(params: SideCommandParams): Promise<T> {
      const req = params.request;
      if (req.operation === "list") {
        const rows = [];
        if (seedTwoDiscussions) {
          rows.push(
            {
              id: SIDE_THREAD_1,
              preview: "First discussion",
              conversation: {
                kind: "side",
                origin: { sourceThreadId: MAIN_THREAD },
                policy: { kind: "sideReadOnlyV1", workspaceAccess: "none" },
                referenceSnapshot: { snapshotId: "snap-derived-001" },
              },
            },
            {
              id: SIDE_THREAD_2,
              preview: "Second discussion",
              conversation: {
                kind: "side",
                origin: { sourceThreadId: MAIN_THREAD },
                policy: { kind: "sideReadOnlyV1", workspaceAccess: "none" },
                referenceSnapshot: { snapshotId: "snap-derived-001" },
              },
            },
          );
        } else if (pendingRecoverThread) {
          rows.push({
            id: pendingRecoverThread,
            preview: "Recovered side thread",
            conversation: {
              kind: "side",
              origin: { sourceThreadId: MAIN_THREAD },
              policy: { kind: "sideReadOnlyV1", workspaceAccess: "none" },
              referenceSnapshot: { snapshotId: "snap-derived-001" },
            },
          });
        }
        return { data: rows, nextCursor: null } as T;
      }
      if (req.operation === "context") {
        return {
          snapshotId: "snap-derived-001",
          evidence: [
            {
              evidenceRef: "ev-1",
              sourceTurnId: "turn-main-0",
              sourceItemId: "item-main-0",
              sourceTurnStatus: "completed",
              text: "Frozen excerpt from main thread",
            },
          ],
          nextCursor: null,
        } as T;
      }
      if (req.operation === "start") {
        startCount += 1;
        if (startCount === 1) {
          const failure = await Storage.getItem("startFailure");
          if (failure === "hold") {
            statusLine.set("start pending");
            await new Promise<void>(() => {});
          }
          if (failure === "lost") throw Error("Disconnected");
          if (failure) throw hostRpcError("side.start", { code: failure });
        }
        pendingRecoverReqId = req.requestId;
        pendingRecoverThread = SIDE_THREAD_1;
        if (dropNextStart) {
          dropNextStart = false;
          throw Error("socket_eof_during_side_start");
        }
        return { threadId: SIDE_THREAD_1, requestId: req.requestId, turnId: `turn-${SIDE_THREAD_1}` } as T;
      }
      if (req.operation === "recover") {
        recoverCount += 1;
        if (req.requestId === pendingRecoverReqId && pendingRecoverThread) {
          return {
            confirmed: true,
            requestId: req.requestId,
            threadId: pendingRecoverThread,
            turnId: `turn-${pendingRecoverThread}`,
          } as T;
        }
        return { confirmed: false } as T;
      }
      if (req.operation === "send") {
        if (await Storage.getItem("rejectFollowUp")) {
          await Storage.removeItem("rejectFollowUp");
          throw hostRpcError("side.send", { code: "COMMAND_FAILED", commandId: req.requestId });
        }
        return { admissionState: "accepted", turnId: "turn-side-2" } as T;
      }
      throw Error(`Unexpected op: ${req.operation}`);
    },
    async sendTurn() {
      return { outcome: "accepted", turnId: "turn-main-sent" };
    },
    async checkCommandReceipt() {
      return { outcome: "accepted", turnId: "turn-main-sent" };
    },
    onSessionEvent(listener) {
      mainListeners.add(listener);
      return () => mainListeners.delete(listener);
    },
    close() {
      mainListeners.clear();
      watchedListeners.clear();
      disconnectListeners.clear();
    },
  };

  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4, padding: 4 }}>
        <Text testID="probe.status">{statusLine()}</Text>
        <SurfaceButton
          testID="probe.stream.main"
          label="Emit Main Stream"
          compact
          onPress={() => emitMainChunk(" [main-stream-ok]")}
        />
        <SurfaceButton
          testID="probe.stream.side"
          label="Emit Side Stream"
          compact
          onPress={() => emitSideChunk(" [side-stream-ok]")}
        />
        <SurfaceButton
          testID="probe.arm.drop"
          label="Arm Drop Start"
          compact
          onPress={() => {
            dropNextStart = true;
            statusLine.set("drop-armed");
          }}
        />
        <SurfaceButton
          testID="probe.seed.two"
          label="Seed Two"
          compact
          onPress={() => {
            seedTwoDiscussions = true;
            statusLine.set("seeded-two");
          }}
        />
        <SurfaceButton
          testID="probe.disconnect"
          label="Simulate Disconnect"
          compact
          onPress={() => {
            connSeq += 1;
            activeSideSubId = "";
            activeSideThreadId = "";
            watchedListeners.clear();
            for (const notify of [...disconnectListeners]) notify();
            statusLine.set(`disconnected-conn-${connSeq}`);
          }}
        />
        <SurfaceButton
          testID="probe.toggle.v2"
          label="Enable V2"
          compact
          onPress={() => {
            sideExecutableV2 = true;
            void sideController?.refreshCapabilities().then(() => {
              statusLine.set("v2-enabled");
            });
          }}
        />
        <SurfaceButton
          testID="probe.open.find"
          label="Open Find"
          compact
          onPress={() => {
            shellControls?.openFind();
            statusLine.set(`responder=${shellControls?.getFocusResponder() ?? "none"}`);
          }}
        />
        <SurfaceButton
          testID="probe.report.counts"
          label="Report Counts"
          compact
          onPress={() => {
            statusLine.set(
              `watch=${watchCount} unwatch=${unwatchCount} start=${startCount} recover=${recoverCount} lastWatch=${lastWatchedThreadId} responder=${shellControls?.getFocusResponder() ?? "none"}`,
            );
          }}
        />
      </View>
      <AppShell
        adapter={adapter}
        demo={false}
        store={threadStore}
        sideStore={sideStore}
        sideObserver={{
          onControllerReady: (ctrl) => {
            sideController = ctrl;
          },
          onShellControlsReady: (controls) => {
            shellControls = controls;
          },
        }}
      />
    </View>
  );
}

mount(() => (
  <Window id="main" title="Side Chat Probe">
    <SideChatProbeApp />
  </Window>
));
