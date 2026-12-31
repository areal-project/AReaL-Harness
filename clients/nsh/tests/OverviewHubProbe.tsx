import { mount, signal, Storage, Text } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { createProductionAdapter } from "./visual/ProductionMatrixApp";
import type { ScheduleRecord, SwarmSnapshot } from "../../client-ts/generated/host-protocol.ts";
import type { SwarmTransport } from "../../client-ts/src/swarm/index.ts";
import type { TerminalChannelLike } from "../features/terminal/TerminalPane";

const events = signal<string[]>([]);
const record = (entry: string) => events.update((list) => [...list, entry]);

const host = createProductionAdapter("changes-diff");
const baseAuthority = host.authority?.bind(host);
const baseSubscribeShell = host.subscribeShell.bind(host);

const scenePromise = Storage.getItem("scene");

const makeSchedule = (
  taskId: string,
  title: string,
  opts?: { sourceThreadId?: string; paused?: boolean; healthState?: string },
): ScheduleRecord => ({
  taskId,
  scopeKind: "project",
  projectId: "proj-areal",
  revision: 1,
  title,
  objective: `Run ${title}`,
  schedule: {
    version: 1,
    overlap: "skip",
    misfire: { kind: "coalesce" },
    rule: { kind: "interval", anchorAt: 1_700_000_000, intervalSeconds: 900 },
  },
  paused: opts?.paused ?? false,
  nextRunAt: 1_700_000_900,
  healthState: opts?.healthState ?? "healthy",
  healthReason: opts?.healthState === "attention" ? "Previous run failed" : null,
  importBlocked: false,
  sourceThreadId: opts?.sourceThreadId ?? null,
  threadId: opts?.sourceThreadId ?? null,
  tokenBudget: 100000,
  maxTurns: 8,
  maxActiveSeconds: 300,
  tokensUsed: 0,
  reservedTokens: 0,
  remainingBudget: 100000,
  deleteRequested: false,
  runs: [],
});

const populatedSchedules: ScheduleRecord[] = [
  makeSchedule("sched-1", "Thread Bound Check", { sourceThreadId: "thread-chrome" }),
  makeSchedule("sched-2", "Nightly Build", { healthState: "attention", paused: true }),
  makeSchedule("sched-3", "Lint Watch"),
  makeSchedule("sched-4", "Docs Sync"),
  makeSchedule("sched-5", "Extra Automation"),
  makeSchedule("sched-6", "Sixth Automation"),
];

const swarmSnapshot: SwarmSnapshot = {
  swarmId: "ov-swarm",
  logicalProjectId: "proj-areal",
  parentThreadId: "thread-chrome",
  title: "Overview Swarm",
  brief: "Track background workers in Overview.",
  plan: "Check Overview Hub.",
  status: "open",
  metaRevision: 1,
  eventSeq: 0,
  boardSeq: 0,
  swarmGeneration: 1,
  truncated: false,
  members: [
    {
      memberId: "coordinator",
      role: "Coordinator",
      runtimeKind: "areal-native",
      state: "working",
      target: {
        bound: true,
        logicalProjectId: "proj-areal",
        executionProjectId: "proj-areal",
        threadId: "thread-chrome",
        serviceGeneration: "svc-1",
        writable: true,
        readOnly: false,
        retiredReadable: false,
        worktreeRef: "feat/overview-hub",
        capabilities: {
          supportsLoadSession: true,
          supportsResume: true,
          supportsFork: true,
          supportsConfigOptions: true,
          supportsMcpHttp: false,
          telemetryNullable: false,
        },
      },
    },
    {
      memberId: "worker-1",
      role: "UI",
      runtimeKind: "areal-native",
      state: "working",
      target: {
        bound: true,
        logicalProjectId: "proj-areal",
        executionProjectId: "proj-areal",
        threadId: "thread-w1",
        serviceGeneration: "svc-1",
        writable: false,
        readOnly: true,
        retiredReadable: true,
        capabilities: {
          supportsLoadSession: true,
          supportsResume: true,
          supportsFork: false,
          supportsConfigOptions: false,
          supportsMcpHttp: false,
          telemetryNullable: false,
        },
      },
    },
    {
      memberId: "worker-2",
      role: "Tests",
      runtimeKind: "areal-native",
      state: "waiting",
      target: {
        bound: true,
        logicalProjectId: "proj-areal",
        executionProjectId: "proj-areal",
        threadId: "thread-w2",
        serviceGeneration: "svc-1",
        writable: false,
        readOnly: true,
        retiredReadable: true,
        capabilities: {
          supportsLoadSession: true,
          supportsResume: true,
          supportsFork: false,
          supportsConfigOptions: false,
          supportsMcpHttp: false,
          telemetryNullable: false,
        },
      },
    },
    {
      memberId: "worker-3",
      role: "Docs",
      runtimeKind: "areal-native",
      state: "waiting",
      target: {
        bound: true,
        logicalProjectId: "proj-areal",
        executionProjectId: "proj-areal",
        threadId: "thread-w3",
        serviceGeneration: "svc-1",
        writable: false,
        readOnly: true,
        retiredReadable: true,
        capabilities: {
          supportsLoadSession: true,
          supportsResume: true,
          supportsFork: false,
          supportsConfigOptions: false,
          supportsMcpHttp: false,
          telemetryNullable: false,
        },
      },
    },
    {
      memberId: "worker-4",
      role: "Bench",
      runtimeKind: "areal-native",
      state: "blocked",
      target: {
        bound: true,
        logicalProjectId: "proj-areal",
        executionProjectId: "proj-areal",
        threadId: "thread-w4",
        serviceGeneration: "svc-1",
        writable: false,
        readOnly: true,
        retiredReadable: true,
        capabilities: {
          supportsLoadSession: true,
          supportsResume: true,
          supportsFork: false,
          supportsConfigOptions: false,
          supportsMcpHttp: false,
          telemetryNullable: false,
        },
      },
    },
  ],
  openAsks: [
    {
      source: "board_ask",
      askId: "ask-ov-1",
      kind: "clarification",
      summary: "Confirm Overview card density?",
      targetMemberId: "worker-4",
    },
  ],
};

