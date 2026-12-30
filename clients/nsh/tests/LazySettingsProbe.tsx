import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { NativeSettingsView } from "../features/settings";
import { createSettingsSlice5AHost } from "./visual/settingsSlice5AFixtures";

const { host, projects, storage } = createSettingsSlice5AHost();
const mode = signal<"stopped" | "ready" | "empty">("stopped");
const failures = signal(false);
const events = signal<string[]>([]);
const log = (event: string) => events.update(entries => [...entries, event]);
const fail = (code: string): never => { throw Object.assign(Error(code), { code }); };
let releaseCatalog: (() => void) | undefined;
const catalog = new Promise<void>(resolve => { releaseCatalog = resolve; });
host.activateProject = async (id, current) => {
  log("activate:" + id);
  if (failures()) fail("WORKSPACE_MISSING");
  if (current && !current()) fail("TARGET_CHANGED");
  mode.set("ready");
  return { ...host.connectionIdentity()!, serviceGeneration: "service" };
};
host.workbenchRead = async <T,>(method: string, params: Record<string, unknown> = {}) => {
  log(String(params.operation ?? method));
  if (method === "manage.read") fail("RESOURCE_UNAVAILABLE");
  if (params.operation === "plugins") {
    await catalog;
    if (failures()) fail("FORBIDDEN");
    return { revision: 1, marketplaces: [], errors: [], data: [
      { id: "review", name: "Review", installed: true, enabled: true },
    ] } as T;
  }
  if (params.operation === "mcp") return new Promise<T>(() => {});
  return {} as T;
};
const request = host.settingsRequest;
host.settingsRequest = async (target, call) => {
  const { method, params } = call;
  const operation = (params.request as {operation?: string})?.operation ?? params.operation;
  log(String(operation ?? method));
  if (failures() && (method === "diagnostics.healthSummary" || method === "browser.runtime.status"))
    fail("FORBIDDEN");
  if ((operation === "inspect" || operation === "server" || method.startsWith("browser.profile.")) &&
      (mode() !== "ready" || target.serviceGeneration !== "service")) fail("RESOURCE_UNAVAILABLE");
  if (method === "trajectory.read") return { records: [
    { id: "01234567-89ab-4cde-8012-3456789abcde", status: "failed", error: "abcdef1234567890" },
    { id: "aabbccdd22334455", status: "uploaded" },
  ] };
  if (params.command === "remoteControl") return {
    enabled: true, connected: false, network: { phoneAccess: "unknown" },
  };
  return request(target, call);
};

mount(() => (
  <Window id="main" title="Settings" defaultSize={{ width: 1120, height: 920 }}>
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row" }}>
        <Button testID="probe.empty" onPress={() => mode.set("empty")}>Remove project</Button>
        <Button testID="probe.fail" onPress={() => failures.set(true)}>Fail reads</Button>
        <Button testID="probe.catalog" onPress={() => releaseCatalog?.()}>Release catalog</Button>
        <Text>{events().join("|")}</Text>
      </View>
      <NativeSettingsView host={host} initialPage="appearance" storage={storage}
        snapshot={{ sourceId: "example", nativeDesktop: true, librarySettings: {},
          projects: mode() === "empty" ? [] : [{ ...projects[0], state: mode(),
            serviceGeneration: mode() === "ready" ? "service" : undefined }],
          activeTarget: null }}
        appearance={{ theme: "system", uiFontSize: 14 }} locale="en" onAppearanceChange={() => {}} />
    </View>
  </Window>
));
