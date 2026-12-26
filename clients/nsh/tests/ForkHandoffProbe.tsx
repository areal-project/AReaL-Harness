import { mount, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { AppShell } from "../app-shell/AppShell";
import { ChatFeature } from "../features/chat/ChatFeature";
import { createDeterministicTestAdapter } from "../transports/localHostTransport";

const adapter = createDeterministicTestAdapter();
adapter.liveServiceGeneration = () => "svc-1";
mount(() => (
  <Window id="main" title="Fork handoff">
    <AppShell
      demo
      adapter={adapter}
      slots={{
        chat: (props) => (
          <View style={{ flex: 1 }}>
            <Button
              testID="handoff"
              onPress={() =>
                props.onOpenForkThread?.({
                  projectId: props.projectId,
                  sourceThreadId: props.threadId,
                  threadId: "new-child",
                  requestId: "fork-1",
                })
              }
            >
              Fork
            </Button>
            <ChatFeature {...props} />
          </View>
        ),
      }}
    />
  </Window>
));
