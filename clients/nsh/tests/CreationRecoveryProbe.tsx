import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { DraftComposerView } from "../features/chat/DraftComposerView";
import { COMPOSER_PROJECT, createDraftWorktreeFixture } from "./visual/composerFixtures";

const { host } = createDraftWorktreeFixture();
const connection = signal("first");
const reads = signal(0), writes = signal(0), opened = signal(""), stop = signal("");
let timeout: () => void;
let accepted = false;
const authority = host.authority!;
host.authority = () => {
  const owner = authority()!;
  return { ...owner, capabilities: { ...owner.capabilities, canInterrupt: true } };
};
host.connectionIdentity = () => ({ connectionId: connection(), generation: "gw" });
host.liveServiceGeneration = () => accepted ? "new-core" : COMPOSER_PROJECT.serviceGeneration;
host.command = () => {
  writes.set(writes() + 1);
  return new Promise((_, reject) => {
    timeout = () => reject(Object.assign(Error("timeout"), { clientCode: "TIMEOUT", submissionUnknown: true }));
  });
};
host.readFrozenReceipt = async (_, commandId) => {
  reads.set(reads() + 1);
  return accepted ? {
    commandId, method: "session.create", target: { requestId: commandId },
    admissionState: "accepted", submissionUnknown: false, threadId: "created", turnId: "original",
  } : { commandId, admissionState: "notFound", submissionUnknown: true };
};
host.interruptAccepted = async (_, thread, generation, turn) => { stop.set(thread + "/" + turn + "/" + generation); };
mount(() => (
  <Window id="main" title="Draft recovery">
    <View class="flex-1">
      <View class="flex-row">
        <Button testID="timeout" onPress={() => timeout()}>Timeout</Button>
        <Button testID="miss" onPress={() => connection.set("second")}>Reconnect</Button>
        <Button testID="accept" onPress={() => { accepted = true; connection.set("third"); }}>Confirm</Button>
        <Text>{() => "requests/" + writes() + "/" + reads()}</Text>
        <Text>{opened}</Text><Text>{stop}</Text>
      </View>
      <DraftComposerView host={host} project={COMPOSER_PROJECT} projectName="Draft" sourceRoot="/workspace"
        healthyConnection={connection} onCreated={(target, draft) => { opened.set(target.threadId + "/" + draft); }} />
    </View>
  </Window>
));
