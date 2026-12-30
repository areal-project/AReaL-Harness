import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { ChatFeature, type ChatComposerHandle } from "../features/chat/ChatFeature";
import { applyThreadDraftMutation } from "../features/chat/drafts";
import type {
  SideCommandParams,
  ThreadDraftPayload,
  ThreadPersistenceStore,
} from "../features/chat/types";
import { NativeSettingsView } from "../features/settings";
import { COMPOSER_PROJECT, createActiveComposerFixture } from "./visual/composerFixtures";
import { createSettingsSlice5AHost } from "./visual/settingsSlice5AFixtures";

const threadId = "chat-regression";
const chat = createActiveComposerFixture({ threadId });
const settings = createSettingsSlice5AHost();
const mounted = signal(true);
const general = signal(false);
const result = signal("");
const sends = signal(0);
let releaseFirst: (() => void) | undefined;
let releaseSteer: (() => void) | undefined;
const control = chat.host.composerControl!;
chat.host.composerControl = async (...args) => {
  const request = args[2];
  const reply = await control(...args);
  if (request.operation !== "steer") return reply;
  result.set("steered-" + request.values.expectedTurnId);
  if (request.values.text === "second") await new Promise<void>(resolve => { releaseSteer = resolve; });
  return { ...reply, turnId: "fallback" };
};
let handle: ChatComposerHandle | null = null;
let drop = false;
let draft: ThreadDraftPayload | null = null;
let originalDraft = "";
const store: ThreadPersistenceStore = {
  loadLedger: () => null,
  saveLedger: () => {},
  loadDraft: () => draft,
  saveDraft: (_, __, value) => {
    draft = value;
  },
  mutateDraft: async (_, __, mutation) => (draft = applyThreadDraftMutation(draft, mutation)),
};
const actions = chat.host.actions!;
chat.host.actions = (id) => ({
  ...actions(id),
  async interrupt(turn) { result.set("stop:" + turn); },
  async upload() {
    throw Error("offline");
  },
});
let sideId = "";
chat.host.sideCommand = async <T,>({ request }: SideCommandParams) => {
  if (request.operation === "start" && request.text.trim() === "> selected") {
    sideId = request.requestId;
    if (drop) throw Error("dropped");
  } else if (request.operation !== "recover" || request.requestId !== sideId)
    throw Error("wrong request");
  return { confirmed: true, requestId: sideId, threadId: "side" } as T;
};
const send = chat.host.sendTurn;
const enqueue = chat.host.composerSend!;
chat.host.composerSend = (...args) => {
  if (args[2].enqueue && args[2].expectedTurnId === "turn-sent-1") sends.set(sends() + 1);
  if (args[2].enqueue && args[2].text === "third") result.set("queued-" + args[2].expectedTurnId);
  return enqueue(...args);
};
chat.host.sendTurn = async (...args) => {
  sends.set(sends() + 1);
  if (args[0].text === "first") await new Promise<void>(resolve => { releaseFirst = resolve; });
  return send(...args);
};
const remount = () => {
  mounted.set(false);
  queueMicrotask(() => mounted.set(true));
};
mount(() => (
  <Window id="main" title="Chat actions">
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row" }}>
        <Button testID="general" onPress={() => general.set(!general())}>
          Settings
        </Button>
        <Button testID="reopen" onPress={remount}>
          Reopen
        </Button>
        <Button
          testID="drop"
          onPress={() => {
            drop = true;
          }}
        >
          Drop
        </Button>
        <Button
          testID="seed"
          onPress={() => {
            draft = {
              text: "main draft",
              revision: 42,
              attachments: [chat.sampleImageAttachment()],
              files: [
                {
                  type: "image",
                  name: "pending.png",
                  mimeType: "image/png",
                  sizeBytes: 3,
                  chunks: ["YWJj"],
                },
              ],
            };
            originalDraft = JSON.stringify(draft);
            remount();
          }}
        >
          Seed
        </Button>
        <Button
          testID="select"
          onPress={() =>
            handle!.selectText({
              sourceSessionId: threadId,
              sourceRowId: "reply",
              contentType: "assistant",
              text: "selected reply",
              startUtf16: 0,
              endUtf16: 8,
            })
          }
        >
          Select
        </Button>
        <Text>{result}</Text>
        <Text>{() => "sends-" + sends()}</Text>
        <Button testID="release.first" onPress={() => releaseFirst?.()}>First</Button>
        <Button testID="release.steer" onPress={() => releaseSteer?.()}>Steer</Button>
      </View>
      {() =>
        general() ? (
          <NativeSettingsView
            host={settings.host}
            snapshot={{
              sourceId: "example",
              librarySettings: settings.librarySettings,
              projects: settings.projects,
            }}
            appearance={{ theme: "system", uiFontSize: 14 }}
            locale="en"
            initialPage="general"
            onAppearanceChange={() => {}}
          />
        ) : null
      }
      {() =>
        mounted() ? (
          <ChatFeature
            adapter={chat.host}
            host={chat.host}
            store={store}
            projectId={COMPOSER_PROJECT.projectId}
            projectAlias={COMPOSER_PROJECT.alias}
            threadId={threadId}
            onComposerObserver={(h) => {
              handle = h;
            }}
            onOpenSideThread={() =>
              result.set(
                JSON.stringify(draft) === originalDraft
                  ? "side-opened"
                  : "draft-changed",
              )
            }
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
