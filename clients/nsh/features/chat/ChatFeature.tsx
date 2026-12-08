import { Text, View, cleanup, signal } from "nsh";
import { ActionButton, StatusPill } from "../../ui-kit/SurfacePrimitives";
import { tokens } from "../../ui-kit/tokens";
import { ComposerController } from "./composerState";
import type { ChatHostAdapter, ReadingSnapshot, SessionCapabilities } from "./types";
import { ExistingThreadWorkflow } from "./workflows";

export type ChatFeatureProps = {
  adapter: ChatHostAdapter;
  projectId: string;
  threadId: string;
  capabilities: SessionCapabilities;
  initialDraft?: string;
};

/**
 * `features/chat` 核心视图：只消费 `timeline + readingState + editor + availableActions`。
 * 禁止直接导入 `app-shell`、传输实现、Electron 或 `core/host`。
 */
export function ChatFeature(props: ChatFeatureProps) {
  const workflow = new ExistingThreadWorkflow(props.adapter, props.projectId, props.threadId);
  const composer = new ComposerController(props.initialDraft ?? "Hello from NSH Stage 1");
  const snapshot = signal<ReadingSnapshot>(workflow.readSnapshot());
  const composerState = signal(composer.snapshot());
  const error = signal("");
  const sending = signal(false);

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
        () => composerState.set(composer.setDraft("")),
        (next) => snapshot.set(next),
      )
      .finally(() => sending.set(false));
  };

  const handleEditDraft = () => {
    workflow.noteDraftEdited();
    composerState.set(composer.setDraft(`${composer.snapshot().draft} (edited)`));
  };

  const handleInsertNewline = () => {
    workflow.noteDraftEdited();
    const { snapshot: next } = composer.handleKeyDown({ key: "Enter", shiftKey: true });
    composerState.set(next);
  };

  const handleReconcile = () => {
    if (!props.capabilities.canCheckReceipt) return;
    void workflow
      .reconcileUnknown(
        () => composerState.set(composer.setDraft("")),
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

      <View style={{ flex: 1, gap: tokens.spacing.sm }}>
        {() =>
          snapshot().turns.flatMap((turn) =>
            turn.items.map((item) => (
              <View style={{ padding: tokens.spacing.sm }}>
                <Text style={{ fontSize: tokens.typography.body }}>
                  {item.text}
                </Text>
              </View>
            )),
          )
        }
      </View>

      <View style={{ gap: tokens.spacing.sm }}>
        <Text
          style={{ fontSize: tokens.typography.meta }}
        >{`Draft (${composerState().lineCount}L): ${composerState().draft}`}</Text>
        <View style={{ flexDirection: "row", gap: tokens.spacing.sm }}>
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
