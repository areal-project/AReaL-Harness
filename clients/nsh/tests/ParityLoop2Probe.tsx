import { mount, signal, Storage, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { createMockWorkbenchHost } from "./NativeSettingsTasksProbe";
import { makeComposerCatalog } from "./visual/composerFixtures";

const calls = signal<string[]>([]);
let savedGatewayUrl = "";

const base = createMockWorkbenchHost({
  workbench: Storage.getItem("scene"),
});
const baseAuth = base.authority!()!;
base.authority = () => ({
  ...baseAuth,
  capabilities: {
    ...baseAuth.capabilities,
    canManageSurface: true,
    canChooseProjectlessDirectory: true,
    writeMethods: [
      ...(baseAuth.capabilities.writeMethods ?? []),
      "projectless.command",
      "worktree.project.add",
      "bots.command",
    ],
    readMethods: [
      ...(baseAuth.capabilities.readMethods ?? []),
      "projectless.summary",
      "bots.read",
    ],
  },
});

const host = Object.assign(base, {
  composerModels: async (projectId: string, serviceGeneration: string) => ({
    ...makeComposerCatalog(),
    projectId,
    serviceGeneration,
  }),
  prepareProjectless: async () => {
    calls.set([...calls(), "projectless.prepare"]);
    return { projectId: "proj-projectless" };
  },
  projectlessCatalog: async () => makeComposerCatalog(),
  settingsRequest: async (_target: unknown, call: { method: string; params: Record<string, unknown> }) => {
    calls.set([...calls(), `${call.method}:${String(call.params?.operation ?? "")}`]);
    if (call.method === "bots.read") {
      return { gatewayUrl: savedGatewayUrl, signedIn: false, streamState: { phase: "idle" } };
    }
    if (call.method === "bots.command") {
      if (call.params.operation === "configureGateway" && typeof call.params.gatewayUrl === "string") {
        savedGatewayUrl = call.params.gatewayUrl;
      }
      return { ok: true, gatewayUrl: savedGatewayUrl };
    }
    return {};
  },
});

const failingTerminal = () => ({
  close() {},
  async call(op: string) {
    if (op === "processSubmission") {
      return JSON.stringify({ confirmed: true, result: { closed: true } });
    }
    return JSON.stringify({
      startRejected: "COMMAND_FAILED",
      stage: "processStart",
      code: "COMMAND_FAILED",
      enteredPossibleDispatchZone: true,
    });
  },
});

mount(() => (
  <Window id="main" title="Parity Loop 2 Probe" defaultSize={{ width: 1280, height: 860 }}>
    <View style={{ flex: 1 }}>
      <Text
        testID="probe.calls"
        accessibilityLabel={calls().join(",")}
        style={{ height: 1, opacity: 0.01 }}
      >
        {() => calls().join(",")}
      </Text>
      <AppShell
        adapter={host}
        demo={false}
        terminalChannelFactory={failingTerminal}
        supportsIsolatedStore={async () => false}
        pickProjectlessDirectory={async () => {
          calls.set([...calls(), "picker"]);
          return null;
        }}
      />
    </View>
  </Window>
));
