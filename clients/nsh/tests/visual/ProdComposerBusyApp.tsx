import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { ChatFeature, type ChatComposerHandle } from "../../features/chat/ChatFeature";
import { WINDOW_BACKDROP } from "../../ui-kit/design";
import { COMPOSER_PROJECT, createActiveComposerFixture } from "./composerFixtures";

const { host } = createActiveComposerFixture({
  threadId: "thread-visual-busy",
  running: true,
  withQueue: true,
  usageMode: "ready",
});

let pastedOnce = false;

mount(() => (
  <Window
    id="main"
    title="AReaL Harness · Composer Busy Queue & Triggers"
    backdrop={WINDOW_BACKDROP}
    defaultSize={{ width: 1120, height: 860 }}
  >
    <ChatFeature
      adapter={host}
      host={host}
      projectId={COMPOSER_PROJECT.projectId}
      projectAlias={COMPOSER_PROJECT.alias}
      threadId="thread-visual-busy"
      projectThreads={[
        { threadId: "thread-visual-busy", title: "Live Verification Suite" },
        { threadId: "thread-prev-2", title: "Slice 1 Visual Audit" },
      ]}
      onComposerObserver={(handle: ChatComposerHandle | null) => {
        if (handle && !pastedOnce) {
          pastedOnce = true;
          handle.pasteText(
            "Line 1: Verify native Composer queue reorder permutation\n" +
              "Line 2: Verify inline edit disabled for attachments\n" +
              "Line 3: Verify dual Stop + Send buttons while turn is running\n" +
              "Line 4: Verify pasted-text lossless expand back into input\n" +
              "Line 5: Verify truncated badge and plugin error notice in candidate menu\n" +
              "Line 6: End of long pasted verification snippet.",
          );
        }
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
