import { mount, signal, View } from "nsh";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "nsh-longbridge";
import { Window } from "nsh/desktop";
import { SurfaceButton } from "../ui-kit/SurfacePrimitives";
import { Notices, notify } from "../ui-kit/Workbench";

mount(() => {
  const settings = signal(true);
  const modal = signal(false);
  return (
    <Window id="main" title="Main">
      <View style={{ paddingTop: 160 }}>
        <SurfaceButton label="Both" onPress={() => {
          notify(() => "Main saved");
          notify(() => "Settings saved", "native-settings");
        }} />
        <SurfaceButton label="Open" onPress={() => settings.set(true)} />
        <SurfaceButton label="Fail" onPress={() => {
          modal.set(true);
          notify(() => "Main error");
        }} />
        <Notices />
        {() => settings() ? (
          <Window id="native-settings" title="Settings" defaultSize={{ width: 640, height: 480 }} onOpenChange={e => settings.set(e.open)}>
            <View style={{ flex: 1 }}>
              <Notices windowId="native-settings" />
              <Dialog open={modal()} onOpenChange={e => modal.set(e.open)}>
                <DialogContent>
                  <DialogHeader><DialogTitle>Add MCP Server</DialogTitle></DialogHeader>
                </DialogContent>
              </Dialog>
            </View>
          </Window>
        ) : null}
      </View>
    </Window>
  );
});
