import { mount, signal, Storage, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { createMockWorkbenchHost } from "./NativeSettingsTasksProbe";
import { makeComposerCatalog } from "./visual/composerFixtures";

const calls = signal<string[]>([]);
const scenario = Storage.getItem("scenario");
let reads = 0;
let signedIn = false;
let savedGatewayUrl = "";
const status = () => ({
  gatewayUrl: savedGatewayUrl, signedIn, user: signedIn ? { username: "alex", displayName: "Alex Doe" } : null,
  streamState: { phase: "idle" }, authEpoch: 1,
});

const base = createMockWorkbenchHost({
  workbench: Storage.getItem("scene"),
});
const baseAuth = base.authority!()!;
let readOnly = false;
void scenario.then((mode) => {
  readOnly = mode === "readonly";
  signedIn = mode === "refresh" || mode === "logoutFail";
  if (mode) savedGatewayUrl = "https://bots.example.test";
});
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
      ...(readOnly ? [] : ["bots.command"]),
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
  settingsRequest: async (_target: unknown, call: { commandId?: string; method: string; params: Record<string, unknown> }) => {
    calls.set([...calls(), `${call.method}:${String(call.params?.operation ?? "")}`]);
    const mode = await scenario;
    if (call.method === "bots.read") {
      reads++;
      if ((mode === "readFail" && reads === 1) || (mode === "refresh" && reads === 2)) throw Error("private detail");
      return status();
    }
    if (call.method === "bots.command") {
      const operation = call.params.operation;
      const unknown = mode === "unknown";
      if (mode === "disconnect") throw Error("private detail");
      let receipt: Record<string, unknown>;
      if (operation === "configureGateway") {
        savedGatewayUrl = String(call.params.gatewayUrl).replace(/\/$/, "");
        receipt = { status: status() };
      } else if (unknown) {
        receipt = { ok: false, status: 0, submissionUnknown: true };
      } else if (mode === "wrong" || mode === "logoutFail") {
        receipt = { ok: false, status: 401, code: "invalid_credentials", error: "private detail" };
      } else {
        signedIn = operation !== "logout";
        receipt = signedIn ? { ok: true, status: 200, gatewayStatus: status() } : { ok: true, status: status() };
      }
      return {
        method: call.method, commandId: mode === "foreign" ? "foreign" : call.commandId,
        admissionState: unknown ? "unknown" : "accepted", submissionUnknown: unknown, receipt,
      };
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
