import { Clipboard, mount, signal, Storage, Text, View } from "nsh";
import { MarkdownDocument } from "areal-nsh-native";
import { TextView } from "nsh/base";
import { RichComposer } from "../features/chat/RichComposer";
import { forgetShown, selectShown, takeShownCopies } from "../features/chat/shownSelection";
import { Transcript } from "../features/chat/Transcript";
import { ExistingThreadWorkflow } from "../features/chat/workflows";
import type { ChatHostAdapter, ReadingSnapshot, SessionActions } from "../features/chat/types";
import { markdownViewStyles } from "../ui-kit/design";

const SAMPLE_MD = [
  "### Stage 3A Timeline Heading",
  "",
  "Paragraph with **bold** and `inlineCode()`.",
  "",
  "```ts",
  "export const golden = 42;",
  "```",
].join("\n");

const DEFERRED_MD = [
  "### Deferred Rich Heading",
  "",
  "Confirmed **formatted** deferred body with `renderToken()`.",
  "",
  "```ts",
  "const result = 42;",
  "```",
].join("\n");

export const copiedPayloads: string[] = [];

mount(() => {
  const draft = signal("");
  const folded = signal<string[]>([]);
  const copied = signal("");
  const owner = {};
  takeShownCopies(owner, async (text) => {
    copiedPayloads.push(text);
    copied.set(text);
  });

  // 预设一段 Timeline 外部选区，用于验证焦点在 RichEditor 时按 ⌘C 由 etaCopyAround 复制。
  selectShown(owner, "golden timeline snippet", () => "golden timeline snippet");

  const snap: ReadingSnapshot = {
    threadId: "thread-3a",
    generation: 1,
    freshness: "fresh",
    canSend: true,
    pendingUnknownCount: 0,
    turns: [
      {
        id: "turn-def",
        status: "completed",
        items: [
          {
            id: "a-def-md",
            type: "historyDeferred",
            originalType: "agentMessage",
            cursor: "cur-def-md",
            version: "1",
            totalBytes: DEFERRED_MD.length,
            text: "",
          },
        ],
      },
    ],
  };

  const fakeActions = {
    body: async () => ({
      id: "a-def-md",
      type: "agentMessage",
      text: DEFERRED_MD,
    }),
  } as unknown as SessionActions;

  const adapter = {
    openThread: async () => ({
      identity: {
        projectId: "proj-3a",
        threadId: "thread-3a",
        serviceGeneration: "gen-1",
        connectionId: "conn-1",
        gatewayGeneration: "gw-1",
        subscriptionId: "sub-1",
        sequence: 1,
      },
      writable: true,
      access: "full",
      snapshot: snap,
      actions: fakeActions,
    }),
    subscribeThread: () => () => {},
  } as unknown as ChatHostAdapter;

  const workflow = new ExistingThreadWorkflow(adapter, "proj-3a", "thread-3a");
  (
    workflow as unknown as {
      loadDetail: <T>(
        read: (actions: SessionActions) => Promise<T>,
        publish: (state: { kind: "loading" } | { kind: "ready"; value: T }) => void,
      ) => Promise<void>;
    }
  ).loadDetail = async (read, publish) => {
    publish({ kind: "loading" });
    const value = await read(fakeActions);
    publish({ kind: "ready", value });
  };
  const state = signal<ReadingSnapshot>(snap);

  return (
    <View testID="stage3a.probe" style={{ flex: 1, padding: 12, gap: 10 }}>
      <TextView
        testID="stage3a.timeline"
        document={new MarkdownDocument().update(SAMPLE_MD)}
        selectable
        styles={markdownViewStyles("dark")}
        onSelectionChange={(e) => {
          if (e.text?.trim()) selectShown(owner, e.text, () => e.text!);
          else forgetShown(owner);
        }}
      />
      <View style={{ height: 220 }}>
        <Transcript
          chat={{
            adapter,
            projectId: "proj-3a",
            threadId: "thread-3a",
            clipboardWriter: async (text) => {
              const result = await Clipboard.writeText(text);
              // 无头引擎仅报告 requested，测试显式模拟平台确认成功的分支。
              if (result === "requested" && await Storage.getItem("confirmCopy") === "yes") return "written";
              return result;
            },
            capabilities: {
              canSend: true,
              canInterrupt: false,
              canApprove: false,
              canLoadHistory: false,
              canCheckReceipt: false,
              canManage: false,
              canManageSurface: false,
              canSurfaceBootstrap: false,
              canSideRead: false,
              canSideSubmit: false,
              canWatchSide: false,
              canTerminal: false,
              canRestartHostWhenIdle: false,
              hostRestartRequired: false,
              unavailableFeatures: [],
            },
            demo: false,
          }}
          snapshot={state}
          publish={(next) => state.set(next)}
          workflow={workflow}
          fail={() => {}}
        />
      </View>
      <RichComposer
        value={draft}
        change={(v) => draft.set(v)}
        composing={() => {}}
        submit={() => {}}
        pick={() => {}}
        onFoldPaste={(text) => {
          folded.set([...folded(), text]);
          return true;
        }}
        writeClipboard={async (text) => {
          copiedPayloads.push(text);
          copied.set(text);
        }}
      />
      <Text testID="stage3a.copied">{() => copied() || "none"}</Text>
    </View>
  );
});
