import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { NativeSettingsView } from "../features/settings";
import type { SettingsPageId } from "../features/settings/copy";
import { WINDOW_BACKDROP } from "../ui-kit/design";
import {
  createSettingsWorkbenchFixture,
  type SettingsWorkbenchFixtureOptions,
} from "./visual/settingsWorkbenchFixtures";

export function mountSettingsWorkbenchProbe(
  initialPage: SettingsPageId,
  options: SettingsWorkbenchFixtureOptions = {},
) {
  const fx = createSettingsWorkbenchFixture(options);
  const triedSkill = signal("");
  mount(() => (
    <Window
      id="main"
      title="AReaL Settings Workbench Probe"
      backdrop={WINDOW_BACKDROP}
      defaultSize={{ width: 1160, height: 820 }}
    >
      <View style={{ flex: 1 }}>
        <NativeSettingsView
          host={fx.host}
          snapshot={{
            projects: fx.projects,
            activeTarget: fx.projects[0]?.threads[0]
              ? {
                  projectId: fx.projects[0].projectId,
                  threadId: fx.projects[0].threads[0].threadId,
                }
              : null,
            librarySettings: {},
            sourceId: "src-s3",
            nativeDesktop: fx.nativeDesktop,
          }}
          appearance={{ theme: "light", uiFontSize: 14 }}
          locale="en"
          initialPage={initialPage}
          readOnly={options.readOnly}
          onAppearanceChange={() => {}}
          onPickFolder={async () => "/workspace/marketplaces/picked-local"}
          onTrySkillInDraft={(binding) => {
            triedSkill.set(binding.text);
          }}
        />
        {() =>
          triedSkill() ? (
            <Text testID="probe.triedSkill">{triedSkill()}</Text>
          ) : null
        }
      </View>
    </Window>
  ));
  return fx;
}
