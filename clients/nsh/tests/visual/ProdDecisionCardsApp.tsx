import { createActiveComposerFixture } from "./composerFixtures";
import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { ChatFeature } from "../../features/chat/ChatFeature";
import { WINDOW_BACKDROP } from "../../ui-kit/design";
import { DECISION_OWNER, createDecisionFixture } from "./chatStreamFixtures";

const { host } = createActiveComposerFixture({ threadId: DECISION_OWNER.threadId });
const fixture = createDecisionFixture({ rememberAllowed: true });

mount(() => (
  <Window
    id="main"
    title="NSH Structured Decision Cards"
    backdrop={WINDOW_BACKDROP}
    defaultSize={{ width: 1120, height: 860 }}
  >
    <ChatFeature
      demo={false}
      host={host}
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