const swarmTransport: SwarmTransport = {
  generation: "gen-ov-1",
  allows: () => true,
  listen: () => () => {},
  call: async (method) => {
    if ((method as string) === "swarm.open") return { swarmId: swarmSnapshot.swarmId } as never;
    if ((method as string) === "swarm.get") return swarmSnapshot as never;
    if ((method as string) === "swarm.subscribe") {
      return {
        subscriptionId: "sub-swarm-1",
        hostGeneration: "gen-ov-1",
        baselineEventSeq: 0,
        snapshot: swarmSnapshot,
      } as never;
    }
    return { items: [], hasMore: false } as never;
  },
};

let termSeq = 0;
const terminalChannelFactory = (): TerminalChannelLike => {
  let id = 0;
  let endRead: (() => void) | undefined;
  return {
    async call(operation: string, raw: string) {
      if (operation === "processSubmission") {
        return JSON.stringify({ confirmed: true, result: { closed: true } });
      }
      if (operation === "processStart") {
        id = ++termSeq;
        const parsed = JSON.parse(raw) as { projectId?: string; threadId?: string };
        record(`term.start:${id}:${parsed.threadId ?? ""}`);
        return JSON.stringify({ leaseId: `lease-${id}`, streamGeneration: "g-1" });
      }
      if (operation === "processRead") {
        await new Promise<void>((resolve) => {
          endRead = resolve;
        });
      }
      if (operation === "processTerminate") {
        record(`term.stop:${id}`);
      }
      return JSON.stringify({ accepted: true });
    },
    async close() {
      endRead?.();
    },
  };
};

host.authority = () => {
  const base = baseAuthority?.();
  return {
    hostId: base?.hostId ?? "host-overview-probe",
    principal: base?.principal ?? "local-desktop",
    capabilities: {
      ...(base?.capabilities ?? {}),
      canSend: true,
      canLoadHistory: true,
      canCheckReceipt: true,
      canCreate: true,
      canManage: true,
      canTerminal: true,
      canReadNativeTasks: true,
      writeMethods: [
        ...(base?.capabilities.writeMethods ?? []),
        "schedules.list",
        "schedules.subscribe",
        "schedules.read",
      ],
    },
  };
};

let activeScene = "empty";
host.schedules = {
  call: async (method, params) => {
    if (method === "schedules.list") {
      return {
        tasks: activeScene === "populated" ? populatedSchedules : [],
        warnings: [],
      } as never;
    }
    if (method === "schedules.subscribe") {
      return { subscriptionId: "sub-ov", viewEpoch: "ep-1", streamSeq: 1 } as never;
    }
    if (method === "schedules.read") {
      const taskId = (params as { taskId?: string })?.taskId;
      const found = populatedSchedules.find((t) => t.taskId === taskId) ?? populatedSchedules[0];
      return { task: found } as never;
    }
    return {} as never;
  },
  listen: () => () => {},
};

host.subscribeShell = async (listener) => {
  activeScene = (await scenePromise) ?? "empty";
  if (activeScene === "populated") {
    host.swarm = () => swarmTransport;
  }
  return baseSubscribeShell((frame) => {
    if (activeScene === "populated" && frame.snapshot?.projects) {
      const projects = (frame.snapshot.projects as Array<Record<string, unknown>>).map((proj) =>
        proj.projectId === "proj-areal"
          ? { ...proj, kind: "worktree" }
          : proj,
      );
      listener({
        ...frame,
        snapshot: {
          ...frame.snapshot,
          projects,
        },
      });
      return;
    }
    listener(frame);
  });
};

mount(() => (
  <Window id="main" title="OverviewHubProbe" defaultSize={{ width: 1440, height: 900 }}>
    <Text testID="probe.events" class="text-[1px] text-background">
      {() => events().join(",")}
    </Text>
    <AppShell
      adapter={host}
      demo={false}
      terminalChannelFactory={terminalChannelFactory}
      browserObserver={{
        onPaneReady: () => {
          record("browser.mount");
        },
      }}
    />
  </Window>
));
