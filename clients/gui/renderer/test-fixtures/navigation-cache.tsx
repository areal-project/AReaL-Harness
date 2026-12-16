import { createHostBots } from "../src/host-bots";
import { composerTransitions } from "./composer-transitions";
import { createRoot } from "react-dom/client";
import { App } from "../src/App";
import { ApplicationIntlProvider } from "../src/i18n/IntlProvider";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { PlatformServices, Snapshot } from "../src/services";
import "../src/styles.css";
import "../src/workbench.css";

const projects = Array.from({ length: 12 }, (_, index) => ({
  id: `project-${index}`,
  root: `/fixture/project-${index}`,
  state: { connected: true, threads: {}, queues: {}, interactions: {} },
  core: { connectionGeneration: 1 },
  summariesLoaded: true,
  summaries: Array.from({ length: 40 }, (_, thread) => ({
    id: `thread-${index}-${thread}`,
    name: `Conversation ${index}-${thread}`,
    createdAt: thread,
    updatedAt: thread,
  })),
  pending: [],
  configurations: {},
  outcomes: {},
  models: [],
  profiles: [],
}));
let snapshot: Snapshot = {
  revision: 1,
  projects,
  connection: { state: "ready" },
  library: {
    projects: {},
    threads: {},
    projectOrder: projects.map((project) => project.id),
    settings: {},
  },
};
const listeners = new Set<(value: Snapshot) => void>();
const calls: string[] = [];
let releaseBots!: () => void;
const botsReady = new Promise<void>((resolve) => {
  releaseBots = resolve;
});
const inspections: string[] = [];
let switchTheme: Parameters<PlatformServices["onTheme"]>[0] | undefined;
const services: PlatformServices = {
  bots: createHostBots({
    writable: () => true,
    subscribeBotEvents: () => () => {},
    async workbench() {
      await botsReady;
      return {
        gatewayUrl: "",
        gatewayUrlSource: "unconfigured",
        hasApiToken: false,
        signedIn: false,
        user: null,
        streamState: { phase: "disconnected", error: "" },
      };
    },
  }).bots,
  snapshot: async () => snapshot,
  onState(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  chooseProject: async () => null,
  command: async (name, params) => {
    calls.push(name);
    if (name === "serviceStatus")
      return {
        ok: true,
        value: {
          canStop: false,
          connected: true,
          busy: false,
          providerUpdating: false,
          starting: 0,
          projects: [
            {
              projectId: "13572468-1111-4111-8111-222222222222",
              root: "/isolated/book-demo",
              started: false,
              observation: "known",
              restartSafe: false,
              resources: [],
              pendingRequests: [],
            },
          ],
        },
      };
    if (name === "recovery")
      return { ok: false, error: { code: "CAPABILITY_UNAVAILABLE", message: "No upgrade" } };
    if (
      name === "tasks" &&
      "projectId" in params &&
      "requestId" in params &&
      "viewEpoch" in params
    ) {
      const { projectId, requestId, viewEpoch } = params;
      return {
        ok: true,
        value: {
          projectId,
          requestId,
          viewEpoch,
          data: [],
          hasMore: false,
          errors: [],
          owners: [
            {
              projectId,
              status: "ready",
              source: "live",
              coverage: { kind: "complete" },
              readAt: Date.now(),
              connectionGeneration: 1,
            },
          ],
        },
      };
    }
    if (name === "manage" && "operation" in params && params.operation === "pluginCapabilities")
      return { ok: true, value: { enabled: true } };
    if (name === "manage" && "operation" in params && params.operation === "pluginStoreSnapshot")
      return {
        ok: true,
        value: {
          revision: 1,
          scope: { kind: "project", workspace: "/fixture/project-0" },
          observedAt: Date.now(),
          runtimeObserved: false,
          list: { revision: 1, data: [], marketplaces: [], errors: [] },
          detail: null,
        },
      };
    if (name === "open" || name === "connect" || name === "library")
      return { ok: true, value: snapshot };
    if (name === "workspace") return { ok: true, value: { git: false } };
    if (name === "trajectory")
      return { ok: true, value: { enabled: false, state: "disabled", queue: {}, records: [] } };
    return { ok: true, value: { data: [] } };
  },
  theme: async () => ({ platform: "darwin", id: "light", dark: false }),
  onTheme: (listener) => {
    switchTheme = listener;
    return () => {};
  },
  preview: async () => ({}),
  presentReady: async () => {},
};
localStorage.setItem("areal-gui:project", "project-0");
localStorage.removeItem("areal-gui:thread:project-0");

if (new URLSearchParams(location.search).has("blockers")) {
  services.shell = {
    hostLifecycle: async ({ operation }) => {
      inspections.push(operation);
      return { ok: true, value: snapshot.lifecycle };
    },
  } as PlatformServices["shell"];
  const id = "thread-0-39";
  localStorage.setItem("areal-gui:thread:project-0", id);
  const project = snapshot.projects[0];
  project.state.threads[id] = { id, turns: [], status: "idle" };
  project.observationErrors = {
    [id]: {
      id: "project-read",
      projectId: project.id,
      threadId: id,
      connectionGeneration: 1,
      code: "workspaceMissing",
      message: "workspaceMissing",
      detail: "workspaceMissing · /isolated/project-0",
      recovery: { kind: "none" },
    },
  };
}
Object.assign(window, {
  navigationFixture: {
    calls,
    releaseBots,
    inspections,
    current: () => snapshot,
    switchTheme: (dark: boolean) =>
      switchTheme?.({ platform: "darwin", dark, id: dark ? "dark" : "light" }),
    update({ lifecycle }: Pick<Snapshot, "lifecycle">) {
      snapshot = {
        ...snapshot,
        lifecycle: lifecycle ?? undefined,
        revision: (snapshot.revision ?? 0) + 1,
      };
      for (const listener of listeners) listener(snapshot);
    },
    publish(kind: "rename" | "unread" | "running" | "order" | "snapshot") {
      const library = snapshot.library ?? {};
      snapshot = {
        ...snapshot,
        revision: (snapshot.revision ?? 0) + 1,
        ...(kind === "running"
          ? {
              projects: snapshot.projects.map((project) =>
                project.id !== "project-0"
                  ? project
                  : {
                      ...project,
                      state: {
                        ...project.state,
                        threads: {
                          ...project.state.threads,
                          "thread-0-39": {
                            id: "thread-0-39",
                            turns: [{ id: "running", status: "inProgress", items: [] }],
                          },
                        },
                      },
                    },
              ),
            }
          : {}),
        library: {
          ...library,
          ...(kind === "rename" || kind === "unread"
            ? {
                threads: {
                  ...library.threads,
                  "project-0:thread-0-39": {
                    ...library.threads?.["project-0:thread-0-39"],
                    ...(kind === "rename" ? { title: "Renamed conversation" } : { unread: true }),
                  },
                },
              }
            : {}),
          ...(kind === "order" ? { projectOrder: [...library.projectOrder].reverse() } : {}),
        },
      };
      for (const listener of listeners) listener(snapshot);
    },
  },
});

const Panels =
  location.search === "?panels" ? (await import("./cold-panels")).ColdPanels : undefined;
const cold =
  location.search === "?cold" || Panels
    ? (await import("./cold-navigation")).coldNavigation(services)
    : undefined;
createRoot(document.getElementById("root")!).render(
  <ApplicationIntlProvider>
    <TooltipProvider>
      {Panels && cold ? (
        <Panels services={cold} />
      ) : (
        <App
          services={
            new URLSearchParams(location.search).has("composer")
              ? composerTransitions(services)
              : (cold ?? services)
          }
        />
      )}
    </TooltipProvider>
  </ApplicationIntlProvider>,
);
