import type { WorkbenchReadMethod, WorkbenchWriteMethod } from "../features/chat/types";
import { host, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { createThreadPersistenceStore } from "../app-shell/AppShell";
import { receiveCreatedDraft } from "../features/chat/drafts";
import { ChatFeature } from "../features/chat/ChatFeature";
import { DraftComposerView } from "../features/chat/DraftComposerView";
import { COMPOSER_PROJECT as project, createDraftWorktreeFixture } from "./visual/composerFixtures";

const mode = host.params?.mode;
const { host: adapter } = createDraftWorktreeFixture();
const { command, openThread, workbenchRead, readFrozenReceipt, composerSend } = adapter;
const disk = new Map<string, string>();
const store = createThreadPersistenceStore("first-message", {
  async getItem(key) { return disk.get(key) ?? null; },
  async setItem(key, value) { disk.set(key, value); },
});
const visible = signal(true);
const deliveries = signal<{ text: string; id: string; thread: string; turn?: string; revision: number; deferred?: boolean; queued?: boolean }[]>([]);
const authority = adapter.authority!;
adapter.authority = () => {
  const auth = authority()!;
  return { ...auth, capabilities: { ...auth.capabilities, canInterrupt: true } };
};
const counters = signal({ creates: 0, firstMessages: 0, settings: 0, options: 0, reads: 0, sends: 0, checks: 0, forks: 0, opens: 0, stops: 0 });
const count = (key: keyof ReturnType<typeof counters>) => counters.update(c => ({ ...c, [key]: c[key] + 1 }));
const child = signal(mode === "fork" || mode === "retry" || mode === "reopen");
const selection = signal("");
let release: () => void;
let requestId = "";
let firstText = "";
let holdDraft = mode === "handoff";
const alternate = mode === "other-project" || mode === "other-thread";
const collision = mode === "collision" || mode === "lost-bridge";
let queuedRevision: () => number | undefined;
let creationRevision: number | undefined;
const cold = mode === "cold";
const burst = mode === "burst";
const success = burst || mode === "success" || mode === "handoff" || alternate || collision || cold;
if (collision) {
  let pending = "";
  adapter.sendTurn = async ({ requestId, text, projectId, threadId }) => {
    pending = requestId;
    const draft = await store.loadDraft(projectId, threadId);
    selection.set(`sent ${text}@${creationRevision} with draft ${draft?.text}@${draft?.revision}`);
    count("sends");
    if (mode === "lost-bridge") throw Error("Transport lost");
    return { outcome: "stillUnknown" };
  };
  adapter.checkCommandReceipt = async id => {
    if (!pending || id !== pending) throw Error("Wrong follow-up receipt");
    count("checks");
    return { outcome: "accepted", turnId: "second-turn" };
  };
}
if (cold || burst) adapter.deferred = () => ({
  connectionId: "conn-draft-1",
  watch: () => () => {},
  async send(_project, commandId, params) {
    count("sends");
    if (burst) {
      const saved = [...disk.values()].some(value => JSON.parse(value).deferredSends?.some(
        (row: { commandId: string }) => row.commandId === commandId));
      deliveries.update(rows => [...rows, { text: params.text, id: commandId, thread: params.threadId,
        revision: params.expectedConfigRevision!, deferred: saved }]);
      return { commandId, threadId: params.threadId, executionProjectId: params.executionProjectId,
        storedAtMs: counters().sends, receiptSequence: 1, preparationPhase: "accepted", queueItemId: "queue-" + commandId };
    }
    selection.set([params.text, params.model?.modelId, params.options?.permissionPreset, params.expectedConfigRevision].join("/"));
    return { commandId, threadId: params.threadId, executionProjectId: params.executionProjectId,
      storedAtMs: 1, receiptSequence: 1, preparationPhase: "stored" };
  },
  async read() { throw Error("Unexpected read"); },
  async cancel() { throw Error("Unexpected cancel"); },
});
adapter.liveServiceGeneration = id => id === project.projectId ? project.serviceGeneration : null;
adapter.interruptAccepted = async (id, thread, generation, turn) => {
  if (id !== project.projectId || thread !== "thread-draft-new-1" ||
      generation !== project.serviceGeneration || turn !== "created-turn") throw Error("Wrong stop target");
  count("stops");
};
adapter.command = async <T,>(method: string, params?: Record<string, unknown>) => {
  count("creates");
  requestId = String(params?.requestId);
  if (requestId !== params?.commandId) throw Error("Wrong original request");
  firstText = (params?.firstMessage as { text?: string } | undefined)?.text ?? "";
  if (method === "session.create" && (firstText === "First question" || firstText === "1"))
    count("firstMessages");
  const tree = params?.worktree as { ref: string; environmentId: string } | undefined;
  if (tree) selection.set(tree.ref + "/" + tree.environmentId);
  await new Promise<void>(resolve => { release = resolve; });
  if (collision) creationRevision = queuedRevision();
  if (!success) throw Object.assign(Error("CORE_UNAVAILABLE"), {
    rpcError: true, commandId: mode === "wrong" ? "other" : requestId,
    ...(mode === "missing" ? {} : { submissionUnknown: mode === "unknown" }),
  });
  return { ...await command!<T>(method, params), configRevision: 1 };
};
adapter.composerSend = async (owner, id, params) => {
  if (id === requestId || owner.threadId !== params.threadId || !adapter.composerLive!(owner)) throw Error("Wrong send");
  count("sends");
  deliveries.update(rows => [...rows, { text: params.text, id, thread: params.threadId, turn: params.expectedTurnId,
    revision: params.expectedConfigRevision, queued: params.enqueue }]);
  return { ...await composerSend!(owner, id, params), receipt: { queueItemId: "queue-" + id } };
};
adapter.readFrozenReceipt = (id, commandId) => {
  if (!requestId || commandId !== requestId) throw Error("Wrong receipt");
  count("checks");
  return readFrozenReceipt!(id, commandId).then(result => ({ ...(result as object), configRevision: 1 }));
};
adapter.workbenchRead = async <T,>(method: WorkbenchReadMethod, params?: Record<string, unknown>) => {
  if (method === "desktop.command") return { configuration: { revision: 1 } } as T;
  if (params?.operation === "worktreeOptions") count("options");
  const result = await workbenchRead!<T>(method, params);
  return mode === "plain" ? { ...result, branches: [], worktrees: [] } : result;
};
adapter.openThread = async (...args) => {
  if (visible() && child() && (success || mode === "unknown")) await new Promise<void>(resolve => { release = resolve; });
  const opened = await openThread(...args);
  if (alternate) Object.assign(opened.identity, { projectId: args[0] });
  if (!opened.snapshot.thread || typeof opened.snapshot.thread !== "object") throw Error("Missing thread");
  if (mode === "reopen") {
    Object.assign(opened.snapshot.thread, { turns: [{ id: "own", status: "completed", items: [
      { id: "question", type: "userMessage", text: "Question" },
      { id: "answer", type: "agentMessage", text: "Answer" },
    ] }] });
  } else if (success || mode === "unknown") {
    if (visible() && child()) Object.assign(opened.snapshot.thread, { turns: [{ id: "created-turn", status: firstText === "1" && !collision && !cold ? "inProgress" : "completed",
      items: [{ id: "user", type: "userMessage", text: firstText }] }] });
  } else {
    Object.assign(opened.snapshot.thread, { conversation: { kind: "fork", historySeed: { snapshotId: "seed" } } });
  }
  adapter.request = async <T,>(method: string, params?: Record<string, unknown>) => {
    if (method !== "session.history" || params?.view !== "inherited") throw Error("Unexpected read");
    count("reads");
    if (mode === "retry" && counters().reads === 1) throw Error("Offline");
    return { ...opened.identity, view: "conversation", page: {
      snapshotId: "seed", complete: true, nextCursor: null,
      data: ["userMessage", "agentMessage"].map((type, i) => ({
        sourceThreadId: "parent", sourceTurnId: "previous", sourceItemId: type,
        sourceTurnStatus: "completed", turn: { status: "completed" },
        item: { id: type, type, text: i ? "Inherited answer" : "Inherited question" },
      })),
    } } as T;
  };
  return opened;
};
adapter.workbenchWrite = async <T,>(method: WorkbenchWriteMethod, params: Record<string, unknown>, { commandId }: { commandId: string }) => {
  if (params.command !== "fork") throw Error("Unexpected write");
  count("forks");
  return { method, commandId, admissionState: "accepted", submissionUnknown: false,
    receipt: { requestId: commandId, threadId: "confirmed-child" } as T };
};
mount(() => (
  <Window id="main" title="First message">
    <View class="flex-1">
      <Button testID="release" onPress={() => release?.()}>Release</Button>
      <Text>{() => JSON.stringify(counters())}</Text>
      <Text>{selection()}</Text>
      <Text>{() => "sent=" + JSON.stringify(deliveries())}</Text>
      <Button testID="switch" onPress={() => visible.set(!visible())}>Switch</Button>
      {() => !visible() ? alternate ? (
        <ChatFeature store={store} adapter={adapter} host={adapter}
          projectId={mode === "other-project" ? "other" : project.projectId}
          threadId={mode === "other-thread" ? "other" : "thread-draft-new-1"}
          capabilities={{ canSend: true, canInterrupt: true, canApprove: true,
            canLoadHistory: true, canCheckReceipt: true }} />
      ) : null : child() ? (
        <ChatFeature store={store} adapter={adapter} host={adapter} projectId={project.projectId} projectAlias={project.alias}
          coldProject={cold || burst ? { logicalProjectId: project.projectId } : undefined}
          onOpenForkThread={async handoff => {
            if (handoff.threadId !== "confirmed-child") throw Error("Wrong child");
            count("opens");
            return counters().opens === 2;
          }}
          threadId="thread-draft-new-1" capabilities={{ canSend: true, canInterrupt: true, canApprove: true,
            canLoadHistory: true, canCheckReceipt: true }} />
      ) : (
        <DraftComposerView host={adapter} project={project} sourceRoot="/workspace" projectName="Test"
          observer={{ onControllerReady(ctrl) { queuedRevision = () => ctrl.followUps[0]?.context.draftRevision; } }}
          onOpenWorktreeSettings={() => count("settings")}
          onCreated={async (created, draft, current) => {
            if (draft) await receiveCreatedDraft(store, created, draft);
            if (holdDraft) {
              holdDraft = false;
              await new Promise<void>(resolve => { release = resolve; });
            }
            if (!current()) return false;
            child.set(true);
            return true;
          }} />
      )}
    </View>
  </Window>
));
