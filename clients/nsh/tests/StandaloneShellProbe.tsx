import { mount, signal, Text } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { createMockWorkbenchHost } from "./NativeSettingsTasksProbe";
import { makeComposerCatalog } from "./visual/composerFixtures";

const host = createMockWorkbenchHost();
const authority = host.authority!()!;
host.authority = () => ({
  ...authority,
  capabilities: { ...authority.capabilities, readMethods: ["session.open", "shell.subscribe"] },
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
  sent.set([...sent(), id.threadId + "/" + params.text]);
  return { method: "session.send", commandId, admissionState: "accepted", submissionUnknown: false,
    target: { projectId: id.projectId, threadId: id.threadId, expectedConfigRevision: params.expectedConfigRevision } };
};
mount(() => (
  <Window id="main" title="Standalone" defaultSize={{ width: 1120, height: 860 }}>
    <Text>{() => sent().join(",")}</Text>
    <AppShell adapter={host} demo={false} />
  </Window>
));
