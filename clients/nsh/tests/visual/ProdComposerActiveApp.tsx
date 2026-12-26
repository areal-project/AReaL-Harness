import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { ChatFeature } from "../../features/chat/ChatFeature";
import { WINDOW_BACKDROP } from "../../ui-kit/design";
import { COMPOSER_PROJECT, createActiveComposerFixture } from "./composerFixtures";

const { host } = createActiveComposerFixture({
  threadId: "thread-visual-active",
  planMode: true,
  usageMode: "ready",
});

mount(() => (
  <Window
    id="main"
    title="AReaL Harness · Composer Active Controls"
    backdrop={WINDOW_BACKDROP}
    defaultSize={{ width: 1120, height: 860 }}
  >
    <ChatFeature
      adapter={host}
      host={host}
      projectId={COMPOSER_PROJECT.projectId}
      projectAlias={COMPOSER_PROJECT.alias}
      threadId="thread-visual-active"
      initialComposerOverlay="model"
      projectThreads={[
        { threadId: "thread-visual-active", title: "Native Composer Migration" },
        { threadId: "thread-prev-1", title: "Chat Stream Parity Audit" },
      ]}
      onOpenModelsSettings={() => {}}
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
