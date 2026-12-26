import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { ChatFeature } from "../features/chat/ChatFeature";
import { createDeterministicTestAdapter } from "../transports/localHostTransport";

const adapter = createDeterministicTestAdapter();
const open = adapter.openThread;
adapter.openThread = async (project, thread) => {
  const session = await open(project, thread);
  session.snapshot = {
    thread: {
      id: thread,
      turns: [
        {
          id: "failed",
          status: "failed",
          items: [
            {
              id: "user",
              type: "userMessage",
              content: [{ type: "text", text: "ResourceExhausted" }],
            },
          ],
          error: {
            message: "ResourceExhausted",
            outcome: { code: "RUNTIME_SCOPE_EXHAUSTED" },
          },
        },
        {
          id: "empty",
          status: "failed",
          items: [],
          error: { message: "HARNESS_INTERNAL_ERROR" },
        },
        { id: "stop", status: "interrupted", items: [], error: { message: "cancelled" } },
      ],
    },
    history: { view: "own", complete: true },
  };
  return session;
};
mount(() => (
  <Window id="main" defaultSize={{ width: 900, height: 650 }}>
    <ChatFeature
      demo={false}
      adapter={adapter}
      projectId="p"
      threadId="thread"
      capabilities={{ canLoadHistory: true, canSend: false, canCheckReceipt: false }}
    />
  </Window>
));
