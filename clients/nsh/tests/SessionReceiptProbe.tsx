import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { NativeSettingsView } from "../features/settings";
import { createSettingsSlice5AHost } from "./visual/settingsSlice5AFixtures";

const fx = createSettingsSlice5AHost();
const request = fx.host.settingsRequest;
const stage = signal("");
let resume: () => void;
let original = "";
let save = false;
fx.host.settingsRequest = async (target, call) => {
  const cmd = call.params.command;
  const id = String((call.params.request as { requestId?: string })?.requestId);
  if (cmd === "configure") {
    original = id;
    if (!save) throw Error("Dropped");
  }
  if (cmd === "configure" || cmd === "reconcile") {
    await new Promise<void>((resolve) => {
      resume = resolve;
      stage.set("waiting-" + cmd);
    });
    if (cmd === "reconcile" && id === original) {
      return {
        outcomes: {
          [id]: {
            method: "areal/thread/configure",
            threadId: "thread",
            accepted: false,
            status: "failed",
          },
        },
      };
    }
  }
  const result = await request(target, call);
  if (cmd === "manage" && target.threadId === "thread" && stage() === "released")
    stage.set("refreshed");
  return result;
};

mount(() => (
  <Window id="main" title="Session receipts">
    <View style={{ flex: 1 }}>
      <Button
        testID="delaySave"
        onPress={() => {
          save = true;
        }}
      >
        Delay save
      </Button>
      <Button
        testID="release"
        onPress={() => {
          stage.set("released");
          resume();
        }}
      >
        Release
      </Button>
      <Text>{stage}</Text>
      <NativeSettingsView
        host={fx.host}
        snapshot={{
          sourceId: "example",
          librarySettings: fx.librarySettings,
          projects: [
            {
              ...fx.projects[0],
              threads: [
                { threadId: "thread", title: "A" },
                { threadId: "b", title: "B" },
              ],
            },
          ],
        }}
        appearance={{ theme: "system", uiFontSize: 14 }}
        locale="en"
        initialPage="session"
        storage={fx.storage}
        onAppearanceChange={() => {}}
      />
    </View>
  </Window>
));
