import { mount, Text, View, signal, Storage } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { AppShell } from "../app-shell/AppShell";
import type { WorkbenchHost } from "../app-shell/contracts";
import { BrowserPane, type BrowserPaneObserver } from "../features/browser/BrowserPane";
import { Viewport, type Request } from "../features/browser/viewport";
import type {
  BrowserDesktopInput,
  BrowserRuntimeStatus,
  BrowserState,
  BrowserTarget,
} from "../../client-ts/generated/host-protocol";

const targetA: BrowserTarget = {
  projectId: "proj-a",
  serviceGeneration: "svc-1",
  threadId: "thread-a",
};
const targetB: BrowserTarget = {
  projectId: "proj-a",
  serviceGeneration: "svc-1",
  threadId: "thread-b",
};
const pageA = {
  target: targetA,
  sessionId: "sess-a",
  providerGeneration: "prov-1",
  pageId: "page-a",
};
const fenceA1 = { page: pageA, pageGeneration: 1, documentGeneration: 1, controlEpoch: 1 };
const stateAgentA: BrowserState = {
  fence: fenceA1,
  revision: 1,
  owner: "agent",
  phase: "ready",
  cleanupConfirmed: false,
};
const stateHumanA: BrowserState = {
  fence: { ...fenceA1, controlEpoch: 2 },
  revision: 2,
  owner: "human",
  phase: "ready",
  cleanupConfirmed: false,
};
const stateAgentA2: BrowserState = {
  fence: { ...fenceA1, controlEpoch: 3 },
  revision: 3,
  owner: "agent",
  phase: "ready",
  cleanupConfirmed: false,
};

const readyStatus: BrowserRuntimeStatus = {
  phase: "ready",
  canManage: false,
  digest: "d-cur",
  installedVersions: [],
  expandedBytes: 0,
  bytes: 0,
  received: 0,
  restartRequired: false,
  schedulePreflight: false,
};

const restartHostStatus: BrowserRuntimeStatus = {
  phase: "draining",
  recoveryAction: "restartHost",
  canManage: false,
  digest: "d-cur",
  installedVersions: [],
  expandedBytes: 0,
  bytes: 0,
  received: 0,
  restartRequired: true,
  schedulePreflight: false,
};

const olderHostStatus: BrowserRuntimeStatus = {
  phase: "missing",
  recoveryAction: undefined,
  canManage: true,
  digest: "d-old",
  installedVersions: [{ digest: "d-stale", version: "1.0.0", expandedBytes: 100 }],
  operationId: "op-old",
  expandedBytes: 100,
  bytes: 50,
  received: 10 * 1048576,
  restartRequired: false,
  schedulePreflight: false,
};

const olderHostInstallingStatus: BrowserRuntimeStatus = {
  phase: "installing",
  recoveryAction: undefined,
  canManage: true,
  digest: "d-old",
  installedVersions: [{ digest: "d-stale", version: "1.0.0", expandedBytes: 100 }],
  operationId: "op-old-installing",
  expandedBytes: 100,
  bytes: 50,
  received: 10 * 1048576,
  restartRequired: false,
  schedulePreflight: false,
};

/**
 * 覆盖 R1/R2 全部浏览器修复（AppShell Agent 自动打开、Worker 崩溃恢复 + 旧 Host installing 零写按钮、
 * 跨线程地址与慢请求隔离、以及真实 BrowserPane 切权前排空排队释放事件）的集成探针。
 */
