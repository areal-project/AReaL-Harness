import { Text, View, host, mount, signal } from "nsh";
import { Button } from "nsh-longbridge";
import { Window } from "nsh/desktop";
import { ChatFeature, type ChatComposerHandle } from "../features/chat/ChatFeature";
import { DraftComposerView } from "../features/chat/DraftComposerView";
import type { DraftComposer } from "../features/chat/composer/draft";
import { applyThreadDraftMutation } from "../features/chat/drafts";
import type { ThreadDraftPayload, ThreadPersistenceStore } from "../features/chat/types";
import { WINDOW_BACKDROP } from "../ui-kit/design";
import {
  COMPOSER_PROJECT,
  makeComposerCatalog,
  createActiveComposerFixture,
  createDraftWorktreeFixture,
} from "./visual/composerFixtures";

const mode = signal<"active" | "empty" | "busy" | "lateClear" | "persisted" | "draftOffline" | "draftUnknown" | "draftWorktree">("active");
const mounted = signal(true);
const log = signal<string[]>([]);
const pushLog = (entry: string) => log.set([...log(), entry]);

const rejectConfigureOnRead = host.params?.rejectConfigureOnRead === true;
const activeFix = createActiveComposerFixture({
  threadId: "thread-ui-active",
  planMode: !rejectConfigureOnRead,
  rejectConfigureOnRead,
  usageMode: "unavailable",
});

const createActions = activeFix.host.actions!;
let holdUpload = false;
let releaseUpload: (() => void) | undefined;
activeFix.host.actions = identity => {
  const actions = createActions(identity);
  return { ...actions, async upload(file) {
    if (holdUpload) await new Promise<void>(resolve => { releaseUpload = resolve; });
    const receipt = await actions.upload(file);
    pushLog("upload-finished");
    return receipt;
  } };
};

let holdActivation = false, resumeActivation: (() => void) | undefined;
function archive(planMode = false) {
  const persisted = createActiveComposerFixture({ threadId: "archived", planMode });
  const liveOpen = persisted.host.openThread;
  const liveCheck = persisted.host.composerLive!;
  let activated = false;
  const control = persisted.host.composerControl!;
  persisted.host.composerControl = async (...args) => {
    const result = await control(...args);
    pushLog(args[2].operation);
    return result;
  };
  const send = persisted.host.composerSend!;
  persisted.host.composerSend = async (...args) => {
    const result = await send(...args);
    pushLog(args[2].conversationQuotes?.[0]?.text === "selected" ? "quoted" : "sent");
    return result;
  };
  persisted.host.openThread = async (...args) => {
    const result = await liveOpen(...args);
    if (!activated) result.access = { kind: "persisted", snapshotId: "archive" };
    return result;
  };
  persisted.host.composerLive = id => activated && liveCheck(id);
  persisted.host.activateProject = async () => {
    if (holdActivation) {
      pushLog("activating");
      await new Promise<void>(resolve => { resumeActivation = resolve; });
    }
    pushLog("activated");
    activated = true;
    return { connectionId: "conn-comp-1", serviceGeneration: COMPOSER_PROJECT.serviceGeneration };
  };
  persisted.host.composerModels = async () => {
    if (!activated && !showArchiveCatalog) throw Error("Catalog changed");
    const catalog = makeComposerCatalog();
    return activated ? catalog : { ...catalog, features: undefined };
  };
  return persisted;
}
let showArchiveCatalog = false;
let persisted = archive();

const emptyFix = createActiveComposerFixture({
  threadId: "thread-ui-empty",
  completedTurns: 4,
  emptyCatalog: true,
});

