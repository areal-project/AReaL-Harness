import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { NativeSettingsView } from "../features/settings";
import { createSettingsWorkbenchFixture } from "./visual/settingsWorkbenchFixtures";

const fixture = createSettingsWorkbenchFixture();
const { host } = fixture;
const read = host.workbenchRead!;
const desktop = host.settingsDesktop!;
const counts = { catalog: 0, user: 0, project: 0, task: 0 };
const reads = signal("");
const publish = () => reads.set("reads " + Object.values(counts).join("/"));
let release: (() => void) | undefined;
host.workbenchRead = async <T,>(...args: Parameters<typeof read>) => {
  const [method, params] = args;
  if (method === "plugins.read" && params?.operation === "plugins") counts.catalog++;
  if (method === "manage.read" && params?.operation === "skills") counts.task++;
  publish();
  return read<T>(...args);
};
host.settingsDesktop = async (...args) => {
  const [, command, request] = args;
  if (command === "resources" && request.operation === "skills") {
    if (request.scope === "project") counts.project++;
    else {
      const revision = ++counts.user;
      publish();
      if (revision === 1) await new Promise<void>(resolve => { release = resolve; });
      const id = "standalone-" + revision;
      return { revision, data: [{ id, name: id, scope: "user", enabled: true }] };
    }
    publish();
  }
  return desktop(...args);
};
mount(() => (
  <Window id="main">
    <View style={{ flex: 1 }}>
      <Text>{reads}</Text>
      <Button testID="release" onPress={() => release?.()}>Release</Button>
      <NativeSettingsView host={host} initialPage="plugins" locale="en"
        snapshot={{ projects: fixture.projects, activeTarget: null, librarySettings: {}, sourceId: "src-s3" }}
        appearance={{ theme: "light", uiFontSize: 14 }} onAppearanceChange={() => {}} />
    </View>
  </Window>
));
