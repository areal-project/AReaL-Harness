import { host as launch, mount, signal, View, Text } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { ChatFeature, type ChatComposerHandle } from "../features/chat/ChatFeature";
import { createThreadPersistenceStore } from "../app-shell/AppShell";
import {
    createActiveComposerFixture,
    makeComposerCatalog,
    COMPOSER_PROJECT,
} from "./visual/composerFixtures";
import type { RemoteDeferredReceipt } from "../../client-ts/generated/host-protocol";

const race = launch.params?.race;
let resume: (() => void) | undefined;
const disk = new Map<string, string>();
const createStore = () =>
    createThreadPersistenceStore("probe", {
        async getItem(key) {
            return disk.get(key) ?? null;
        },
        async setItem(key, value) {
            const draft = JSON.parse(value);
            if (!resume && ((race === "fail" && draft.deferredSends?.[0]?.message.text === "first") ||
                (race === "reject" && command && !draft.deferredSends))) {
                await new Promise<void>(resolve => { resume = resolve; record("saving"); });
                if (race === "fail") throw Error("full");
            }
            disk.set(key, value);
        },
    });
let store = createStore();
const { projectId } = COMPOSER_PROJECT;
const thread = signal("A");
const log = signal<string[]>([]);
const record = (value: string) => log.set([...log(), value]);
let release: () => void;
let handle: ChatComposerHandle | null;
let push: ((r: RemoteDeferredReceipt) => void) | undefined;
let command = "";
const lost = new Set<() => void>();
let loadModels: () => void;
const file = { name: "document", type: "file" as const, mimeType: "text/plain" };
void store.saveDraft(projectId, "missing", {
    revision: 2,
    text: "body",
    attachments: [{ ...file, url: "" }],
});
void store.saveDraft(projectId, "upload", {
    revision: 2,
    text: "body",
    files: [{ ...file, chunks: [], sizeBytes: 1 }],
});
disk.set(JSON.stringify(["areal:nsh", "probe", "draft", projectId, "unnamed"]), JSON.stringify({
    revision: 2, text: "file", attachments: [{ type: "file", url: "areal://blob/" + "a".repeat(64) }],
}));
let connectionId = "original";
let ownerThread = "A";
let connected = true;
let warm = false;
const burst = launch.params?.burst;
const stored = new Map<string, RemoteDeferredReceipt>();
const submitted = signal<string[]>([]);
const receipt = () => ({
    commandId: command,
    threadId: ownerThread,
    executionProjectId: projectId,
    storedAtMs: 9,
    receiptSequence: 3,
});
function chat(id: string) {
    const { host } = createActiveComposerFixture({ threadId: id, running: burst === "busy" || !!race });
    const open = host.openThread;
    const enabled = id !== "unnegotiated";
    const catalog = makeComposerCatalog({ fullAccessAvailable: true });
    host.openThread = async (...args) => {
        if (!warm && id !== "B")
            await new Promise<void>((resolve) => {
                release = resolve;
            });
        const opened = await open(...args);
        if (id === "child" && !args[2]) {
            opened.access = { kind: "persisted", snapshotId: "history" };
            Object.assign(opened.snapshot.thread as object, { parentThreadId: "parent" });
        }
        return opened;
    };
    host.activateProject = async () => {
        record("activate");
        return { connectionId: "conn-comp-1", serviceGeneration: COMPOSER_PROJECT.serviceGeneration };
    };
    let attempts = 0;
    host.composerModels = async () => {
        if (id === "retry" && !attempts++) throw Error("Catalog failed");
        if (id === "slow")
            await new Promise<void>((resolve) => {
                loadModels = resolve;
            });
        return catalog;
    };
    host.onDisconnect = (listener) => {
        lost.add(listener);
        return () => lost.delete(listener);
    };
    host.deferred = () =>
        !enabled || !connected
            ? undefined
            : {
                  connectionId,
                  watch(_id, _target, listener) {
                      push = listener;
                      return () => {
                          if (push === listener) push = undefined;
                      };
                  },
                  async send(project, request, params) {
                      ownerThread = params.threadId;
                      if (burst) {
                          const value: RemoteDeferredReceipt = {
                              ...receipt(), commandId: request, storedAtMs: 100 + stored.size,
                              preparationPhase: burst === "unknown" && !stored.size ? "unknown" : "stored",
                          };
                          stored.set(request, value);
                          submitted.set([...submitted(), params.text]);
                          return value;
                      }
                      if (params.attachments?.length) record("name/" + ("name" in params.attachments[0]));
                      if (params.model) record("parameters/" + ("parameters" in params));
                      if (command) record("retry/" + connectionId + "/" + (command !== request));
                      command = request;
                      record(
                          [
                              "sent",
                              project,
                              params.executionProjectId,
                              params.threadId,
                              params.expectedConfigRevision,
                              params.model?.modelId,
                              params.parameters?.reasoningEffort,
                              params.options?.permissionPreset,
                              params.text,
                          ].join("/"),
                      );
                      return { ...receipt(), preparationPhase: "stored" };
                  },
                  async read(project, request) {
                      if (burst) return stored.get(request)!;
                      record("read/" + project + "/" + (request === command));
                      return { ...receipt(), preparationPhase: "preparing" };
                  },
                  async cancel(project, request) {
                      record("cancel/" + project + "/" + (request === command));
                      return { commandId: request, receiptSequence: 4, outcome: "cancelled" };
                  },
              };
    const actions = host.actions!;
    host.actions = owner => ({ ...actions(owner), async interrupt(turn) { record("stopped/" + turn); } });
    const control = host.composerControl!;
    host.composerControl = async (...args) => {
        record("live-control");
        return control(...args);
    };
    host.sendTurn = async () => {
        record("live-send");
        return { outcome: "accepted" };
    };
    if (race === "unknown") host.readFrozenReceipt = async (_project, commandId) =>
        ({ commandId, admissionState: "notFound", submissionUnknown: false });
    const live = host.composerSend!;
    host.composerSend = async (...args) => {
        if (race === "active" || race === "unknown") {
            const text = args[2].text;
            record("live/" + text);
            const result = await live(...args);
            if (text === "first") {
                if (race === "unknown") throw Error("Transport closed");
                await new Promise<void>(resolve => { resume = resolve; });
            }
            return result;
        }
        record("quoted-send");
        throw Error("unexpected");
    };
    return (
        <ChatFeature
            busyEnter={race === "steer" ? "steer" : "queue"}
            adapter={host}
            host={host}
            projectId={projectId}
            threadId={id}
            store={store}
            onComposerObserver={(value) => {
                handle = value;
            }}
            capabilities={host.authority!()!.capabilities}
            coldProject={{
                logicalProjectId: "parent",
                summary: {
                    id,
                    parentThreadId: id === "child" ? "parent" : undefined,
                    desktop: {
                        archived: id === "archived",
                        configuration:
                            id === "catalog"
                                ? undefined
                                : {
                                      revision: connectionId === "fresh" ? 8 : 2,
                                      readOnly: id === "locked",
                                      model: { providerId: "openai", modelId: "gpt-5.4" },
                                      options: { permissionPreset: "autoReview" },
                                  },
                    },
                    conversation: { kind: id === "side" ? "side" : "ordinary" },
                },
            }}
        />
    );
}
mount(() => (
    <Window id="main">
        <View style={{ flex: 1 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
                {[
                    "A",
                    "B",
                    "catalog",
                    "unnegotiated",
                    "archived",
                    "side",
                    "slow",
                    "locked",
                    "missing",
                    "upload",
                    "child",
                    "retry",
                    "unnamed",
                ].map((id) => (
                    <Button testID={id} onPress={() => thread.set(id)}>
                        {id}
                    </Button>
                ))}
                {race ? <Button testID="resume" onPress={() => resume?.()}>Release</Button> : null}
                <Button testID="drop" onPress={() => {
                    connected = false;
                    for (const fn of lost) fn();
                }}>Drop</Button>
                <Button testID="models" onPress={() => loadModels()}>
                    Models
                </Button>
                <Button
                    testID="warm"
                    onPress={() => {
                        warm = true;
                        release();
                    }}
                >
                    Warm
                </Button>
                <Button
                    testID="accepted"
                    onPress={() =>
                        push?.({
                            ...receipt(),
                            receiptSequence: 4,
                            preparationPhase: "accepted",
                            ...(race === "lateCancel" ? { queueItemId: "q1", cancelRequested: true } : { turnId: "turn" }),
                        })
                    }
                >
                    Accept
                </Button>
                <Button
                    testID="rejected"
                    onPress={() =>
                        push?.({
                            ...receipt(),
                            receiptSequence: 4,
                            preparationPhase: "rejected",
                            error: { code: "TARGET_CHANGED", message: "stale" },
                        })
                    }
                >
                    Reject
                </Button>
                <Button
                    testID="cancelled"
                    onPress={() =>
                        push?.({ ...receipt(), receiptSequence: 4, preparationPhase: "cancelled" })
                    }
                >
                    Cancel
                </Button>
                <Button
                    testID="restart"
                    onPress={() => {
                        connected = false;
                        for (const fn of lost) fn();
                        thread.set("B");
                        store = createStore();
                    }}
                >
                    Restart
                </Button>
                <Button
                    testID="connect"
                    onPress={() => {
                        connected = true;
                        connectionId = "fresh";
                        thread.set("A");
                    }}
                >
                    Connect
                </Button>
                <Button
                    testID="review"
                    onPress={() =>
                        handle?.sendReview({
                            key: "test",
                            comments: [
                                {
                                    id: "a",
                                    path: "a",
                                    root: "r",
                                    scope: "s",
                                    ref: "r",
                                    token: "t",
                                    head: "h",
                                    base: "b",
                                    side: "additions",
                                    start: 1,
                                    end: 1,
                                    snippet: "change",
                                    body: "review",
                                },
                            ],
                        })
                    }
                >
                    Review
                </Button>
                <Button
                    testID="quote"
                    onPress={() =>
                        handle?.selectText({
                            sourceSessionId: "A",
                            sourceRowId: "reply",
                            contentType: "assistant",
                            text: "selected reply",
                            startUtf16: 0,
                            endUtf16: 8,
                        })
                    }
                >
                    Quote
                </Button>
            </View>
            <Text class="text-foreground">{log().join(" ")}</Text>
            {burst ? <Text testID="submitted">{() => submitted().join(",") + "/" + stored.size}</Text> : null}
            {() => chat(thread())}
        </View>
    </Window>
));