const busyFix = createActiveComposerFixture({
  threadId: "thread-ui-busy",
  running: true,
  withQueue: true,
});
const busySend = busyFix.host.composerSend!;
const busyRead = busyFix.host.readFrozenReceipt!;
const sent: string[] = [];
let original: string | undefined;
let releaseReceipt = false;
busyFix.host.composerSend = async (...args) => {
  const result = await busySend(...args);
  sent.push(args[2].text);
  if (!original) {
    original = args[1];
    if (host.params?.receipt === "accepted") return { ...result, receipt: undefined };
    throw Error("Transport closed");
  }
  pushLog("follow-ups:" + sent.slice(1).join(","));
  return result;
};
busyFix.host.readFrozenReceipt = async (project, id) => {
  if (id !== original) throw Error("Wrong command");
  const receipt = await busyRead(project, id);
  if (host.params?.receipt && releaseReceipt) return { ...receipt as object, admissionState: host.params.receipt };
  return releaseReceipt ? receipt : { commandId: id, admissionState: "notFound", submissionUnknown: false };
};

// 共享内存草稿存储，供跨重挂载粘贴块 ID 防碰撞与迟到发送清空旧稿 UI 回归测试使用。
const probeDrafts = new Map<string, ThreadDraftPayload>();
const probeStore: ThreadPersistenceStore = {
  submissions: new Map(),
  loadDraft: (p, t) => probeDrafts.get(`${p}:${t}`) ?? null,
  saveDraft: (p, t, draft) => {
    probeDrafts.set(`${p}:${t}`, draft);
  },
  mutateDraft: async (p, t, mutation) => {
    const key = `${p}:${t}`;
    const updated = applyThreadDraftMutation(probeDrafts.get(key) ?? null, mutation);
    probeDrafts.set(key, updated);
    return updated;
  },
};

let releaseLateQueueSend: (() => void) | null = null;
const lateQueueFix = createActiveComposerFixture({
  threadId: "thread-ui-late-clear",
  running: true,
});
const origLateSend = lateQueueFix.host.composerSend!;
lateQueueFix.host.composerSend = (identity, commandId, params) =>
  new Promise((resolve, reject) => {
    releaseLateQueueSend = () => {
      void origLateSend(identity, commandId, params).then(resolve, reject);
    };
  });

const draftUnknownFix = createDraftWorktreeFixture({
  createMode: "unknown",
  worktreeRecordState: "settingUp",
});

const draftWorktreeFix = createDraftWorktreeFixture({
  createMode: "accept",
  worktreeRecordState: "settingUp",
});

let currentDraftCtrl: DraftComposer | null = null;
let currentDraftRefresh: (() => void) | null = null;
let currentComposerHandle: ChatComposerHandle | null = null;

