import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { ChatFeature } from "../features/chat/ChatFeature";
import { WINDOW_BACKDROP } from "../ui-kit/design";
import { DECISION_OWNER, createDecisionFixture } from "./visual/chatStreamFixtures";

const fixture = createDecisionFixture({
  rememberAllowed: false,
  submitMode: "unknown",
  receiptOutcome: "accepted",
});

mount(() => (
  <Window
    id="main"
    title="Decision Edge Probe"
    backdrop={WINDOW_BACKDROP}
    defaultSize={{ width: 980, height: 760 }}
  >
    <ChatFeature
      demo={false}
      adapter={fixture.adapter}
      projectId={DECISION_OWNER.projectId}
      threadId={DECISION_OWNER.threadId}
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
