import { cleanup, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { Transcript } from "../features/chat/Transcript";
import { MermaidContext, loadRendererHtml } from "../features/chat/MermaidProvider";
import { MermaidPool } from "../features/chat/mermaidPool";
import { ExistingThreadWorkflow } from "../features/chat/workflows";
import type { ReadingSnapshot } from "../features/chat/types";
import { createRichChatFixture } from "./visual/chatStreamFixtures";

const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const vector = "data:image/svg+xml;base64,PHN2Zy8+";
function reading(source: string, status: string): ReadingSnapshot {
  return {
    threadId: "thread", freshness: "fresh", pendingUnknownCount: 0, canSend: true,
    turns: [{ id: "turn", status, items: [{ id: "a", type: "agentMessage", text: "```mermaid\n" + source + "\n```" }] }],
  };
}

mount(() => {
  const { adapter } = createRichChatFixture();
  const snapshot = signal(reading("graph LR", "inProgress"));
  const count = signal(0);
  const copied = signal("");
  const asset = signal("loading");
  let copies = 0;
  const pool = new MermaidPool(renderer => renderer?.ready(({ id, source }) => {
    count.update(n => n + 1);
    renderer.message(JSON.stringify(source === "invalid" ? { id, error: true } : { id, png, vector }));
  }));
  cleanup(() => pool.dispose());
  void loadRendererHtml().then(html => {
    asset.set(html.length > 1000000 && !/<script[^>]+src=/i.test(html) ? "offline" : "unexpected");
  }).catch(error => asset.set(String(error)));
  return (
    <Window id="main" title="Mermaid">
      <MermaidContext.Provider value={pool}>
        <View class="flex-1">
          <View class="flex-row">
            <Button testID="chunk" onPress={() => snapshot.set(reading("graph LR; A-->B", "inProgress"))}>Chunk</Button>
            <Button testID="settle" onPress={() => snapshot.set(reading("graph LR; A-->B", "completed"))}>Settle</Button>
            <Button testID="invalid" onPress={() => snapshot.set(reading("invalid", "completed"))}>Invalid</Button>
            <Text>{`requests=${count()}`}</Text>
            <Text>{asset()}</Text>
            <Text>{copied()}</Text>
          </View>
          <Transcript snapshot={snapshot} publish={snapshot.set} fail={error => { throw Error(error); }}
            workflow={new ExistingThreadWorkflow(adapter, "p", "thread")}
            chat={{ adapter, projectId: "p", threadId: "thread", capabilities: {
              canSend: true, canInterrupt: true, canApprove: true, canCheckReceipt: true, canLoadHistory: false,
            }, clipboardWriter: async text => {
              copied.set(text.trim());
              return ++copies === 1 ? "requested" : "written";
            } }} />
        </View>
      </MermaidContext.Provider>
    </Window>
  );
});
