import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { Transcript } from "../features/chat/Transcript";
import type { ReadingSnapshot } from "../features/chat/types";
import { ExistingThreadWorkflow } from "../features/chat/workflows";
import { createRichChatFixture } from "./visual/chatStreamFixtures";

mount(() => {
  const { adapter } = createRichChatFixture();
  const snapshot = signal<ReadingSnapshot>({
    threadId: "thread", freshness: "fresh", pendingUnknownCount: 0, canSend: true,
    turns: Array.from({ length: 18 }, (_, i) => ({
      id: String(i), status: i === 17 ? "inProgress" : "completed",
      items: [{ id: "local", type: "agentMessage", text: "Reading " + i }],
    })),
  });
  function update(switchThread: boolean) {
    const s = snapshot();
    const turns = s.turns.slice();
    const turn = turns[17];
    turns[17] = { ...turn, items: [{ ...turn.items[0], id: "host", text: turn.items[0].text + " hello" }] };
    snapshot.set({ ...s, threadId: switchThread ? "other" : s.threadId, turns });
  }
  return (
    <Window id="main" title="Reading">
      <View style={{ flex: 1 }}>
        <Button testID="append" onPress={() => update(false)}>Append</Button>
        <Button testID="switch" onPress={() => update(true)}>Switch</Button>
        <Transcript snapshot={snapshot} publish={snapshot.set} fail={(s) => { throw Error(s); }}
          workflow={new ExistingThreadWorkflow(adapter, "p", "thread")}
          chat={{ adapter, projectId: "p", threadId: "thread", capabilities: {
            canSend: true, canInterrupt: true, canApprove: true, canCheckReceipt: true, canLoadHistory: false,
          } }} />
      </View>
    </Window>
  );
});