export function mountBrowserR1FixesProbe() {
  const mode = signal<"agent-shell" | "crash-older" | "cross-thread" | "control-release">(
    "agent-shell",
  );
  const log = signal<string[]>([]);
  const pushLog = (entry: string) => log.update((items) => [...items, entry]);

  // === Mode 1: Production AppShell Agent Auto-Open ===
  let cold = false;
  let activated = false;
  let attempts = 0;
  let releaseActivation: (() => void) | undefined;
  let agentOpenListener: ((target: BrowserTarget, state: BrowserState) => void) | undefined;
  let shellSubSeq = 0;
  let rejectOpen = true;
  const counter = signal(0);
  let snapshot = 0;
  let captures = 0;
  let revision = stateHumanA.revision;
  let sequence = 0;
  let captureId = "";
  let firstPreview: string | undefined;
  let update: ReturnType<typeof setTimeout> | undefined;
  const vpAgentA: Viewport = new Viewport(
    targetA,
    async <T,>(method: string, params: Record<string, unknown>, commandId?: string) => {
      pushLog(`shell:${method}`);
      const media = "areal://blob/" + "a".repeat(64);
      const selectionId = "11234567-89ab-cdef-0123-456789abcdef";
      const receipt = { commandId, admissionState: "accepted", submissionUnknown: false, state: { ...stateHumanA, revision } };
      if (method === "browser.capture") {
        if (params.userIntent !== true || (params.mode === "element" && params.selectionId !== selectionId))
          throw Error("Missing capture intent or selection");
        pushLog("capture-" + params.mode);
        if (params.mode === "viewport") {
          if (captures === 1) firstPreview = vpAgentA.view.picture?.src;
          if (captures === 2 && await Storage.getItem("blocked")) {
            const picture = vpAgentA.view.picture;
            if (firstPreview && picture?.captureId === captureId && picture.src !== firstPreview) pushLog("displayed-C2");
            await new Promise(resolve => setTimeout(resolve, 60));
            return { ...receipt, admissionState: "rejected", error: { code: "CAPTURE_BLOCKED" } } as T;
          }
          captures++;
          captureId = crypto.randomUUID();
          snapshot = counter();
          if (!update && await Storage.getItem("dynamic")) {
            const tick = () => {
              counter.update(n => n + 1);
              update = setTimeout(tick, 200);
            };
            update = setTimeout(tick, 200);
          }
          // 第一次点击跨过 200ms 的 DOM 更新，下一次取样仍有截图和上传延迟。
          if (update || await Storage.getItem("blocked"))
            await new Promise(resolve => setTimeout(resolve, captures === 2 ? 225 : 65));
        } else clearTimeout(update);
        return { ...receipt, captureId, mediaRef: params.mode === "element" ?
          "areal://blob/" + "b".repeat(64) : media, mime: "image/png", width: 1, height: 1 } as T;
      }
      if (method === "attachment.read" && params.uri === media) {
        const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        return { ...targetA, uri: media, mimeType: "image/png", offset: 0, nextOffset: null,
          base64, totalBytes: atob(base64).length } as T;
      }
      if (method === "browser.annotation.command" && params.op === "endRegion") {
        clearTimeout(update);
        pushLog(params.captureId === captureId ? "ended-C" + captures : "stale endRegion");
        if (params.captureId !== captureId)
          return { commandId, admissionState: "unknown", submissionUnknown: true, error: { code: "PROVIDER_LOST" } } as T;
        return { ...receipt, method, op: params.op } as T;
      }
      if (method === "browser.select" && vpAgentA.view.picture?.captureId !== captureId) pushLog("stale preview");
      if (method === "browser.select" && (snapshot !== counter() || await Storage.getItem("blocked"))) {
        pushLog("stale DOM");
        // 准入时的 draining 事件可能先到，拒绝回执内已有 ready，流上的恢复通知尚未到达。
        vpAgentA.event({ event: "browser.updated", subscriptionId: "sub-" + shellSubSeq, sequence: ++sequence,
          cause: "control", state: { ...stateHumanA, revision: ++revision, phase: "draining", owner: "transferring" } });
        receipt.state.revision = ++revision;
        return { ...receipt, admissionState: "rejected", error: { code: "CAPTURE_BLOCKED" } } as T;
      }
      if (method === "browser.select" && params.op === "pick" && params.captureId === captureId)
        return { ...receipt, selectionId, rect: { x: 0, y: 0, width: 1, height: 1 } } as T;
      if (method === "browser.runtime.status") return readyStatus as T;
      if (method === "browser.session.open") {
        if (activated) pushLog("opened=" + params.initialUrl);
        if (params.initialUrl === "https://busy.example/" && rejectOpen) {
          rejectOpen = false;
          throw Object.assign(Error("busy"), { code: "CONTROL_BUSY", rpcError: true });
        }
        return {
          commandId,
          admissionState: "accepted",
          submissionUnknown: false,
          state: stateAgentA,
          pages: [pageA],
        } as T;
      }
      if (method === "browser.session.subscribe") {
        const code = await Storage.getItem("probe.rejectSubscribe");
        if (code) throw Object.assign(Error(code), { code, rpcError: true });
        return {
          subscriptionId: `sub-${++shellSubSeq}`,
          sequence: 0,
          state: vpAgentA.view.state ?? stateAgentA,
          pages: [pageA],
          stream: { streamId: "stream-a", codec: "hybrid", maxBytes: 8388608, maxFps: 60 },
        } as T;
      }
      if (method === "browser.close") {
        return { ...receipt, state: { ...stateHumanA, revision: 4, phase: "closed", owner: "closed", cleanupConfirmed: true } } as T;
      }
      if (method === "browser.control.take") {
        if (await Storage.getItem("crash")) {
          vpAgentA.event({ event: "browser.updated", subscriptionId: "sub-" + shellSubSeq, sequence: 1,
            cause: "crash", state: { ...stateHumanA, revision: 3, phase: "failed", owner: "closed" } });
          return { commandId, admissionState: "unknown", submissionUnknown: true, error: { code: "PROVIDER_LOST" } } as T;
        }
        return {
          commandId,
          admissionState: "accepted",
          submissionUnknown: false,
          state: stateHumanA,
        } as T;
      }
      if (method === "browser.control.release") {
        return {
          commandId,
          admissionState: "accepted",
          submissionUnknown: false,
          state: stateAgentA2,
        } as T;
      }
      if (method === "browser.page.command" && params.op === "input") {
        if ((params.event as { kind?: string }).kind === "resize") pushLog("resize");
        return {
          commandId,
          method,
          op: "input",
          admissionState: "accepted",
          submissionUnknown: false,
          state: vpAgentA.view.state ?? stateAgentA,
        } as T;
      }
      if (method === "subscription.close") return {} as T;
      throw Error(`Unexpected ${method} ${JSON.stringify(params)}`);
    },
    undefined,
    undefined,
    true,
    true,
    { principal: "desktop", gatewayGeneration: "gw-1" },
  );
  const vpAgentB = new Viewport(
    targetB,
    async <T,>(method: string) => {
      pushLog(`shellB:${method}`);
      if (method === "browser.runtime.status") return readyStatus as T;
      if (method === "subscription.close") return {} as T;
      return {} as T;
    },
    undefined,
    undefined,
    true,
    true,
  );
  const shellHost: WorkbenchHost = {
    async activateProject() {
      pushLog("activate" + ++attempts);
      if (attempts <= Number(await Storage.getItem("failActivations"))) throw Error("offline");
      await new Promise<void>(resolve => { releaseActivation = resolve; });
      activated = true;
      return { connectionId: "conn-1", serviceGeneration: "svc-1" };
    },
    authority: () => ({
      hostId: "probe-host",
      principal: "local-desktop",
      capabilities: {
        canSend: true,
        canInterrupt: true,
        canApprove: true,
        canLoadHistory: false,
        canCheckReceipt: true,
        canManage: true,
        canManageSurface: true,
        canSurfaceBootstrap: true,
        canSideRead: true,
        canSideSubmit: true,
        canWatchSide: true,
        canTerminal: true,
        unavailableFeatures: [],
      },
    }),
    httpOrigin: () => "http://127.0.0.1:41901",
    connectionIdentity: () => ({
      connectionId: "conn-1",
      generation: "gw-1",
    }),
    async subscribeShell(listener) {
      listener({
        connectionId: "conn-1",
        gatewayGeneration: "gw-1",
        subscriptionId: "shell-1",
        sequence: 0,
        snapshot: {
          projects: [
            {
              projectId: "proj-a",
              name: "Project A",
              serviceGeneration: "svc-1",
              summaries: {
                items: [
                  { id: "thread-a", name: "Thread A", updatedAt: 2000 },
                  { id: "thread-b", name: "Thread B", updatedAt: 1000 },
                ],
              },
            },
          ],
          navigation: [],
        },
      });
    },
    close() {},
    async openThread(projectId, threadId) {
      if (await Storage.getItem("failOpen")) {
        await Storage.removeItem("failOpen");
        throw Error("CORE_UNAVAILABLE");
      }
      cold = threadId === "thread-a" && !activated && !!await Storage.getItem("failActivations");
      return {
        identity: {
          connectionId: "conn-1",
          gatewayGeneration: "gw-1",
          subscriptionId: cold ? "archive-sub" : `sess-sub-${threadId}`,
          projectId,
          serviceGeneration: "svc-1",
          threadId,
          sequence: 1,
        },
        access: cold ? { kind: "persisted", snapshotId: "archive" } : { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            updatedAt: 1,
            turns: [
              {
                id: `turn-${threadId}`,
                status: "completed",
                items: [{ id: `item-${threadId}`, type: "agentMessage", text: `Hello ${threadId}` }],
              },
            ],
          },
          history: { view: "own", complete: true },
        },
      };
    },
    async sendTurn(request) {
      pushLog("sent-turn:" + request.text + ":" + request.attachments?.[0]?.url);
      return { outcome: "accepted", turnId: "t-1" };
    },
    async checkCommandReceipt() {
      return { outcome: "accepted", turnId: "t-1" };
    },
    onSessionEvent() {
      return () => {};
    },
    browser(project, thread) {
      if (cold) return undefined;
      if (project === "proj-a" && thread === "thread-a") return vpAgentA;
      if (project === "proj-a" && thread === "thread-b") return vpAgentB;
      return undefined;
    },
  };

  // === Mode 2: Crash Recovery + Older Host Read-Only ===
  let crashStatus: BrowserRuntimeStatus = readyStatus;
  let crashSubId = "";
  const vpCrash = new Viewport(
    targetA,
    async <T,>(method: string, params: Record<string, unknown>, commandId?: string) => {
      pushLog(`crash:${method}`);
      if (method === "browser.runtime.status") return crashStatus as T;
      if (method === "browser.session.subscribe") {
        if (crashStatus.recoveryAction === "restartHost") throw Error("PROVIDER_LOST");
        crashSubId = "crash-sub-1";
        return {
          subscriptionId: crashSubId,
          sequence: 0,
          state: stateHumanA,
          pages: [pageA],
          stream: { streamId: "stream-crash", codec: "hybrid", maxBytes: 8388608, maxFps: 60 },
        } as T;
      }
      if (method === "browser.page.command" && params.op === "input") {
        return {
          commandId,
          method,
          op: "input",
          admissionState: "accepted",
          submissionUnknown: false,
          state: stateHumanA,
        } as T;
      }
      if (method === "subscription.close") return {} as T;
      return {} as T;
    },
    undefined,
    { state: stateHumanA, pages: [pageA] },
    true,
    true,
  );
  const vpOlder = new Viewport(
    targetB,
    async <T,>(method: string) => {
      pushLog(`older:${method}`);
      if (method === "browser.runtime.status") return olderHostStatus as T;
      if (method === "subscription.close") return {} as T;
      return {} as T;
    },
    undefined,
    undefined,
    true,
    false,
  );
  const vpOlderInstalling = new Viewport(
    targetB,
    async <T,>(method: string) => {
      pushLog(`olderInst:${method}`);
      if (method === "browser.runtime.status") return olderHostInstallingStatus as T;
      if (method === "subscription.close") return {} as T;
      return {} as T;
    },
    undefined,
    undefined,
    true,
    false,
    undefined,
    false,
  );
  const crashPaneTarget = signal<Viewport>(vpCrash);

  // === Mode 4 (R2 P1-3): Real BrowserPane Control Release Drains Queued KeyUp ===
  const hostHeldKeys = new Set<string>();
  const ctrlRpcOrder = signal<string[]>([]);
  const ctrlHeldSummary = signal("held:0|busy:0");
  let ctrlBusyErrors = 0;
  let ctrlInputInFlight = false;
  let releaseBusyInputGate: (() => void) | undefined;
  let ctrlPaneHandle:
    | Parameters<NonNullable<BrowserPaneObserver["onPaneReady"]>>[0]
    | undefined;
  const syncCtrlSummary = () =>
    ctrlHeldSummary.set(`held:${hostHeldKeys.size}|busy:${ctrlBusyErrors}`);
  const vpControlRelease: Viewport = new Viewport(
    targetA,
    async <T,>(method: string, params: Record<string, unknown>, commandId?: string) => {
      if (method === "browser.runtime.status") return readyStatus as T;
      if (method === "browser.session.subscribe") {
        return {
          subscriptionId: "ctrl-sub-1",
          sequence: 0,
          state: vpControlRelease.view.state ?? stateHumanA,
          pages: [pageA],
          stream: { streamId: "stream-ctrl", codec: "hybrid", maxBytes: 8388608, maxFps: 60 },
        } as T;
      }
      if (method === "browser.page.command" && params.op === "input") {
        const input = params.event as BrowserDesktopInput;
        if (input.kind === "insertText") pushLog("typed:" + input.text);
        if (input.kind === "key" && input.action === "char") pushLog("typed:" + input.key);
        ctrlInputInFlight = true;
        const ev = params.event as BrowserDesktopInput;
        if (ev.kind === "insertText" && ev.text === "busy") {
          ctrlRpcOrder.update((items) => [...items, "inFlight:start"]);
          await new Promise<void>((r) => {
            releaseBusyInputGate = r;
          });
          ctrlRpcOrder.update((items) => [...items, "inFlight:done"]);
        } else if (ev.kind === "key") {
          if (ev.action === "rawKeyDown") {
            hostHeldKeys.add(ev.code || ev.key);
            ctrlRpcOrder.update((items) => [...items, `keyDown:${ev.code || ev.key}`]);
          } else if (ev.action === "keyUp") {
            hostHeldKeys.delete(ev.code || ev.key);
            ctrlRpcOrder.update((items) => [...items, `keyUp:${ev.code || ev.key}`]);
          }
        }
        ctrlInputInFlight = false;
        syncCtrlSummary();
        return {
          commandId,
          method,
          op: "input",
          admissionState: "accepted",
          submissionUnknown: false,
          state: vpControlRelease.view.state ?? stateHumanA,
        } as T;
      }
      if (method === "browser.control.release") {
        if (ctrlInputInFlight) {
          ctrlBusyErrors += 1;
          syncCtrlSummary();
          throw Object.assign(Error("CONTROL_BUSY"), { rpcError: true, code: "CONTROL_BUSY" });
        }
        ctrlRpcOrder.update((items) => [...items, "control.release"]);
        syncCtrlSummary();
        return {
          commandId,
          admissionState: "accepted",
          submissionUnknown: false,
          state: stateAgentA2,
        } as T;
      }
      if (method === "subscription.close") return {} as T;
      return {} as T;
    },
    async (bytes, _, seq) => JSON.stringify({
      codec: "png", width: 1, height: 1, payloadBytes: bytes.length, viewport: { width: 1, height: 1, scale: 1 },
      subscriptionId: "ctrl-sub-1", streamId: "stream-ctrl", fence: stateHumanA.fence, seq: seq + 1,
    }),
    { state: stateHumanA, pages: [pageA] },
    true,
    true,
    undefined,
    true,
  );

  // === Mode 3: Cross-thread Address & Slow-Request Isolation ===
  let rejectSlowStatusA: ((err: Error) => void) | undefined;
  let statusACount = 0;
  const statusBCount = signal(0);
  const vpSlowA = new Viewport(
    targetA,
    (async <T,>(method: string, params: Record<string, unknown>, commandId?: string) => {
      pushLog(`slowA:${method}`);
      if (method === "browser.runtime.status") {
        statusACount += 1;
        if (statusACount === 1) return readyStatus as T;
        return await new Promise<T>((_res, rej) => {
          rejectSlowStatusA = rej;
        });
      }
      if (method === "browser.session.subscribe") {
        return {
          subscriptionId: "slow-sub-a",
          sequence: 0,
          state: stateHumanA,
          pages: [pageA],
          stream: { streamId: "stream-slow-a", codec: "hybrid", maxBytes: 8388608, maxFps: 60 },
        } as T;
      }
      if (method === "browser.page.command" && params.op === "input") {
        return {
          commandId,
          method,
          op: "input",
          admissionState: "accepted",
          submissionUnknown: false,
          state: stateHumanA,
        } as T;
      }
      if (method === "subscription.close") return {} as T;
      return {} as T;
    }) as Request,
    undefined,
    { state: stateHumanA, pages: [pageA] },
    true,
    true,
  );
  const vpBlankB = new Viewport(
    targetB,
    async <T,>(method: string) => {
      pushLog(`blankB:${method}`);
      if (method === "browser.runtime.status") {
        statusBCount.update((n) => n + 1);
        return readyStatus as T;
      }
      if (method === "subscription.close") return {} as T;
      return {} as T;
    },
    undefined,
    undefined,
    true,
    true,
  );
  const crossPaneTarget = signal<Viewport>(vpSlowA);

  mount(() => (
    <Window id="main" title="Browser R1 Fixes Probe" defaultSize={{ width: 1120, height: 760 }}>
      <View style={{ flex: 1, flexDirection: "column" }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4, padding: 4 }}>
        <Button
          testID="probe.agent.triggerA"
          onPress={() => {
            void vpAgentA.open("https://example.org");
          }}
        >
          AgentA
        </Button>
        <Button
          testID="probe.agent.lateA"
          onPress={() => {
            vpAgentA.event({
              event: "browser.updated",
              subscriptionId: "unsubscribed-late",
              sequence: 1,
              cause: "opened",
              state: stateAgentA,
              pages: [pageA],
            });
          }}
        >
          LateA
        </Button>
        <Button
          testID="probe.mode.crash"
          onPress={() => {
            crashPaneTarget.set(vpCrash);
            mode.set("crash-older");
          }}
        >
          CrashMode
        </Button>
        <Button
          testID="probe.crash.worker"
          onPress={() => {
            crashStatus = restartHostStatus;
            vpCrash.event({
              event: "browser.invalidated",
              subscriptionId: crashSubId,
              sequence: 1,
              reason: "blocked",
            });
          }}
        >
          WorkerCrash
        </Button>
        <Button
          testID="probe.crash.older"
          onPress={() => {
            crashPaneTarget.set(vpOlder);
          }}
        >
          OlderHost
        </Button>
        <Button
          testID="probe.crash.olderInstalling"
          onPress={() => {
            crashPaneTarget.set(vpOlderInstalling);
          }}
        >
          OlderInstalling
        </Button>
        <Button
          testID="probe.mode.ctrl"
          onPress={() => {
            mode.set("control-release");
            const png = atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=");
            setTimeout(() => vpControlRelease.frame(Uint8Array.from(png, c => c.charCodeAt(0))), 0);
          }}
        >
          CtrlMode
        </Button>
        <Button
          testID="probe.ctrl.stage"
          onPress={() => {
            const adapter = ctrlPaneHandle?.getInputAdapter();
            if (!adapter) return;
            const baseKey = {
              repeat: false,
              isComposing: false,
              defaultPrevented: false,
              timestamp: 0,
              cancelled: false,
              modifiers: {
                alt: false,
                altGraph: false,
                control: false,
                platform: false,
                shift: false,
              },
            };
            // 1. KeyA rawKeyDown 先发并立即 ACK；2. insertText("busy") 在途阻塞；3. KeyA keyUp 排在其后。
            adapter.handleKeyDown({ ...baseKey, key: "a", code: "KeyA" });
            setTimeout(() => {
              adapter.handleInputChange({ value: "busy" });
              adapter.handleKeyUp({ ...baseKey, key: "a", code: "KeyA" });
            }, 25);
          }}
        >
          CtrlStage
        </Button>
        <Button
          testID="probe.ctrl.unblock"
          onPress={() => {
            releaseBusyInputGate?.();
          }}
        >
          CtrlUnblock
        </Button>
        <Button
          testID="probe.mode.cross"
          onPress={() => {
            crossPaneTarget.set(vpSlowA);
            mode.set("cross-thread");
          }}
        >
          CrossMode
        </Button>
        <Button
          testID="probe.cross.navA"
          onPress={() => {
            vpSlowA.event({
              event: "browser.updated",
              subscriptionId: "slow-sub-a",
              sequence: 1,
              cause: "control",
              state: { ...stateHumanA, revision: 3 },
              navigation: {
                url: "https://example.com/secret?token=abc",
                title: "Secret A",
                canGoBack: false,
                canGoForward: false,
                inspecting: false,
              },
            });
          }}
        >
          NavA
        </Button>
        <Button
          testID="probe.cross.slowAStart"
          onPress={() => {
            vpSlowA.onRuntimeRefreshNeeded?.();
          }}
        >
          SlowAStart
        </Button>
        <Button
          testID="probe.cross.switchB"
          onPress={() => {
            crossPaneTarget.set(vpBlankB);
          }}
        >
          SwitchB
        </Button>
        <Button
          testID="probe.cross.failA"
          onPress={() => {
            rejectSlowStatusA?.(new Error("Thread A slow status boom"));
          }}
        >
          FailA
        </Button>
      </View>
      <Button testID="probe.activate" onPress={() => releaseActivation?.()}>Connect</Button>
      <Text testID="probe.dynamic">{() => counter() ? "DOM revision " + counter() : ""}</Text>
      <Text testID="probe.log">{() => log().join(",")}</Text>
      <Text testID="probe.statusBCount">{() => `statusB:${statusBCount()}`}</Text>
      <Text testID="probe.ctrl.order">{() => `ctrlOrder:${ctrlRpcOrder().join(">")}`}</Text>
      <Text testID="probe.ctrl.summary">{() => ctrlHeldSummary()}</Text>
      <View style={{ flex: 1 }}>
        {() => {
          const m = mode();
          if (m === "agent-shell") {
            return <AppShell slots={{ browser: BrowserPane }} adapter={shellHost} demo={false} browserObserver={{ onPaneReady: () => pushLog("pane.mount") }} />;
          }
          if (m === "crash-older") {
            return (
              <BrowserPane
                browser={crashPaneTarget()}
                onRestartHostWhenIdle={() => pushLog("restartHostCalled")}
                close={() => pushLog("closed")}
              />
            );
          }
          if (m === "control-release") {
            return (
              <BrowserPane
                browser={vpControlRelease}
                observer={{
                  onPaneReady: (handle) => {
                    ctrlPaneHandle = handle;
                  },
                }}
                close={() => pushLog("closed")}
              />
            );
          }
          return (
            <BrowserPane
              browser={crossPaneTarget()}
              close={() => pushLog("closed")}
            />
          );
        }}
      </View>
      </View>
    </Window>
  ));
}

mountBrowserR1FixesProbe();
