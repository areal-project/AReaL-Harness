import { Text, View, cleanup, signal } from "nsh";
import { ActionButton, StatusPill } from "../../ui-kit/SurfacePrimitives";
import { tokens } from "../../ui-kit/tokens";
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
  const snapshot = signal<ReadingSnapshot>(workflow.readSnapshot());
  const draft = signal(props.initialDraft ?? "Hello from NSH Stage 0");
  const requestSeq = signal(1);

  void workflow.open((next) => snapshot.set(next));
  cleanup(() => workflow.dispose());

  const handleSend = () => {
    if (!props.capabilities.canSend) return;
    const text = draft().trim();
    if (!text) return;
    const seq = requestSeq();
    requestSeq.set(seq + 1);
    void workflow.submit(
      `nsh-req-${seq}`,
      text,
      () => draft.set(""),
      (next) => snapshot.set(next),
    );
  };

  const handleEditDraft = () => {
    workflow.noteDraftEdited();
    draft.set(`${draft()} (edited)`);
  };

  const handleReconcile = () => {
    if (!props.capabilities.canCheckReceipt) return;
    void workflow.reconcileUnknown(
      () => draft.set(""),
      (next) => snapshot.set(next),
    );
  };

  return (
    <View style={{ flex: 1, padding: tokens.spacing.lg, gap: tokens.spacing.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.sm }}>
        <Text style={{ fontSize: tokens.typography.title }}>{`Thread: ${snapshot().threadId}`}</Text>
        <StatusPill label={`State: ${snapshot().freshness}`} />
        <StatusPill label={`Unknown: ${snapshot().pendingUnknownCount}`} />
      </View>

      <View style={{ flex: 1, gap: tokens.spacing.sm }}>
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

      <View style={{ gap: tokens.spacing.sm }}>
        <Text style={{ fontSize: tokens.typography.meta }}>{`Draft: ${draft()}`}</Text>
        <View style={{ flexDirection: "row", gap: tokens.spacing.sm }}>
          <ActionButton
            label="Send"
            disabled={!props.capabilities.canSend}
            onPress={handleSend}
          />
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
