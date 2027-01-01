import { cleanup, keymap, mount, signal, Storage, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { createProductionAdapter } from "./visual/ProductionMatrixApp";
import { makeComposerCatalog } from "./visual/composerFixtures";
import type { ScheduleRecord, SwarmSnapshot } from "../../client-ts/generated/host-protocol.ts";
import type { SwarmTransport } from "../../client-ts/src/swarm/index.ts";
import type { ScheduleEvent } from "../features/chat/types";
import type { TerminalChannelLike } from "../features/terminal/TerminalPane";

const events = signal<string[]>([]);
const record = (entry: string) => events.update((list) => [...list, entry]);

const host = createProductionAdapter("changes-diff");
const baseAuthority = host.authority?.bind(host);
const baseSubscribeShell = host.subscribeShell.bind(host);
const baseRequest = host.request?.bind(host);

const scenePromise = Storage.getItem("scene");

const makeSchedule = (
  taskId: string,
  title: string,
  opts?: {
    sourceThreadId?: string;
    paused?: boolean;
    healthState?: string;
    activeRunStatus?: "running" | "waitingForAgents" | null;
  },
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
  runs: opts?.activeRunStatus
    ? [
        {
          runId: `run-${taskId}`,
          status: opts.activeRunStatus,
          scheduledAt: 1_700_000_100,
          cancelRequested: false,
          trigger: "schedule",
          threadId: opts.sourceThreadId ?? null,
          completedAt: null,
        },
      ]
    : [],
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
      if (operation === "processWrite") {
        const parsed = JSON.parse(raw) as { dataBase64?: string };
        const decoded = parsed.dataBase64 ? atob(parsed.dataBase64) : "";
        record(`term.write:${id}:${decoded}`);
        return JSON.stringify({ accepted: true });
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
        "schedules.unsubscribe",
        "schedules.read",
      ],
    },
  };
};

let activeScene = "empty";
let reviewVariant: "initial" | "updated" = "initial";
let scheduleSubSeq = 0;
let currentSchedules: ScheduleRecord[] = [];
const activeScheduleSubs = new Map<string, { viewEpoch: string; streamSeq: number }>();
const scheduleListeners = new Set<(event: ScheduleEvent) => void>();
const sessionListeners = new Set<(raw: string) => void>();

host.onSessionEvent = (listener) => {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
};

const emitCompletedTurnOnChrome = () => {
  reviewVariant = "updated";
  const payload = JSON.stringify({
    event: "session.event",
    subscriptionId: "sub-thread-chrome",
    projectId: "proj-areal",
    threadId: "thread-chrome",
    patch: {
      turns: [
        {
          id: "turn-2",
          head: { id: "turn-2", status: "completed" },
          items: [
            {
              id: "edit-2",
              type: "fileChange",
              status: "completed",
              text: "Updated AppShell.tsx and address.ts",
            },
          ],
        },
      ],
    },
  });
  for (const listener of sessionListeners) listener(payload);
};

const pushScheduleChange = (next: ScheduleRecord[]) => {
  currentSchedules = next;
  // Real Host semantics (core/host/src/schedule_rpc.rs): deliver push events ONLY to active subscriptions.
  if (activeScheduleSubs.size === 0) return;
  for (const [subscriptionId, sub] of activeScheduleSubs.entries()) {
    const prevStreamSeq = sub.streamSeq;
    sub.streamSeq = prevStreamSeq + 1;
    const event: ScheduleEvent = {
      event: "schedules.changed",
      subscriptionId,
      viewEpoch: sub.viewEpoch,
      prevStreamSeq,
      streamSeq: sub.streamSeq,
    };
    for (const listener of scheduleListeners) listener(event);
  }
};

const UPDATED_REVIEW_FILES = [
  {
    path: "clients/nsh/app-shell/AppShell.tsx",
    additions: 27,
    deletions: 6,
    hunks: [
      {
        oldStart: 1490,
        oldLines: 1,
        newStart: 1490,
        newLines: 2,
        lines: [
          { kind: "del" as const, text: "old line" },
          { kind: "add" as const, text: "new line" },
        ],
      },
    ],
  },
  {
    path: "clients/nsh/features/browser/address.ts",
    additions: 28,
    deletions: 6,
    hunks: [
      {
        oldStart: 12,
        oldLines: 1,
        newStart: 12,
        newLines: 2,
        lines: [
          { kind: "del" as const, text: "old addr" },
          { kind: "add" as const, text: "new addr" },
        ],
      },
    ],
  },
];

host.request = async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
  if (method === "desktop.command" && params?.command === "workspace") {
    const req = params.request as { operation?: string; threadId?: string } | undefined;
    if (req?.operation === "review") {
      if (req.threadId === "thread-review") {
        return { token: "rev-clean-1", scope: "unstaged", files: [] } as T;
      }
      if (req.threadId === "thread-chrome" && reviewVariant === "updated") {
        return { token: "rev-diff-2", scope: "unstaged", files: UPDATED_REVIEW_FILES } as T;
      }
    }
  }
  if (baseRequest) return baseRequest(method, params);
  return {} as T;
};

