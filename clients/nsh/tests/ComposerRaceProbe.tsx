import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { createThreadPersistenceStore } from "../app-shell/AppShell";
import { receiveCreatedDraft } from "../features/chat/drafts";
import { ChatFeature } from "../features/chat/ChatFeature";
import { ComposerQueueBar } from "../features/chat/ComposerQueueBar";
import { DraftComposerView } from "../features/chat/DraftComposerView";
import { DraftComposer } from "../features/chat/composer/draft";
import {
  COMPOSER_PROJECT as project,
  createActiveComposerFixture,
  createDraftWorktreeFixture,
} from "./visual/composerFixtures";

const mode = signal<"draft" | "queue" | "chat" | "idle">("idle");
const log = signal<string[]>([]);
const record = (value: string) => log.set([...log(), value]);
const draft = createDraftWorktreeFixture();
const target = "thread-draft-new-1";
const chat = createActiveComposerFixture({ running: true, threadId: target });
const file = {
  type: "image" as const,
  name: "paste.png",
  mimeType: "image/png",
  sizeBytes: 3,
  chunks: ["YWJj"],
};
let release!: () => void;
const wait = () =>
  new Promise<void>((resolve) => {
    release = resolve;
  });
let blockWrite = false;
const store = createThreadPersistenceStore("composer-race", {
  async getItem() {
    return null;
  },
  async setItem(_key, value) {
    if (blockWrite) {
      record("writing");
      await wait();
      blockWrite = false;
      record(value.includes("YWJj") ? "bytes-on-disk" : "saved");
    }
    if (value.includes('"text":""')) record("cleared");
  },
});
const create = draft.host.command!;
draft.host.command = async <T,>(method: string, fields?: Record<string, unknown>) => {
  if (fields?.firstMessage) {
    record("sending");
    await wait();
  }
  return create<T>(method, fields);
};
let ctrl: DraftComposer;
const draftActions = draft.host.actions!;
draft.host.actions = (id) => ({
  ...draftActions(id),
  async upload(raw) {
    if (raw.name === "first.png") return { ...chat.sampleImageAttachment(), name: raw.name };
    throw Error("upload failed");
  },
});
const chatActions = chat.host.actions!;
chat.host.actions = (id) => ({
  ...chatActions(id),
  async upload(raw) {
    record(JSON.stringify(raw) === JSON.stringify(file) ? "original-bytes" : "wrong-bytes");
    return chat.sampleImageAttachment();
  },
});
const queueSend = chat.host.composerSend!;
let refused = false;
chat.host.composerSend = async (...args) => {
  record("queue-send");
  if (args[2].text === "remove me" || (args[2].text === "retry me" && !refused)) {
    refused = true;
    throw Object.assign(Error("refused"), { notDispatched: true });
  }
  await wait();
  const result = await queueSend(...args);
  record("accepted");
  return { ...result, receipt: { queueItemId: "queued-" + args[1] } };
};
let releaseOpen: (() => void) | undefined;
let blockOpen = false;
const open = chat.host.openThread;
chat.host.openThread = async (...args) => {
  if (blockOpen) {
    record("opening");
    await new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
  }
  return open(...args);
};
let count = 0;
mount(() => (
  <Window id="main" title="Composer races" defaultSize={{ width: 1120, height: 860 }}>
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row" }}>
        <Button testID="draft" onPress={() => mode.set("draft")}>
          Draft
        </Button>
        <Button
          testID="file"
          onPress={() => ctrl.change({ files: [{ ...file, name: "first.png" }, file] })}
        >
          File
        </Button>
        <Button testID="chat" onPress={() => mode.set("chat")}>
          Chat
        </Button>
        <Button testID="queue" onPress={() => mode.set("queue")}>
          Queue
        </Button>
        <Button testID="release" onPress={() => release()}>
          Release
        </Button>
        <Button
          testID="phase"
          onPress={() => {
            const next = new DraftComposer(draft.host, project, "/");
            record("phase-" + next.phase);
            next.dispose();
          }}
        >
          Phase
        </Button>
        <Button
          testID="remount"
          onPress={() => {
            const prev = mode();
            blockOpen = true;
            mode.set("idle");
            queueMicrotask(() => mode.set(prev));
          }}
        >
          Remount
        </Button>
        <Button testID="open" onPress={() => releaseOpen?.()}>
          Open
        </Button>
      </View>
      <Text>{() => log().join("|")}</Text>
      {() => {
        if (mode() === "draft")
          return (
            <DraftComposerView
              host={draft.host}
              project={project}
              projectName="test"
              sourceRoot="/"
              observer={{
                onControllerReady(c) {
                  ctrl = c;
                  record("mount-" + c.phase);
                },
              }}
              onCreated={async (created, preserved, isCurrent) => {
                record("handoff-" + ++count);
                if (typeof preserved === "string") record("preserved-" + preserved);
                if (preserved && typeof preserved !== "string") {
                  blockWrite = true;
                  await receiveCreatedDraft(store, created, preserved);
                  if (!isCurrent()) return false;
                  mode.set("chat");
                }
                return true;
              }}
            />
          );
        if (mode() === "chat")
          return (
            <ChatFeature
              adapter={chat.host}
              host={chat.host}
              store={store}
              projectId={project.projectId}
              threadId={target}
              projectAlias={project.alias}
              capabilities={{
                canSend: true,
                canInterrupt: true,
                canApprove: true,
                canLoadHistory: true,
                canCheckReceipt: true,
              }}
            />
          );
        if (mode() === "queue")
          return (
            <ComposerQueueBar
              queue={() => ({
                revision: 1,
                paused: true,
                items: [
                  {
                    id: "q",
                    status: "pending",
                    input: [
                      { type: "text", text: " " + "a".repeat(511) },
                      { type: "text", text: "b".repeat(511) + " " },
                    ],
                  },
                ],
              })}
              runningTurnId={() => undefined}
              onEdit={(edit) => {
                if (edit.kind === "sendNow") record("sendNow:" + edit.id);
                if (edit.kind === "edit")
                  record(
                    edit.text === " " + "a".repeat(511) + "b".repeat(511) + " "
                      ? "exact"
                      : "altered",
                  );
              }}
            />
          );
        return null;
      }}
    </View>
  </Window>
));
