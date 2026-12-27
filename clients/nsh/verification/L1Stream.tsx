import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { ChatFeature } from "../features/chat/ChatFeature";
import { COMPOSER_PROJECT, createActiveComposerFixture } from "../tests/visual/composerFixtures";
const fixture = createActiveComposerFixture({ running: true, completedTurns: 12 });
mount(() => (
    <Window id="main" title="Stream">
        <Button
            testID="append"
            onPress={() =>
                fixture.patch({
                    turns: [
                        { id: "turn-c-running", items: [{ id: "a-c-2", textAppend: " tick" }] },
                    ],
                })
            }
        >
            Append
        </Button>
        <ChatFeature
            adapter={fixture.host}
            host={fixture.host}
            projectId={COMPOSER_PROJECT.projectId}
            projectAlias={COMPOSER_PROJECT.alias}
            threadId="thread-composer-1"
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
