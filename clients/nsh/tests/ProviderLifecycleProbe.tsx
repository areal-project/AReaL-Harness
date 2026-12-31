import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import type { WorkbenchProviderStatus } from "../../client-ts/generated/host-protocol";
import { NativeSettingsView } from "../features/settings";
import { createSettingsWorkbenchFixture } from "./visual/settingsWorkbenchFixtures";

const fixture = createSettingsWorkbenchFixture({ pendingApply: true });
let fail = false;
const saved = signal("");
const write = fixture.host.workbenchWrite!;
const read = fixture.host.workbenchRead!;
const catalog = signal("");
const operations = signal("");
const probedTargets = signal("");
const projectModelsHeld = signal("");
const shellRefreshHeld = signal("");
let holdProjectModels = false;
let releaseProjectModels: (() => void) | undefined;
let holdShellRefresh = false;
let releaseShellRefresh: (() => void) | undefined;
const composerModels = fixture.host.composerModels!;
fixture.host.composerModels = async (...args) => {
  if (holdProjectModels) {
    holdProjectModels = false;
    projectModelsHeld.set("project-models-held");
    await new Promise<void>(resolve => { releaseProjectModels = resolve; });
    projectModelsHeld.set("project-models-released");
  }
  return composerModels(...args);
};
fixture.host.workbenchRead = async <T,>(...args: Parameters<typeof read>) => {
  const result = await read<T>(...args);
  if (args[0] === "providers.read") {
    const status = result as WorkbenchProviderStatus;
    const provider = status.data.find(p => p.id === "openai")!;
    const custom = status.data.find(p => p.name === "Offline");
    const models = provider.models.filter(m => m.enabled).map(m => m.id);
    catalog.set([status.revision, status.defaultModel?.modelId ?? "none", provider.enabled,
      models.join(","), custom?.models.length ?? "-"].join("|"));
  }
  return result;
};
let hold = false;
let release: (() => void) | undefined;
fixture.host.workbenchWrite = async <T,>(method: Parameters<typeof write>[0], params: Record<string, unknown>, opts: Parameters<typeof write>[2]) => {
  if ((params.operation === "save" || params.operation === "saveAndApply") && params.apiKey === "replacement") saved.set("replacement received");
  if (fail) throw Object.assign(new Error("Failed operation " + params.operation), {
    commandId: opts.commandId, submissionUnknown: false,
  });
  operations.update(previous => previous + " " + params.operation);
  if (params.operation === "probe") {
    probedTargets.update(previous => (previous ? `${previous} ${String(params.id ?? "")}` : String(params.id ?? "")));
  }
  if (params.operation === "discover" && hold) {
    await new Promise<void>(resolve => { release = resolve; });
  }
  const result = await write<T>(method, params, opts);
  if (params.operation === "save" || params.operation === "saveAndApply") {
    const provider = params.provider as { enabled: boolean };
    saved.set(`save:${provider.enabled}:${params.authentication}`);
  }
  return result;
};
mount(() => (
  <Window id="main" title="Provider lifecycle" defaultSize={{ width: 1160, height: 820 }}>
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
        <Button testID="fail" onPress={() => { fail = true; }}>Fail</Button>
        <Button testID="hold" onPress={() => { hold = true; }}>Hold</Button>
        <Button testID="release" onPress={() => release?.()}>Release</Button>
        <Button testID="holdProjectModels" onPress={() => { holdProjectModels = true; }}>Hold PM</Button>
        <Button testID="releaseProjectModels" onPress={() => releaseProjectModels?.()}>Release PM</Button>
        <Button testID="holdShellRefresh" onPress={() => { holdShellRefresh = true; }}>Hold SR</Button>
        <Button testID="releaseShellRefresh" onPress={() => releaseShellRefresh?.()}>Release SR</Button>
        <Text>{saved}</Text>
        <Text>{catalog}</Text>
        <Text>{`ops${operations()}`}</Text>
        <Text testID="probeTargets">{`probed:${probedTargets()}`}</Text>
        <Text>{projectModelsHeld}</Text>
        <Text>{shellRefreshHeld}</Text>
      </View>
      <NativeSettingsView host={fixture.host}
        snapshot={{ projects: fixture.projects, activeTarget: null, librarySettings: {}, sourceId: "src-s3" }}
        appearance={{ theme: "light", uiFontSize: 14 }} locale="en" initialPage="models"
        onAppearanceChange={() => {}}
        onRefreshShell={async () => {
          if (holdShellRefresh) {
            holdShellRefresh = false;
            shellRefreshHeld.set("shell-refresh-held");
            await new Promise<void>(resolve => { releaseShellRefresh = resolve; });
            shellRefreshHeld.set("shell-refresh-released");
          }
        }} />
    </View>
  </Window>
));
