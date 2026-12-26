import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { ChatFeature } from "../../features/chat/ChatFeature";
import { WINDOW_BACKDROP } from "../../ui-kit/design";
import { RICH_OWNER, createRichChatFixture } from "./chatStreamFixtures";

const fixture = createRichChatFixture();

mount(() => (
  <Window
    id="main"
    title="NSH Rich Chat Stream"
    backdrop={WINDOW_BACKDROP}
    defaultSize={{ width: 1120, height: 860 }}
  >
    <ChatFeature
      demo={false}
      adapter={fixture.adapter}
      projectId={RICH_OWNER.projectId}
      threadId={RICH_OWNER.threadId}
      clipboardWriter={fixture.clipboardWriter}
      restoreAnchor={{
        threadId: RICH_OWNER.threadId,
        firstVisibleKey: "chat.turn/turn-history-1/u-0",
        offsetPt: 0,
        atEnd: false,
      }}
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
