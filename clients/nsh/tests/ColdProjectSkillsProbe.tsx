import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { NativeSettingsView } from "../features/settings";
import { createSettingsWorkbenchFixture } from "./visual/settingsWorkbenchFixtures";

const fx = createSettingsWorkbenchFixture({ stoppedProject: true });
const read = fx.host.workbenchRead!;
const managedLog = signal("managed=0 last=none");
let managedCount = 0;
let lastKind = "none";
const projectState = signal<"stopped" | "running">("stopped");

fx.host.workbenchRead = async <T,>(...args: Parameters<typeof read>) => {
  const [method, params] = args;
  if (method === "manage.read" && params?.operation === "skills") {
    managedCount += 1;
    lastKind = params.threadId
      ? `thread:${String(params.threadId)}`
      : params.agentProfile
        ? `profile:${String((params.agentProfile as { id?: string }).id ?? "")}`
        : "empty";
    managedLog.set(`managed=${managedCount} last=${lastKind}`);
    if (projectState() === "stopped" || params.threadId) {
      throw Error("RESOURCE_UNAVAILABLE");
    }
  }
  return read<T>(...args);
};

mount(() => (
  <Window id="main">
    <View style={{ flex: 1 }}>
      <Text testID="probe.managedSkillsMeta">{managedLog}</Text>
      <Button testID="probe.warmProject" onPress={() => projectState.set("running")}>
        Warm project
      </Button>
      <NativeSettingsView
        host={fx.host}
        initialPage="plugins"
        locale="en"
        snapshot={{
          get projects() {
            const running = projectState() === "running";
            return fx.projects.map((p) =>
              running
                ? { ...p, state: "running", serviceGeneration: "svc-s3-warm" }
                : { ...p, state: "stopped", serviceGeneration: undefined },
            );
          },
          activeTarget: null,
          librarySettings: {},
          sourceId: "src-s3",
          nativeDesktop: true,
        }}
        appearance={{ theme: "light", uiFontSize: 14 }}
        onAppearanceChange={() => {}}
      />
    </View>
  </Window>
));
