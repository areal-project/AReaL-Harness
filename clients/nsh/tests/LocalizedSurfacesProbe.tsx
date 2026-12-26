import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { uiLocale } from "../shared/i18n";
import { SidePane } from "../features/side/SidePane";
import { BrowserPane } from "../features/browser/BrowserPane";
import { ReviewPane } from "../features/diff/Review";
import { NativeSettingsView } from "../features/settings";
import { ComposerPermissionPanel } from "../features/chat/ComposerControls";
import { permissionMenu } from "../features/chat/composer/catalog";
import { createMockWorkbenchHost } from "./NativeSettingsTasksProbe";
import { makeComposerCatalog } from "./visual/composerFixtures";

mount(() => {
  uiLocale.set("zh-CN");
  const host = createMockWorkbenchHost();
  const page = signal("side");
  const close = () => page.set("closed");
  const target = { projectId: "p", threadId: "t" };
  return (
    <Window id="main" title="测试">
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row" }}>
          {["side", "review", "browser", "approval", "settings"].map((name, index) =>
            <Button testID={"show." + name} onPress={() => page.set(name)}>{String(index)}</Button>)}
        </View>
        {() => {
          switch (page()) {
            case "side": return <SidePane host={host} target={target} close={close} />;
            case "review": return <ReviewPane host={{ async request<T>() {
              return { token: "snapshot", files: [] } as T;
            } }} project={{ projectId: "p" }} target={target} turns={[]} close={close} />;
            case "browser": return <BrowserPane close={close} />;
            case "approval": return <ComposerPermissionPanel open={() => true} value={() => "autoReview"}
              menu={() => permissionMenu(makeComposerCatalog({ fullAccessAvailable: true }).features)}
              onSelect={close} onClose={close} />;
            case "settings": return <NativeSettingsView host={host} snapshot={{ projects: [], librarySettings: {} }}
              locale="zh-CN" appearance={{ theme: "system", uiFontSize: 14 }} initialPage="appearance"
              onAppearanceChange={() => {}} onEscape={close} />;
            default: return <Text testID="closed">已关闭</Text>;
          }
        }}
      </View>
    </Window>
  );
});
