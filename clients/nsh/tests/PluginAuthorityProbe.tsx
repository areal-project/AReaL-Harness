import { mount, signal, View } from "nsh";
import { Button } from "nsh-longbridge";
import { Window } from "nsh/desktop";
import { NativeSettingsView } from "../features/settings";
import { createSettingsWorkbenchFixture } from "./visual/settingsWorkbenchFixtures";

const fx = createSettingsWorkbenchFixture();
const authority = fx.host.authority!()!;
const access = signal<"unknown" | "read" | "write">("unknown");
fx.host.authority = () => access() === "unknown" ? undefined : {
  ...authority,
  capabilities: {
    ...authority.capabilities,
    writeMethods: access() === "write" ? authority.capabilities.writeMethods : [],
  },
};
mount(() => (
  <Window id="main" title="Plugins" defaultSize={{width: 1200, height: 840}}>
    <View style={{flex: 1}}>
      <Button testID="read" onPress={() => access.set("read")}>Read</Button>
      <Button testID="write" onPress={() => access.set("write")}>Write</Button>
      <NativeSettingsView host={fx.host} initialPage="plugins"
        snapshot={{projects: fx.projects, activeTarget: null, librarySettings: {}}}
        appearance={{theme: "light", uiFontSize: 14}} onAppearanceChange={() => {}} />
    </View>
  </Window>
));
