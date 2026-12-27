import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { SurfaceButton } from "../ui-kit/SurfacePrimitives";
import { Notices, notify } from "../ui-kit/Workbench";

mount(() => {
  const settings = signal(true);
  return (
    <Window id="main" title="Main">
      <View style={{ paddingTop: 160 }}>
        <SurfaceButton label="Both" onPress={() => {
          notify(() => "Main saved");
          notify(() => "Settings saved", "native-settings");
        }} />
        <SurfaceButton label="Open" onPress={() => settings.set(true)} />
        <Notices />
        {() => settings() ? (
          <Window id="native-settings" title="Settings" onOpenChange={e => settings.set(e.open)}>
            <View style={{ flex: 1 }}><Notices windowId="native-settings" /></View>
          </Window>
        ) : null}
      </View>
    </Window>
  );
});
