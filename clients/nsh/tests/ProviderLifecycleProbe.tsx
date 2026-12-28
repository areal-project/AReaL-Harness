import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { NativeSettingsView } from "../features/settings";
import { createSettingsWorkbenchFixture } from "./visual/settingsWorkbenchFixtures";

const fixture = createSettingsWorkbenchFixture({ pendingApply: true });
let fail = false;
const saved = signal("");
const write = fixture.host.workbenchWrite!;
let hold = false;
let release: (() => void) | undefined;
fixture.host.workbenchWrite = async (method, params, opts) => {
  if ((params.operation === "save" || params.operation === "saveAndApply") && params.apiKey === "replacement") saved.set("replacement received");
  if (fail) throw Object.assign(new Error("Failed operation " + params.operation), {
    commandId: opts.commandId, submissionUnknown: false,
  });
  if (params.operation === "default") {
    const model = params.model as { providerId: string; modelId: string };
    saved.set("default:" + model.providerId + "/" + model.modelId);
  }
  if (params.operation === "discover" && hold) {
    await new Promise<void>(resolve => { release = resolve; });
  }
  if (params.operation === "save" || params.operation === "saveAndApply") {
    const provider = params.provider as { enabled: boolean };
    saved.set(`save:${provider.enabled}:${params.authentication}`);
  }
  return write(method, params, opts);
};
mount(() => (
  <Window id="main" title="Provider lifecycle" defaultSize={{ width: 1160, height: 820 }}>
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row" }}>
        <Button testID="fail" onPress={() => { fail = true; }}>Fail</Button>
        <Button testID="hold" onPress={() => { hold = true; }}>Hold</Button>
        <Button testID="release" onPress={() => release?.()}>Release</Button>
        <Text>{saved}</Text>
      </View>
      <NativeSettingsView host={fixture.host}
        snapshot={{ projects: fixture.projects, activeTarget: null, librarySettings: {}, sourceId: "src-s3" }}
        appearance={{ theme: "light", uiFontSize: 14 }} locale="en" initialPage="models"
        onAppearanceChange={() => {}} />
    </View>
  </Window>
));
