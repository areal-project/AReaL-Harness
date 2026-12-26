import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { ChatFeature } from "../features/chat/ChatFeature";
import { WINDOW_BACKDROP } from "../ui-kit/design";
import { RICH_OWNER, createRichChatFixture } from "./visual/chatStreamFixtures";

const fixture = createRichChatFixture({
  failDeferredBody: true,
  unavailableFiles: true,
});

mount(() => (
  <Window
    id="main"
    title="Unavailable & Deferred Error Probe"
    backdrop={WINDOW_BACKDROP}
    defaultSize={{ width: 980, height: 760 }}
  >
    <ChatFeature
      demo={false}
      adapter={fixture.adapter}
      projectId={RICH_OWNER.projectId}
      threadId={RICH_OWNER.threadId}
      capabilities={{
        canSend: true,
        canInterrupt: true,
        canApprove: true,
        canLoadHistory: true,
        canCheckReceipt: true,
      }}
    />
  </Window>
));
