import type { WorkbenchReadMethod, WorkbenchWriteMethod } from "../features/chat/types";
import { host, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { ChatFeature } from "../features/chat/ChatFeature";
import { DraftComposerView } from "../features/chat/DraftComposerView";
import { COMPOSER_PROJECT as project, createDraftWorktreeFixture } from "./visual/composerFixtures";

const mode = host.params?.mode;
const { host: adapter } = createDraftWorktreeFixture();
const { command, openThread, workbenchRead, readFrozenReceipt, composerSend } = adapter;
const counters = signal({ creates: 0, firstMessages: 0, settings: 0, options: 0, reads: 0, sends: 0, checks: 0, forks: 0, opens: 0 });
const count = (key: keyof ReturnType<typeof counters>) => counters.update(c => ({ ...c, [key]: c[key] + 1 }));
const child = signal(mode === "fork" || mode === "retry" || mode === "reopen");
const selection = signal("");
let release: () => void;
let requestId = "";
adapter.command = async <T,>(method: string, params?: Record<string, unknown>) => {
  count("creates");
  requestId = String(params?.requestId);
  if (requestId !== params?.commandId) throw Error("Wrong original request");
  if (method === "session.create" && (params?.firstMessage as { text?: string } | undefined)?.text === "First question")
    count("firstMessages");
  const tree = params?.worktree as { ref: string; environmentId: string } | undefined;
  if (tree) selection.set(tree.ref + "/" + tree.environmentId);
  await new Promise<void>(resolve => { release = resolve; });
  if (mode !== "success") throw Object.assign(Error("CORE_UNAVAILABLE"), {
    rpcError: true, commandId: mode === "wrong" ? "other" : requestId,
    ...(mode === "missing" ? {} : { submissionUnknown: mode === "unknown" }),
  });
  return command!<T>(method, params);
};
adapter.composerSend = (...args) => { count("sends"); return composerSend!(...args); };
adapter.readFrozenReceipt = (id, commandId) => {
  if (!requestId || commandId !== requestId) throw Error("Wrong receipt");
  count("checks");
  return readFrozenReceipt!(id, commandId);
};
adapter.workbenchRead = async <T,>(method: WorkbenchReadMethod, params?: Record<string, unknown>) => {
  if (method === "desktop.command") return { configuration: { revision: 1 } } as T;
  if (params?.operation === "worktreeOptions") count("options");
  const result = await workbenchRead!<T>(method, params);
  return mode === "plain" ? { ...result, branches: [], worktrees: [] } : result;
};
adapter.openThread = async (...args) => {
  if (child() && mode === "success") await new Promise<void>(resolve => { release = resolve; });
  const opened = await openThread(...args);
  if (!opened.snapshot.thread || typeof opened.snapshot.thread !== "object") throw Error("Missing thread");
  if (mode === "reopen") {
    Object.assign(opened.snapshot.thread, { turns: [{ id: "own", status: "completed", items: [
      { id: "question", type: "userMessage", text: "Question" },
      { id: "answer", type: "agentMessage", text: "Answer" },
    ] }] });
  } else if (mode === "success") {
    if (child()) Object.assign(opened.snapshot.thread, { turns: [{ id: "first", status: "completed",
      items: [{ id: "user", type: "userMessage", text: "First question" }] }] });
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
      {() => child() ? (
        <ChatFeature adapter={adapter} host={adapter} projectId={project.projectId} projectAlias={project.alias}
          onOpenForkThread={async handoff => {
            if (handoff.threadId !== "confirmed-child") throw Error("Wrong child");
            count("opens");
            return counters().opens === 2;
          }}
          threadId="thread-draft-new-1" capabilities={{ canSend: true, canInterrupt: true, canApprove: true,
            canLoadHistory: true, canCheckReceipt: true }} />
      ) : (
        <DraftComposerView host={adapter} project={project} sourceRoot="/workspace" projectName="Test"
          onOpenWorktreeSettings={() => count("settings")}
          onCreated={() => { child.set(true); return true; }} />
      )}
    </View>
  </Window>
));
