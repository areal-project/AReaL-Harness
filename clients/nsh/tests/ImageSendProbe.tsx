import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { ChatFeature } from "../features/chat/ChatFeature";
import { COMPOSER_PROJECT, createActiveComposerFixture } from "./visual/composerFixtures";

const fixture = createActiveComposerFixture({ threadId: "image-send" });
const host = fixture.host;
const actions = host.actions!;
const uri = "areal://blob/" + "7".repeat(64);
const phase = signal("idle");
let release: () => void;
let decode: () => void;
let image: { mimeType: string; totalBytes: number; chunks: string[] };
host.actions = identity => ({
  ...actions(identity),
  async upload(file) {
    image = { mimeType: file.mimeType, totalBytes: file.sizeBytes, chunks: file.chunks };
    return { type: "image", name: file.name, mimeType: file.mimeType, url: uri };
  },
  async preview(target) {
    if (target.uri !== uri || !target.artifact) throw Error("Wrong artifact");
    await new Promise<void>(resolve => { decode = resolve; phase.set("decode"); });
    return image;
  },
});
host.sendTurn = async request => {
  if (request.attachments?.[0]?.url !== uri || request.expectedTurnId) throw Error("Wrong send");
  await new Promise<void>(resolve => { release = resolve; phase.set("ack"); });
  phase.set("publish");
  return { outcome: "accepted", turnId: "published" };
};
function publish() {
  const id = "published";
  fixture.patch({
    order: ["turn-c-1", id],
    turns: [{ id, head: { id, status: "inProgress" }, order: ["photo"],
      items: [{ id: "photo", value: { id: "photo", type: "userMessage", content: [
        { type: "text", text: "Review the icon" },
        { type: "image", name: "icon-1024.png", mimeType: "image/png", url: uri, sizeBytes: image.totalBytes },
      ] } }] }],
  });
}
mount(() => (
  <Window id="main" title="Image send">
    <View class="flex-1 bg-background">
      {() => phase() === "ack" ? <Button testID="ack" onPress={() => release()}>Accept</Button>
        : phase() === "publish" ? <Button testID="publish" onPress={publish}>Publish</Button>
        : phase() === "decode" ? <Button testID="decode" onPress={() => { phase.set("done"); decode(); }}>Decode</Button>
        : null}
      <ChatFeature adapter={host} host={host} projectId={COMPOSER_PROJECT.projectId} projectAlias={COMPOSER_PROJECT.alias}
        threadId="image-send" capabilities={{ canSend: true, canInterrupt: true, canApprove: true,
          canLoadHistory: true, canCheckReceipt: true }} />
    </View>
  </Window>
));
