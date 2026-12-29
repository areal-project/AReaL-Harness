import { mount, View } from "nsh";
import { Button } from "nsh/base";
import { Window } from "nsh/desktop";
import { ChatFeature, type ChatComposerHandle } from "../features/chat/ChatFeature";
import { createDeterministicTestAdapter } from "../transports/localHostTransport";

let composer: ChatComposerHandle | null;
mount(() => (
  <Window id="main" defaultSize={{ width: 900, height: 800 }}>
    <View style={{ flex: 1 }}>
      <Button testID="cite" onPress={() => {
        composer?.attachBrowserElement("areal://blob/" + "b".repeat(64), { rect: "0,0 1×1" });
      }}>Cite</Button>
      <ChatFeature demo adapter={createDeterministicTestAdapter()} projectId="p" threadId="thread"
        onComposerObserver={handle => { composer = handle; }}
        capabilities={{ canLoadHistory: true, canSend: true, canCheckReceipt: false }} />
    </View>
  </Window>
));