host.schedules = {
  call: async (method, params) => {
    if (method === "schedules.list") {
      return {
        tasks: currentSchedules,
        warnings: [],
        subscriptionId: "",
        viewEpoch: "ep-1",
        streamSeq: 0,
      } as never;
    }
    if (method === "schedules.subscribe") {
      const subscriptionId = `sub-ov-${++scheduleSubSeq}`;
      activeScheduleSubs.set(subscriptionId, { viewEpoch: "ep-1", streamSeq: 0 });
      record(`sched.sub:${subscriptionId}`);
      return {
        tasks: currentSchedules,
        warnings: [],
        subscriptionId,
        viewEpoch: "ep-1",
        streamSeq: 0,
      } as never;
    }
    if (method === "schedules.unsubscribe") {
      const subscriptionId = (params as { subscriptionId?: string })?.subscriptionId ?? "";
      const closed = activeScheduleSubs.delete(subscriptionId);
      if (closed) record(`sched.unsub:${subscriptionId}`);
      return { closed } as never;
    }
    if (method === "schedules.read") {
      const taskId = (params as { taskId?: string })?.taskId;
      const found = currentSchedules.find((t) => t.taskId === taskId) ?? currentSchedules[0];
      return { task: found } as never;
    }
    return {} as never;
  },
  listen: (listener) => {
    scheduleListeners.add(listener);
    return () => {
      scheduleListeners.delete(listener);
    };
  },
};

host.liveServiceGeneration = (projectId) => (projectId === "proj-design" ? "svc-2" : "svc-1");
host.composerLive = () => true;
host.composerModels = async (projectId, serviceGeneration) => ({
  ...makeComposerCatalog(),
  projectId,
  serviceGeneration,
});
let createdThreadSeq = 0;
let emitShellWithCreatedThread: ((projectId: string, threadId: string, name: string) => void) | null = null;
host.command = async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
  if (method !== "session.create") throw Error(method);
  const projectId = String(params?.projectId ?? "proj-design");
  const threadId = `thread-created-${++createdThreadSeq}`;
  const first = params?.firstMessage as { text?: string } | undefined;
  emitShellWithCreatedThread?.(projectId, threadId, first?.text?.trim() || "New thread");
  return {
    method,
    commandId: params?.commandId,
    admissionState: "accepted",
    turnId: `turn-created-${createdThreadSeq}`,
    configRevision: 2,
    submissionUnknown: false,
    threadId,
    target: { requestId: params?.commandId, projectId },
  } as T;
};

host.subscribeShell = async (listener) => {
  activeScene = (await scenePromise) ?? "empty";
  if (activeScene === "populated") {
    currentSchedules = populatedSchedules;
    host.swarm = () => swarmTransport;
  } else if (activeScene === "schedule-live") {
    currentSchedules = [
      makeSchedule("sched-live", "Hourly Smoke", {
        sourceThreadId: "thread-chrome",
        healthState: "healthy",
      }),
    ];
  } else {
    currentSchedules = [];
  }
  return baseSubscribeShell((frame) => {
    let shellSeq = frame.sequence;
    let projects = (frame.snapshot?.projects as Array<Record<string, unknown>> | undefined) ?? [];
    if (activeScene === "populated") {
      projects = projects.map((proj) =>
        proj.projectId === "proj-areal" ? { ...proj, kind: "worktree" } : proj,
      );
    }
    emitShellWithCreatedThread = (projectId, threadId, name) => {
      projects = projects.map((proj) => {
        if (proj.projectId !== projectId) return proj;
        const summaries = (proj.summaries as { items?: Array<Record<string, unknown>> } | undefined)?.items ?? [];
        return {
          ...proj,
          summaries: {
            items: [{ id: threadId, name, updatedAt: 5000 + createdThreadSeq }, ...summaries],
          },
        };
      });
      listener({
        ...frame,
        sequence: ++shellSeq,
        snapshot: {
          ...frame.snapshot,
          projects,
        },
      });
    };
    listener({
      ...frame,
      snapshot: {
        ...frame.snapshot,
        projects,
      },
    });
  });
};

const pushScheduleFail = () => {
  pushScheduleChange([
    makeSchedule("sched-live", "Hourly Smoke", {
      sourceThreadId: "thread-chrome",
      healthState: "attention",
    }),
  ]);
};

const pushScheduleRecover = () => {
  pushScheduleChange([
    makeSchedule("sched-live", "Hourly Smoke", {
      sourceThreadId: "thread-chrome",
      healthState: "healthy",
    }),
  ]);
};

const pushScheduleRunning = () => {
  pushScheduleChange([
    makeSchedule("sched-live", "Hourly Smoke", {
      sourceThreadId: "thread-chrome",
      healthState: "healthy",
      activeRunStatus: "running",
    }),
    makeSchedule("sched-added", "Nightly Audit", {
      healthState: "attention",
      paused: true,
    }),
  ]);
};

mount(() => {
  // Push schedule updates without an outside pointer click (which dismisses the Overview Overlay).
  cleanup(keymap.bind("mod+shift+1", pushScheduleRunning, { when: "always" }));
  cleanup(keymap.bind("mod+shift+2", pushScheduleFail, { when: "always" }));
  return (
  <Window id="main" title="OverviewHubProbe" defaultSize={{ width: 1440, height: 900 }}>
    <View class="flex-row items-center gap-1">
      <Text testID="probe.events" class="text-[1px] text-background">
        {() => events().join(",")}
      </Text>
      <BaseButton testID="probe.sched.fail" onPress={pushScheduleFail}>
        <Text class="text-[1px] text-background">fail</Text>
      </BaseButton>
      <BaseButton testID="probe.sched.recover" onPress={pushScheduleRecover}>
        <Text class="text-[1px] text-background">recover</Text>
      </BaseButton>
      <BaseButton testID="probe.sched.running" onPress={pushScheduleRunning}>
        <Text class="text-[1px] text-background">running</Text>
      </BaseButton>
      <BaseButton
        testID="probe.review.update"
        onPress={() => {
          reviewVariant = "updated";
        }}
      >
        <Text class="text-[1px] text-background">review</Text>
      </BaseButton>
      <BaseButton
        testID="probe.turn.complete"
        onPress={() => {
          emitCompletedTurnOnChrome();
        }}
      >
        <Text class="text-[1px] text-background">turn-complete</Text>
      </BaseButton>
    </View>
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
  );
});
