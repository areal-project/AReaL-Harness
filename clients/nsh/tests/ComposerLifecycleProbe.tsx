import { Text, View, cleanup, keymap, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { ChatFeature } from "../features/chat/ChatFeature";
import type { WorkbenchReadMethod } from "../features/chat/types";
import { uiLocale } from "../shared/i18n";
import { COMPOSER_PROJECT, createActiveComposerFixture } from "./visual/composerFixtures";

const fixture = createActiveComposerFixture({ threadId: "meter", running: true });
const read = fixture.host.workbenchRead!;
const event = signal("");
const actions = fixture.host.actions!;
let loseStop = false, connectionId = "conn-comp-1", attempts = 0;
fixture.host.connectionIdentity = () => ({ connectionId, generation: "gateway" });
fixture.host.readFrozenReceipt = async (_, commandId) => {
  event.set("missing:" + connectionId + ":" + attempts);
  return { commandId, admissionState: "notFound", submissionUnknown: true };
};
fixture.host.actions = id => ({ ...actions(id), interrupt: async turn => {
  attempts++;
  if (loseStop) throw Error("lost");
  event.set("stop:" + turn);
} });
const write = fixture.host.workbenchWrite!;
fixture.host.workbenchWrite = async <T,>(...args: Parameters<typeof write>) => {
  const request = args[1].request as { expectedTurnId: string; expectedConfigRevision: number };
  event.set([args[1].command, request.expectedTurnId, request.expectedConfigRevision].join(":"));
  return { ...await write<T>(...args), receipt: {
    turn: { id: "resumed", status: "inProgress", continuedFromTurnId: request.expectedTurnId },
  } as T };
};
const reads = signal(0);
const opens = signal(0);
const openThread = fixture.host.openThread;
fixture.host.openThread = (...args) => {
  opens.set(opens() + 1);
  return openThread(...args);
};
let release: (() => void) | undefined;
let hold = false;
let releaseInspect: (() => void) | undefined;
let mismatch = false;
let failContextOnce = false;
fixture.host.workbenchRead = async <T,>(method: WorkbenchReadMethod, params?: Record<string, unknown>) => {
  const response = await read<T>(method, params);
  const operation = (params?.request as { operation?: string })?.operation;
  if (operation === "inspect" && !releaseInspect) {
    await new Promise<void>(resolve => { releaseInspect = resolve; });
  }
  if (operation === "context") {
    reads.set(reads() + 1);
    if (hold) {
      hold = false;
      await new Promise<void>(resolve => { release = resolve; });
    }
    if (failContextOnce) {
      failContextOnce = false;
      throw Error("Context changed");
    }
    if (mismatch) return { threadId: "wrong-thread" } as T;
  }
  return response;
};

mount(() => {
  // 不通过外点关闭面板，单独触发订阅和能力变化。
  cleanup(keymap.bind("mod+4", () => { loseStop = true; }, { when: "always" }));
  cleanup(keymap.bind("mod+5", () => { loseStop = false; connectionId = "next"; }, { when: "always" }));
  cleanup(keymap.bind("mod+1", () => fixture.setModel("missing"), { when: "always" }));
  cleanup(keymap.bind("mod+2", () => {
    fixture.setUsageMode("unlimited");
    fixture.patch({ turns: [] }, 2);
  }, { when: "always" }));
  cleanup(keymap.bind("mod+3", () => release?.(), { when: "always" }));
  return (
    <Window id="main" title="Composer lifecycle" defaultSize={{ width: 1120, height: 860 }}>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row", gap: 4 }}>
          <Text>{event}</Text>
          <Button testID="paused" onPress={() => fixture.patch({
            turns: [{ id: "turn-c-running", head: { id: "turn-c-running", status: "interrupted", interruption: "userPause" }, items: [] }],
          })}>Pause</Button>
          <Text>{() => "reads:" + reads()}</Text>
          <Text>{() => "opens:" + opens()}</Text>
          <Button testID="inspect" onPress={() => releaseInspect?.()}>Inspect</Button>
          <Button testID="hold" onPress={() => { hold = true; }}>Hold</Button>
          <Button testID="release" onPress={() => release?.()}>Release</Button>
          <Button testID="wrong" onPress={() => { uiLocale.set("zh-CN"); mismatch = true; }}>Wrong</Button>
          <Button testID="failOnce" onPress={() => { failContextOnce = true; }}>FailOnce</Button>
          <Button testID="unlimited" onPress={() => fixture.setUsageMode("unlimited")}>Unlimited</Button>
          <Button testID="finish" onPress={() => fixture.patch({
            turns: [{ id: "turn-c-running", head: { id: "turn-c-running", status: "completed" }, items: [] }],
          })}>Finish</Button>
          <Button testID="stop" onPress={() => {
            fixture.host.composerLive = () => false;
            fixture.patch({ turns: [] }, 2);
          }}>Stop</Button>
          <Button testID="restore" onPress={() => fixture.setModel("gpt-5.4")}>Restore</Button>
        </View>
        <ChatFeature adapter={fixture.host} host={fixture.host} projectId={COMPOSER_PROJECT.projectId}
          projectAlias={COMPOSER_PROJECT.alias} threadId="meter"
          capabilities={{ canSend: true, canInterrupt: true, canApprove: true, canLoadHistory: true, canCheckReceipt: true }} />
      </View>
    </Window>
  );
});
