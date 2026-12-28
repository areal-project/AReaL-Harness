import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { NativeSettingsView } from "../features/settings";
import { createSettingsWorkbenchFixture } from "./visual/settingsWorkbenchFixtures";

const fx = createSettingsWorkbenchFixture();
mount(() => <Window id="main">
  <NativeSettingsView host={fx.host} locale="zh-CN" initialPage="models"
    snapshot={{ projects: fx.projects, activeTarget: null, librarySettings: {}, sourceId: "src-s3" }}
    appearance={{ theme: "system", uiFontSize: 14 }} onAppearanceChange={() => {}} />
</Window>);
