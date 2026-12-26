import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { createDeterministicTestAdapter } from "../transports/localHostTransport";
import { sessionActions } from "../features/chat/actions";
import { ChatFeature } from "../features/chat/ChatFeature";

function Fixture() {
  const adapter = createDeterministicTestAdapter();
  const open = adapter.openThread;
  const turns = (start: number) =>
    Array.from({ length: 30 }, (_, i) => ({
      id: String(start + i),
      status: "completed",
      items: [{ id: "a", type: "agentMessage", text: "中文🙂 **Message " + (start + i) + "**" }],
    }));
  adapter.openThread = async (project, thread) => {
    const session = await open(project, thread);
    session.snapshot = {
      thread: { id: thread, turns: turns(30) },
      history: { nextCursor: "earlier", complete: false, view: "own" },
    };
    return session;
  };
  adapter.actions = (owner) =>
    sessionActions(
      owner,
      async <T,>() =>
        ({
          ...owner,
          view: "conversation",
          page: {
            snapshotId: "s",
            complete: true,
            nextCursor: null,
            data: turns(0).map(({ items, ...turn }) => ({
              sourceThreadId: owner.threadId,
              sourceTurnId: turn.id,
              sourceItemId: items[0].id,
              sourceTurnStatus: turn.status,
              turn,
              item: items[0],
            })),
          },
        }) as T,
      async () => {
        throw Error("write");
      },
    );
  const position = signal("");
  return (
    <View style={{ flex: 1 }}>
      <Text>{position()}</Text>
      <ChatFeature
        demo={true}
        adapter={adapter}
        projectId="p"
        threadId="thread"
        restoreAnchor={{
          threadId: "thread",
          firstVisibleKey: "chat.turn/45/a",
          offsetPt: 12,
          atEnd: false,
        }}
        onAnchorChange={(a) => position.set(String(a.firstVisibleKey) + " " + a.offsetPt)}
        capabilities={{ canLoadHistory: true, canSend: false, canCheckReceipt: false }}
      />
    </View>
  );
}
mount(() => (
  <Window id="main" defaultSize={{ width: 900, height: 650 }}>
    <Fixture />
  </Window>
));
