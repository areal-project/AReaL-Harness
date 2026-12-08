import { Scroll, Text, View, cleanup, signal } from "nsh";
import { Input } from "nsh/base";
import { ActionButton, StatusPill } from "../../ui-kit/SurfacePrimitives";
import { tokens } from "../../ui-kit/tokens";
import { ComposerController } from "./composerState";
import type {
  ChatHostAdapter,
  ReadingSnapshot,
  SessionCapabilities,
  ThreadPersistenceStore,
} from "./types";
import { ExistingThreadWorkflow } from "./workflows";

export type ChatFeatureProps = {
  adapter: ChatHostAdapter;
  projectId: string;
  threadId: string;
  capabilities: SessionCapabilities;
  initialDraft?: string;
  store?: ThreadPersistenceStore;
};

/**
 * `features/chat` 核心视图：只消费 `timeline + readingState + editor + availableActions`。
 * 禁止直接导入 `app-shell`、传输实现、Electron 或 `core/host`。
 */
export function ChatFeature(props: ChatFeatureProps) {
  const workflow = new ExistingThreadWorkflow(
    props.adapter,
    props.projectId,
    props.threadId,
    undefined,
    props.store,
  );
  const composer = new ComposerController(props.initialDraft ?? "Hello from NSH Stage 1");
  const snapshot = signal<ReadingSnapshot>(workflow.readSnapshot());
  const composerState = signal(composer.snapshot());
  const error = signal("");
  const sending = signal(false);

  const persistDraft = (text: string) => {
    void props.store?.saveDraft(props.projectId, props.threadId, {
      text,
      revision: workflow.currentDraftRevision(),
    });
  };

  if (props.store) {
    void Promise.resolve(props.store.loadDraft(props.projectId, props.threadId)).then((saved) => {
      if (!saved) return;
      workflow.setDraftRevision(saved.revision);
      composerState.set(composer.setDraft(saved.text));
    });
  }

  void workflow
    .open((next) => snapshot.set(next))
    .catch(() => error.set("Could not open conversation"));
  cleanup(() => workflow.dispose());

  const handleSend = () => {
    if (
      !props.capabilities.canSend ||
      !snapshot().canSend ||
      sending() ||
      snapshot().pendingUnknownCount
    )
      return;
    const state = composer.snapshot();
    if (state.isComposing) return;
    const text = state.draft.trim();
    if (!text) return;

    sending.set(true);
    void workflow
      .submit(
        crypto.randomUUID(),
        text,
        () => {
          composerState.set(composer.setDraft(""));
          persistDraft("");
        },
        (next) => snapshot.set(next),
      )
      .finally(() => sending.set(false));
  };

  const handleDraftChange = (nextValue: string) => {
    workflow.noteDraftEdited();
    composerState.set(composer.setDraft(nextValue));
    persistDraft(nextValue);
  };

  const handleEditDraft = () => {
    handleDraftChange(`${composer.snapshot().draft} (edited)`);
  };

  const handleInsertNewline = () => {
    workflow.noteDraftEdited();
    const { snapshot: next } = composer.handleKeyDown({ key: "Enter", shiftKey: true });
    composerState.set(next);
    persistDraft(next.draft);
  };

  const handleReconcile = () => {
    if (!props.capabilities.canCheckReceipt) return;
    void workflow
      .reconcileUnknown(
        () => {
          composerState.set(composer.setDraft(""));
          persistDraft("");
        },
        (next) => snapshot.set(next),
      )
      .catch(() => error.set("Could not check receipt"));
  };

  return (
    <View style={{ flex: 1, padding: tokens.spacing.lg, gap: tokens.spacing.md }}>
      <View style={{ gap: tokens.spacing.xs }}>
        {() => (error() ? <Text>{error()}</Text> : null)}
        <Text
          style={{ fontSize: tokens.typography.title }}
        >{`Thread: ${snapshot().threadId}`}</Text>
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: tokens.spacing.sm,
          }}
        >
          <StatusPill label={`State: ${snapshot().freshness}`} />
          <StatusPill label={`Unknown: ${snapshot().pendingUnknownCount}`} />
          <StatusPill
            label={`IME: ${composerState().isComposing ? "composing" : "idle"}`}
          />
        </View>
      </View>

      <Scroll style={{ flex: 1 }}>
        <View style={{ gap: tokens.spacing.sm }}>
          {() =>
            snapshot().turns.flatMap((turn) =>
              turn.items.map((item) => (
                <View style={{ padding: tokens.spacing.sm }}>
                  <Text style={{ fontSize: tokens.typography.body }}>{item.text}</Text>
                </View>
              )),
            )
          }
        </View>
      </Scroll>

      <View style={{ gap: tokens.spacing.sm }}>
        <Text
          style={{ fontSize: tokens.typography.meta }}
        >{`Draft (${composerState().lineCount}L): ${composerState().draft}`}</Text>
        <Input
          multiline
          submitBehavior="submit"
          placeholder="Message..."
          value={composerState().draft}
          onChange={(event) => handleDraftChange(event.value)}
          onCompositionChange={(event) => {
            if (event.composing) {
              composerState.set(composer.compositionUpdate(event.text));
            } else {
              composerState.set(composer.compositionEnd(""));
            }
          }}
          onSubmit={handleSend}
          style={{ minHeight: 56, padding: tokens.spacing.sm }}
        />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.sm }}>
          <ActionButton
            label="Send"
            disabled={
              !props.capabilities.canSend ||
              composerState().isComposing ||
              !snapshot().canSend ||
              sending() ||
              snapshot().pendingUnknownCount > 0
            }
            onPress={handleSend}
          />
          <ActionButton label="Newline" onPress={handleInsertNewline} />
          <ActionButton label="Edit Draft" onPress={handleEditDraft} />
          <ActionButton
            label="Check Receipt"
            disabled={!props.capabilities.canCheckReceipt}
            onPress={handleReconcile}
          />
        </View>
      </View>
    </View>
  );
}
