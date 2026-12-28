import { mount, signal, Storage, Text } from "nsh";
import { Button } from "nsh-longbridge";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { createMockWorkbenchHost } from "./NativeSettingsTasksProbe";
import { makeComposerCatalog } from "./visual/composerFixtures";

const host = Object.assign(createMockWorkbenchHost({ workbench: Storage.getItem("scene") }), { settingsRequest: async () => ({}) });
const authority = host.authority!()!;
host.authority = () => ({
  ...authority,
  capabilities: { ...authority.capabilities, writeMethods: [...authority.capabilities.writeMethods!, "worktree.project.add"], readMethods: ["session.open", "shell.subscribe"] },
});
host.composerModels = async (projectId, serviceGeneration) => ({
  ...makeComposerCatalog(), projectId, serviceGeneration,
});
const subscribe = host.subscribeShell;
let publish: () => void;
host.subscribeShell = listener => subscribe(frame => {
  listener(frame);
  publish = () => listener({ ...frame, sequence: 2 });
});
const sent = signal<string[]>([]);
host.composerControl = async (_, id, params) => {
  if (params.operation === "steer") sent.set(["steer/" + params.values.expectedTurnId]);
  throw Error(id);
};
const record = (kind: string, target: Record<string, unknown>) =>
  sent.set([...sent(), kind + "/" + target.projectId + "/" + target.threadId]);
host.request = async <T,>(_: string, params?: Record<string, unknown>) => {
  if (params?.command === "workspace") record("review", params);
  return { files: [] } as T;
};
let release: () => void;
const terminal = () => ({
  close() {},
  async call(op: string, raw: string) {
    if (op === "processSubmission") {
      await new Promise<void>(done => { release = done; sent.set(["checking"]); });
      return JSON.stringify({ confirmed: true, result: { closed: true } });
    }
    if (op === "processStart") record("start", JSON.parse(raw));
    return JSON.stringify({ startRejected: "NOT_SENT" });
  },
});
host.composerLive = () => true;
host.command = async <T,>(method: string, params?: Record<string, unknown>) => {
  if (method !== "session.create") throw Error(method);
  // Host 可能先推送侧栏快照，再交付新建回执。
  publish();
  await new Promise(resolve => setTimeout(resolve, 50));
  return { method, commandId: params?.commandId, admissionState: "accepted",
    submissionUnknown: false, threadId: "thread-new", target: { requestId: params?.commandId, projectId: params?.projectId } } as T;
};
host.composerSend = async (id, commandId, params) => {
  sent.set([...sent(), params.enqueue ? "queue/" + params.expectedTurnId : id.threadId + "/" + params.text]);
  return { method: "session.send", commandId, admissionState: "accepted", submissionUnknown: false,
    target: { projectId: id.projectId, threadId: id.threadId, expectedConfigRevision: params.expectedConfigRevision } };
};
mount(() => (
  <Window id="main" title="Standalone" defaultSize={{ width: 1120, height: 860 }}>
    <Text>{() => sent().join(",")}</Text>
    <Button testID="release" onPress={() => release()}>Release</Button>
    <AppShell adapter={host} demo={false} terminalChannelFactory={terminal}
      pickProjectlessDirectory={async () => { sent.set(["picker"]); return null; }} />
  </Window>
));
