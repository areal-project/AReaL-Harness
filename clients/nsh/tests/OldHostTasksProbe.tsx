import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { NativeTasksWorkspace } from "../features/tasks";
import { createMockWorkbenchHost } from "./NativeSettingsTasksProbe";

const host = createMockWorkbenchHost({ olderHost: true });
const read = host.workbenchRead!;
host.workbenchRead = async (method, params) => {
  if (method === "tasks.read" && params?.projectId !== "proj-areal") throw Error("Host write failed");
  return read(method, params);
};
const projects = Array.from({ length: 13 }, (_, n) => ({ projectId: String(n), name: "Offline " + n }));
projects.push({ projectId: "proj-areal", name: "Live" });
mount(() => (
  <Window id="main" title="Tasks" defaultSize={{ width: 1120, height: 900 }}>
    <NativeTasksWorkspace host={host} projects={projects}
      chrome={{ sidebarVisible: true, headerPaddingLeft: 12, onBackToChat: () => {} }}
      navigation={{ allocateNavEpoch: () => 1, getCurrentNavEpoch: () => 1,
        getLiveServiceGeneration: () => "svc-1", openResolvedThread: async () => true }}
    />
  </Window>
));
