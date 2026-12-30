import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { ScheduledTasksWorkspace } from "../../features/tasks";
import { createMockWorkbenchHost } from "../NativeSettingsTasksProbe";

const host = createMockWorkbenchHost();
mount(() => (
  <Window id="main" title="Scheduled tasks" defaultSize={{ width: 1280, height: 900 }}>
    <ScheduledTasksWorkspace
      host={host}
      projects={[{ projectId: "proj-areal", name: "AReaL-Harness" }]}
      locale="zh-CN"
      chrome={{
        sidebarVisible: true,
        headerPaddingLeft: 12,
        onBackToChat: () => {},
      }}
      navigation={{
        allocateNavEpoch: () => 1,
        getCurrentNavEpoch: () => 1,
        getLiveServiceGeneration: () => "svc-1",
        openResolvedThread: async () => true,
      }}
      initial={{ staticSnapshot: { tasks: [], warnings: [] } }}
    />
  </Window>
));
