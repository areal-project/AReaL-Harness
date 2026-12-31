import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { NativeSettingsView } from "../features/settings";
import { createSettingsWorkbenchFixture } from "./visual/settingsWorkbenchFixtures";

const fx = createSettingsWorkbenchFixture();
const read = fx.host.workbenchRead!;
const projectAState = signal<"running" | "stopped">("running");
const pendingA = signal(0);
const resolvedA = signal(0);
const managedA = signal(0);
const managedB = signal(0);

const deferredA: Array<(profiles: Array<{ id: string; revision: string }>) => void> = [];

fx.host.composerModels = async (projectId: string, serviceGeneration: string) => {
  if (projectId === "proj-areal") {
    const profiles = await new Promise<Array<{ id: string; revision: string }>>((resolve) => {
      deferredA.push(resolve);
      pendingA.set(pendingA() + 1);
    });
    return {
      projectId,
      serviceGeneration,
      gatewayGeneration: "gw-s3-1",
      grantRevision: 1,
      models: [],
      profiles,
    } as never;
  }
  return {
    projectId,
    serviceGeneration,
    gatewayGeneration: "gw-s3-1",
    grantRevision: 1,
    models: [],
    profiles: [{ id: "profile-b", revision: "rev-b" }],
  } as never;
};

fx.host.workbenchRead = async <T,>(...args: Parameters<typeof read>) => {
  const [method, params, target] = args as [
    string,
    Record<string, unknown> | undefined,
    { projectId?: string } | undefined,
  ];
  if (method === "manage.read" && params?.operation === "skills") {
    const profileId = (params.agentProfile as { id?: string } | undefined)?.id;
    const targetProjectId = target?.projectId ?? String(params.projectId ?? "");
    if (targetProjectId === "proj-areal" || profileId === "profile-a") {
      managedA.set(managedA() + 1);
      throw Error("Command failed on Host.");
    }
    if (targetProjectId === "proj-empty" || profileId === "profile-b") {
      managedB.set(managedB() + 1);
      throw Error("Command failed on Host.");
    }
  }
  return read<T>(...args);
};

const flushDeferredA = (profiles: Array<{ id: string; revision: string }>) => {
  const batch = deferredA.splice(0, deferredA.length);
  for (const resolve of batch) resolve(profiles);
  void Promise.resolve()
    .then(() => Promise.resolve())
    .then(() => {
      resolvedA.set(resolvedA() + batch.length);
    });
};

mount(() => (
  <Window id="main">
    <View style={{ flex: 1 }}>
      <Text testID="probe.meta">
        {() =>
          `stateA=${projectAState()} pendingA=${pendingA()} resolvedA=${resolvedA()} managedA=${managedA()} managedB=${managedB()}`
        }
      </Text>
      <Button testID="probe.stopA" onPress={() => projectAState.set("stopped")}>
        Stop A
      </Button>
      <Button
        testID="probe.resolveAValid"
        onPress={() => flushDeferredA([{ id: "profile-a", revision: "rev-a" }])}
      >
        Resolve A valid
      </Button>
      <Button testID="probe.resolveAEmpty" onPress={() => flushDeferredA([])}>
        Resolve A empty
      </Button>
      <NativeSettingsView
        host={fx.host}
        initialPage="plugins"
        locale="en"
        snapshot={{
          get projects() {
            const runningA = projectAState() === "running";
            return fx.projects.map((p) =>
              p.projectId === "proj-areal"
                ? runningA
                  ? { ...p, state: "running", serviceGeneration: "svc-s3-warm-a" }
                  : { ...p, state: "stopped", serviceGeneration: undefined }
                : { ...p, state: "running", serviceGeneration: "svc-s3-warm-b" },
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
