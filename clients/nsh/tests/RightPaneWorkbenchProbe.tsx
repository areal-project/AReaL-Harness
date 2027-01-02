import { mount, signal, Storage, Text } from "nsh";
import { SurfaceButton } from "../ui-kit/SurfacePrimitives";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { createProductionAdapter } from "./visual/ProductionMatrixApp";
import type { SwarmSnapshot } from "../../client-ts/generated/host-protocol.ts";
import type { SwarmTransport } from "../../client-ts/src/swarm/index.ts";

const host = createProductionAdapter("changes-diff");
const baseRequest = host.request!.bind(host);

const events = signal<string[]>([]);
const record = (entry: string) => events.update((list) => [...list, entry]);

host.request = async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
  if (method === "desktop.command" && params?.command === "workspace") {
    const req = (params.request ?? {}) as {
      operation?: string;
      path?: string;
      threadId?: string;
    };
    const threadId = String(req.threadId ?? params.threadId ?? "");
    record(`workspace:${req.operation}:${params.serviceGeneration}`);
    if (req.operation === "list") {
      const path = String(req.path ?? "");
      record(`files.list:${threadId}:${path}`);
      if (threadId === "thread-chrome") {
        const names = path === "" ? ["src"] : path === "src" ? ["alpha.ts"] : [];
        return {
          path,
          truncated: false,
          total: names.length,
          entries: names.map((name) => ({
            name,
            dir: name === "src",
            size: 32,
            hidden: false,
          })),
        } as T;
      }
      const names = path === "" ? ["beta.ts"] : [];
      return {
        path,
        truncated: false,
        total: names.length,
        entries: names.map((name) => ({
          name,
          dir: false,
          size: 24,
          hidden: false,
        })),
      } as T;
    }
    if (req.operation === "read") {
      const path = String(req.path ?? "");
      record(`files.read:${threadId}:${path}`);
      return {
        path,
        text: `// content for ${threadId}:${path}\nexport const marker = "${threadId}";`,
        revision: "a".repeat(64),
      } as T;
    }
  }
  return baseRequest<T>(method, params);
};

const swarmOn = Storage.getItem("swarm");
const swarmSnapshot: SwarmSnapshot = {
  swarmId: "wb-swarm",
  logicalProjectId: "proj-areal",
  parentThreadId: "thread-chrome",
  title: "Right workbench swarm",
  brief: "Verify conditional Swarm tab.",
  plan: "Check tab switching.",
  status: "open",
  metaRevision: 1,
  eventSeq: 0,
  boardSeq: 0,
  swarmGeneration: 1,
  truncated: false,
  members: [],
  openAsks: [
    {
      source: "board_ask",
      askId: "ask-1",
      kind: "clarification",
      summary: "Confirm layout?",
      targetMemberId: "worker-1",
    },
  ],
};

const swarmTransport: SwarmTransport = {
  generation: "gen-wb-1",
  allows: () => true,
  listen: () => () => {},
  call: async (method) => {
    if ((method as string) === "swarm.get") return swarmSnapshot as never;
    return { items: [], hasMore: false } as never;
  },
};

let updateProject: (generation: string) => void;
let serviceGeneration = "svc-1";
const openThread = host.openThread.bind(host);
host.openThread = async (...args) => {
  const result = await openThread(...args);
  result.identity.serviceGeneration = serviceGeneration;
  return result;
};
const baseSubscribeShell = host.subscribeShell.bind(host);
host.subscribeShell = async (listener) => {
  if ((await swarmOn) === "on") {
    host.swarm = () => swarmTransport;
  }
  return baseSubscribeShell((frame) => {
    let sequence = frame.sequence;
    updateProject = (generation) => {
      serviceGeneration = generation;
      const projects = frame.snapshot?.projects as { projectId: string }[];
      listener({
        ...frame,
        sequence: ++sequence,
        snapshot: {
          ...frame.snapshot,
          projects: projects.map(project => project.projectId === "proj-areal"
            ? { ...project, name: "Renamed project", serviceGeneration }
            : project),
        },
      });
    };
    listener(frame);
  });
};

mount(() => (
  <Window id="main" title="RightPaneWorkbenchProbe" defaultSize={{ width: 1440, height: 900 }}>
    <Text testID="probe.events" class="text-[1px] text-background">
      {() => events().join(",")}
    </Text>
    <SurfaceButton testID="probe.rename" label="Rename" onPress={() => updateProject("svc-1")} />
    <SurfaceButton testID="probe.rotate" label="Restart" onPress={() => updateProject("svc-3")} />
    <AppShell
      adapter={host}
      demo={false}
      terminalPreview={{ state: "Ready" }}
      sideObserver={{
        onControllerReady: (controller) => {
          record(controller ? "side.mount" : "side.unmount");
        },
      }}
      browserObserver={{
        onPaneReady: () => {
          record("browser.mount");
        },
      }}
    />
  </Window>
));
