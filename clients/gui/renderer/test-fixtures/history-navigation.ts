import type { DesktopBridge } from "../src/desktop-services";
import type { Snapshot } from "../src/services";

const threadId = "synthetic-history";
const project: Snapshot["projects"][number] = {
  id: "restore-fixture",
  root: "/isolated/workspace",
  state: { connected: false, threads: {}, queues: {}, interactions: {} },
  models: [],
  profiles: [],
  pending: [],
  summaries: [{ id: threadId, name: "Synthetic history restoration", status: "idle" }],
  configurations: {},
  outcomes: {},
  core: {},
};
const second = {
  ...structuredClone(project),
  id: "second-fixture",
  root: "/isolated/second",
  summariesLoaded: false,
  summaries: [],
};
const snapshot: Snapshot = {
  revision: 1,
  projects: [project, second],
  connection: { state: "ready" },
  library: {
    projects: {
      "second-fixture": {
        navigationSummaries: [
          { id: "second-history", preview: "Second cached history", status: "idle" },
        ],
      },
    },
    threads: {},
    settings: {},
    projectOrder: [],
  },
};
let nativeStateListener: (value: unknown) => void = () => {
  throw new Error("Native state listener is not installed");
};
const publish = () => {
  snapshot.revision = (snapshot.revision ?? 0) + 1;
  nativeStateListener(structuredClone(snapshot));
};
const history = (id: string) => ({
  id,
  status: "idle",
  turns: [
    {
      id: id + "-turn",
      status: "completed",
      items: [
        {
          id: id + "-reply",
          type: "agentMessage",
          phase: "final_answer",
          text: id === threadId ? "RESTORED_HISTORY_SENTINEL" : "SECOND_HISTORY_SENTINEL",
        },
      ],
    },
  ],
});
Object.assign(window, {
  historyThread: history,
  fixture: () => structuredClone(snapshot),
  creationPending(method: string, requestId: string) {
    project.pending.push({
      method,
      operation: { requestId, method, target: { kind: "project" } },
      params: { requestId, sourceThreadId: threadId },
    });
    publish();
  },
});
localStorage.setItem("areal-gui:project", project.id);
localStorage.removeItem("areal-gui:thread:" + project.id);
const unexpectedShell = async () => {
  throw new Error("Unexpected shell operation");
};
const bridge: DesktopBridge = {
  nativeState: async () => structuredClone(snapshot),
  onNativeState: (callback) => {
    nativeStateListener = callback;
    return () => {};
  },
  setInterfaceLocale: () => {},
  theme: async () => ({ platform: "darwin", dark: false, id: "light" }),
  onTheme: () => () => {},
  onPreviewEvent: () => () => {},
  onUpdate: () => () => {},
  onQuitProgress: () => () => {},
  onQuitRequested: () => () => {},
  onWindowClosing: () => () => {},
  onWindowOpened: () => () => {},
  onNotificationOpen: () => () => {},
  updateState: async () => ({ state: "idle" }),
  downloadUpdate: async () => ({ state: "idle" }),
  recoverUpdateResources: async () => ({ state: "idle" }),
  chooseProjectDirectory: async () => null,
  hostInstallation: unexpectedShell,
  hostUpdate: unexpectedShell,
  hostLifecycle: unexpectedShell,
  terminalProcess: unexpectedShell,
  bugReport: unexpectedShell,
  browserData: unexpectedShell,
  exportDiagnostics: unexpectedShell,
  revealProviderKey: unexpectedShell,
  pluginArchive: unexpectedShell,
  chooseProjectlessDirectory: async () => null,
  chooseTaskDirectory: async () => null,
  fileOpen: async () => null,
  installCommandLineTools: async () => ({}),
  presentReady: async () => {},
  preview: async () => ({}),
  getHostTicket: async () => ({
    version: 1,
    hostId: "history-host",
    generation: "history-generation",
    origin: "areal-ui://app",
    websocketUrl: `ws://${location.host}/host/socket`,
    ticket: "fixture",
    expiresAt: Date.now() + 60000,
  }),
};
Object.assign(window, { arealDesktop: bridge });