mount(() => (
  <Window
    id="main"
    title="Composer UI Regression Probe"
    backdrop={WINDOW_BACKDROP}
    defaultSize={{ width: 1120, height: 860 }}
  >
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, padding: 6 }}>
        <Button size="xs" variant="outline" testID="probe.mode.active" onPress={() => mode.set("active")}>
          Active
        </Button>
        <Button size="xs" variant="outline" testID="probe.mode.empty" onPress={() => mode.set("empty")}>
          EmptyCatalog
        </Button>
        <Button size="xs" variant="outline" testID="probe.mode.busy" onPress={() => mode.set("busy")}>
          BusyQueue
        </Button>
        <Button size="xs" variant="outline" testID="probe.mode.lateClear" onPress={() => mode.set("lateClear")}>
          LateClear
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.releaseLateSend"
          onPress={() => {
            releaseLateQueueSend?.();
            releaseLateQueueSend = null;
          }}
        >
          ReleaseLate
        </Button>
        <Button size="xs" testID="probe.archive.catalog" onPress={() => { showArchiveCatalog = true; }}>Catalog</Button>
        <Button size="xs" testID="probe.archive.plan" onPress={() => { persisted = archive(true); }}>ArchivedPlan</Button>
        <Button size="xs" testID="probe.archive.quote" onPress={() =>
          currentComposerHandle!.selectText({ sourceSessionId: "archived", sourceRowId: "reply",
            contentType: "assistant", text: "selected reply", startUtf16: 0, endUtf16: 8 })
        }>Quote</Button>
        <Button size="xs" testID="probe.mode.persisted" onPress={() => mode.set("persisted")}>Archived</Button>
        <Button size="xs" testID="probe.mode.draftOffline" onPress={() => mode.set("draftOffline")}>Offline</Button>
        <Button size="xs" variant="outline" testID="probe.mode.draftUnknown" onPress={() => mode.set("draftUnknown")}>
          DraftUnknown
        </Button>
        <Button size="xs" variant="outline" testID="probe.mode.draftWorktree" onPress={() => mode.set("draftWorktree")}>
          DraftWorktree
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.usage.ready"
          onPress={() => activeFix.setUsageMode("ready")}
        >
          UsageReady
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.usage.unlimited"
          onPress={() => activeFix.setUsageMode("unlimited")}
        >
          UsageUnlimited
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.remount"
          onPress={() => {
            mounted.set(false);
            queueMicrotask(() => mounted.set(true));
          }}
        >
          Remount
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.pasteLong"
          onPress={() => {
            currentComposerHandle?.pasteText(
              "line1\nline2\nline3\nline4\nline5\nline6 with plenty of characters to verify lossless expand",
            );
          }}
        >
          PasteLong
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.pasteSecond"
          onPress={() => {
            currentComposerHandle?.pasteText(
              "second-1\nsecond-2\nsecond-3\nsecond-4\nsecond-5\nsecond-6 distinct sibling block",
            );
          }}
        >
          PasteSecond
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.trackWorktree"
          onPress={() => {
            currentDraftCtrl?.tree.track("wt-req-manual-1");
            currentDraftRefresh?.();
            void currentDraftCtrl?.tree.progress().then(() => {
              currentDraftRefresh?.();
              pushLog(`wt-state:${currentDraftCtrl?.tree.record?.state ?? "none"}`);
            });
          }}
        >
          TrackWT
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.dumpCalls"
          onPress={() => {
            const activeMethods = activeFix.calls.map((c) => c.method).join(",");
            const busyMethods = busyFix.calls.map((c) => c.method).join(",");
            const queued = busyFix.calls.filter(c => c.method === "session.send" && (c.params as { enqueue?: boolean } | undefined)?.enqueue === true);
            if (queued.length) pushLog("queued-" + queued.length);
            pushLog(JSON.stringify(draftWorktreeFix.calls.find(c => c.method === "session.create")?.params));
            const draftMethods = draftWorktreeFix.calls.map((c) => c.method).join(",");
            pushLog(`calls:active=[${activeMethods}] busy=[${busyMethods}] draft=[${draftMethods}]`);
          }}
        >
          DumpCalls
        </Button>
        <Button size="xs" testID="probe.pauseUpload" onPress={() => {
          holdUpload = !holdUpload;
          if (!holdUpload) releaseUpload?.();
        }}>Pause/resume upload</Button>
      </View>

      {() => mode() === "persisted" ? <Button testID="probe.activation" onPress={() => {
        holdActivation = !holdActivation;
        if (!holdActivation) resumeActivation?.();
      }}>Pause/resume activation</Button> : null}
      {() => mode() === "busy" ? <Button testID="probe.receipt" onPress={() => {
        releaseReceipt = true;
      }}>Release receipt</Button> : null}
      <Text testID="probe.log">{() => log().join(" | ")}</Text>

      <View style={{ flex: 1 }}>
        {() => {
          if (!mounted()) return null;
          const m = mode();
          if (m === "active") {
            return (
              <ChatFeature
                adapter={activeFix.host}
                host={activeFix.host}
                projectId={COMPOSER_PROJECT.projectId}
                projectAlias={COMPOSER_PROJECT.alias}
                threadId="thread-ui-active"
                projectThreads={[{ threadId: "thread-other", title: "Other Thread" }]}
                onOpenModelsSettings={() => pushLog("opened:models-settings")}
                onOpenSideThread={(info) => pushLog(`opened:side:${info.threadId}`)}
                capabilities={{
                  canSend: true,
                  canInterrupt: true,
                  canApprove: true,
                  canLoadHistory: true,
                  canCheckReceipt: true,
                }}
              />
            );
          }
          if (m === "persisted") {
            return <ChatFeature adapter={persisted.host} host={persisted.host}
              projectId={COMPOSER_PROJECT.projectId} projectAlias={COMPOSER_PROJECT.alias}
              onComposerObserver={(h) => { currentComposerHandle = h; }}
              threadId="archived" capabilities={{ canSend: true, canInterrupt: true,
                canApprove: true, canLoadHistory: true, canCheckReceipt: true }} />;
          }
          if (m === "empty") {
            return (
              <ChatFeature
                adapter={emptyFix.host}
                host={emptyFix.host}
                projectId={COMPOSER_PROJECT.projectId}
                projectAlias={COMPOSER_PROJECT.alias}
                threadId="thread-ui-empty"
                onOpenModelsSettings={() => pushLog("opened:models-settings")}
                capabilities={{
                  canSend: true,
                  canInterrupt: true,
                  canApprove: true,
                  canLoadHistory: true,
                  canCheckReceipt: true,
                }}
              />
            );
          }
          if (m === "busy") {
            return (
              <ChatFeature
                adapter={busyFix.host}
                host={busyFix.host}
                store={probeStore}
                projectId={COMPOSER_PROJECT.projectId}
                projectAlias={COMPOSER_PROJECT.alias}
                threadId="thread-ui-busy"
                projectThreads={[{ threadId: "thread-other", title: "Other Thread" }]}
                onComposerObserver={(h) => {
                  currentComposerHandle = h;
                }}
                capabilities={{
                  canSend: true,
                  canInterrupt: true,
                  canApprove: true,
                  canLoadHistory: true,
                  canCheckReceipt: true,
                }}
              />
            );
          }
          if (m === "lateClear") {
            return (
              <ChatFeature
                adapter={lateQueueFix.host}
                host={lateQueueFix.host}
                store={probeStore}
                projectId={COMPOSER_PROJECT.projectId}
                projectAlias={COMPOSER_PROJECT.alias}
                threadId="thread-ui-late-clear"
                onComposerObserver={(h) => {
                  currentComposerHandle = h;
                }}
                capabilities={{
                  canSend: true,
                  canInterrupt: true,
                  canApprove: true,
                  canLoadHistory: true,
                  canCheckReceipt: true,
                }}
              />
            );
          }
          if (m === "draftOffline") {
            const cat = makeComposerCatalog();
            return <DraftComposerView
              host={{ ...draftUnknownFix.host, composerModels: async () => ({
                ...cat, features: undefined, models: cat.models.map(row => ({ ...row, available: false })),
              }) }}
              project={COMPOSER_PROJECT} projectName="Offline" sourceRoot="/workspace/offline"
              onOpenModelsSettings={() => pushLog("opened:models-settings")}
              onCreated={() => false}
            />;
          }
          if (m === "draftUnknown") {
            return (
              <DraftComposerView
                host={draftUnknownFix.host}
                project={COMPOSER_PROJECT}
                projectName="AReaL-Harness"
                sourceRoot="/workspace/AReaL-Harness"
                onCreated={(target, draft) =>
                  pushLog(`created:${target.threadId}:${draft ?? ""}`)
                }
                observer={{
                  onControllerReady: (c, refresh) => {
                    currentDraftCtrl = c;
                    currentDraftRefresh = refresh;
                  },
                }}
              />
            );
          }
          return (
            <DraftComposerView
              host={draftWorktreeFix.host}
              project={COMPOSER_PROJECT}
              projectName="AReaL-Harness"
              sourceRoot="/workspace/AReaL-Harness"
              onCreated={(target, draft) =>
                pushLog(`created:${target.threadId}:${draft ?? ""}`)
              }
              observer={{
                onControllerReady: (c, refresh) => {
                  currentDraftCtrl = c;
                  currentDraftRefresh = refresh;
                },
              }}
            />
          );
        }}
      </View>
    </View>
  </Window>
));
