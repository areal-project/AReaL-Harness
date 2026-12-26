import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "../../app-shell/AppShell";
import { ChatFeature } from "../../features/chat/ChatFeature";
import { createDeterministicTestAdapter } from "../../transports/localHostTransport";
import { WINDOW_BACKDROP } from "../../ui-kit/design";

const adapter = createDeterministicTestAdapter();
const open = adapter.openThread;
adapter.openThread = async (project, thread) => {
  const session = await open(project, thread);
  const code = [
    "export function visibleRows(rows, viewport) {",
    "  const intersects = row => row.bottom > viewport.top && row.top < viewport.bottom;",
    "  return rows.filter(intersects);",
    "}",
    "",
    "const selected = visibleRows(messages, bounds);",
    "const keys = selected.map(row => row.id);",
    "console.log(keys);",
  ];
  const messages = [
    "Review the transcript after resizing the window.",
    "Keep the first visible row in view.",
    "Scrolling should preserve the reading position.",
    "Use the viewport to filter the visible messages.",
    "### Visible messages\n\nThe first and last rows can be partially visible. Include both in the result.\n\n```ts\n" + code.join("\n") + "\n```",
    "### Resize checks\n\n- Keep the editor reachable\n- Preserve the selection\n- Check both color schemes",
    "What happens when the conversation grows?",
    "Only mounted rows need layout. Keep their stable keys and the fractional offset.",
    "The input should remain below the transcript.",
    "Return to the newest message when finished.",
  ];
  session.snapshot = {
    thread: { id: thread, turns: messages.map((text, i) => ({
      id: String(i), status: "completed", items: [{ id: "answer", type: "agentMessage", text }],
    })) },
    history: { view: "own", complete: true },
  };
  return session;
};

mount(() => (
  <Window id="main" title="AReaL Harness NSH" backdrop={WINDOW_BACKDROP}>
    <AppShell adapter={adapter} demo={true} slots={{
      chat: (props) => <ChatFeature {...props} restoreAnchor={{
        threadId: props.threadId, firstVisibleKey: "chat.turn/3/answer", offsetPt: 12, atEnd: false,
      }} />,
    }} />
  </Window>
));
