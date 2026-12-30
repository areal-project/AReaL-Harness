import { Button } from "nsh/base";
import { sessionActions } from "../features/chat/actions";
import type { Model, ShellHostAdapter } from "../features/chat/types";
import type { RemoteCommandResult } from "../../client-ts/generated/host-protocol";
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
let nativeOnly = false;
void scenario.then((mode) => {
  nativeOnly = mode === "nativeOnly";
  readOnly = mode === "readonly";
  signedIn = mode === "refresh" || mode === "logoutFail";
  if (mode) savedGatewayUrl = "https://bots.example.test";
});
base.authority = () => ({
  ...baseAuth, nativeDesktop: true,
  capabilities: {
    ...baseAuth.capabilities,
    canManageSurface: !nativeOnly,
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

const record = (value: string) => calls.set([...calls(), value]);
let release = () => {};
const gate = () => new Promise<void>((resolve) => { release = resolve; });
const subscribe = base.subscribeShell;
const openThread = base.openThread;
const liveGeneration = base.liveServiceGeneration!;
let publish: () => void;
let disconnect: () => void;
let connected = 1;
let generation = "";
let catalogReads = 0;
let sent = false;
let failed = false;
let sequence = 0;
const projectId = "proj-projectless";
const connectionId = () => "conn-native-" + connected;
const fixture: Partial<ShellHostAdapter> = {
  connectionIdentity: () => ({ connectionId: connectionId(), generation: "gen-native-1" }),
  onDisconnect(listener) {
    disconnect = listener;
    return () => { disconnect = () => {}; };
  },
  async subscribeShell(listener) {
    if (await scenario === "cold") await gate();
    await subscribe((frame) => {
      publish = () => listener({
        ...frame, connectionId: connectionId(), subscriptionId: "next-" + ++sequence,
        snapshot: { ...frame.snapshot, projects: [{
          projectId, name: "Outside", serviceGeneration: generation || undefined,
          workspace: generation ? "/workspace/prepared" : undefined,
          summaries: { items: sent ? [{ id: "first", name: "First thread", updatedAt: 1 }] : [] },
        }] },
      });
      listener({ ...frame, connectionId: connectionId() });
    });
  },
  async prepareProjectless(requestId) {
    record("prepare:" + requestId);
    const mode = await scenario;
    if (mode === "delay" && calls().filter(c => c.startsWith("prepare:")).length === 1) await gate();
    if (mode === "disconnectPrepare" && !failed) {
      failed = true;
      connected++;
      disconnect();
      throw Object.assign(Error("UNKNOWN"), { submissionUnknown: true });
    }
    return { projectId };
  },
  async refreshShell() {
    record("refresh");
    if (await scenario === "refreshFail" && !failed) {
      failed = true;
      throw Error("HOST_REQUEST_TIMEOUT");
    }
    if (calls().some(c => c.startsWith("prepare:"))) publish();
  },
  async activateProject() {
    record("activate");
    if (await scenario === "activateFail" && !failed) {
      failed = true;
      throw Error("ACTIVATION_FAILED");
    }
    generation = "svc-2";
    publish();
    return { connectionId: connectionId(), serviceGeneration: generation };
  },
  liveServiceGeneration: id => id === projectId ? generation || null : liveGeneration(id),
  async resolveWorkspace(id) {
    if (id !== projectId) return "/workspace/areal";
    if (!generation) throw Error("Not active");
    record("root:/workspace/prepared");
    return "/workspace/prepared";
  },
  async projectlessCatalog() {
    const mode = await scenario;
    const { models } = makeComposerCatalog();
    if (mode === "catalogFail" || mode === "duplicateModel") {
      if (mode === "catalogFail" && ++catalogReads === 1) throw Error("private detail");
      return { models: [
        { ...models[0], displayName: "Provider one" },
        { ...models[0], providerId: "second", displayName: "Provider two" },
      ], lastAcceptedModel: { model: { providerId: "second", modelId: models[0].modelId } } };
    }
    if (mode === "removedAfterPick" && ++catalogReads > 1) return { models: [models[0]] };
    if (mode === "missingModel") {
      const model = { providerId: "removed", modelId: models[0].modelId };
      return { models, lastAcceptedModel: { model, modelId: model.modelId, reasoningEffort: "high" } };
    }
    if (mode === "empty") return { models: [] };
    if (mode === "unavailable") return { models: [{ ...models[0], availability: "checking" }, { ...models[1], available: false }] };
    return { models, lastAcceptedModel: null };
  },
  async command<T>(method: string, params?: Record<string, unknown>) {
    if (method !== "session.create") throw Error("Unexpected command");
    const model = params?.model as Model;
    record([method, model.providerId, model.modelId, (params?.options as { permissionPreset: string }).permissionPreset].join(":"));
    if (params?.firstMessage) {
      record("firstMessage:[" + (params.firstMessage as { text: string }).text + "]");
      sent = true;
    }
    return { method, commandId: params?.commandId, admissionState: "accepted", submissionUnknown: false,
      threadId: "first", ...(params && params.firstMessage ? { turnId: "turn-first" } : {}),
      target: { projectId, requestId: params?.requestId }, receipt: { result: { executionProjectId: projectId } } } as T;
  },
  async openThread(id, threadId) {
    const result = await openThread(id, threadId);
    if (id !== projectId) return result;
    return { ...result, identity: { ...result.identity, connectionId: connectionId() },
      snapshot: { ...result.snapshot, thread: { ...result.snapshot.thread as object, turns: sent ? [
        { id: "turn-first", status: "completed", items: [{ id: "response", type: "agentMessage", text: "First turn received" }] },
      ] : [] } } };
  },
  composerLive: identity => identity.connectionId === connectionId(),
  actions: identity => sessionActions(identity, async <T,>(method: string, params: Record<string, unknown>) => {
    if (method !== "attachment.upload") throw Error("Unexpected query");
    record(method);
    return { uploadId: params.uploadId, receivedBytes: params.sizeBytes,
      attachment: { uri: "areal://blob/" + "5".repeat(64), mimeType: params.mimeType, sizeBytes: params.sizeBytes } } as T;
  }, async () => { throw Error("Unexpected action"); }),
  async composerSend(identity, commandId, params) {
    record("session.send:[" + params.text + "]");
    for (const file of params.attachments ?? []) record("attachment:" + file.name);
    sent = true;
    return { method: "session.send", commandId, admissionState: "accepted", submissionUnknown: false,
      target: { projectId, threadId: identity.threadId, expectedConfigRevision: params.expectedConfigRevision } } as RemoteCommandResult;
  },
};

const host = Object.assign(base, fixture, {
  composerModels: async (projectId: string, serviceGeneration: string) => ({
    ...makeComposerCatalog(),
    projectId,
    serviceGeneration,
  }),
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
        signedIn = operation !== "logout" && mode !== "foreign";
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
      <Button testID="probe.release" style={{ height: 2 }} onPress={() => release()} />
      <Button testID="probe.disconnect" style={{ height: 2 }} onPress={() => { connected++; disconnect(); }} />
      <AppShell
        adapter={host}
        pickUploads={async () => JSON.stringify([
          { name: "notes.txt", type: "file", sizeBytes: 1, mimeType: "text/plain", chunks: ["YQ=="] },
        ])}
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
