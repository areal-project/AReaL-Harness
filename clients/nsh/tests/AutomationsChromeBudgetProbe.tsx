import { Storage, Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell, createThreadPersistenceStore } from "../app-shell/AppShell";
import type {
  DomainCallSpec,
  DomainMutationSpec,
  DomainSubscribeSpec,
  DomainTransport,
} from "../shared/domainTransport";
import type { SettingsLocale } from "../components/settings-kit/types";
import { createMockWorkbenchHost, SAMPLE_SCHEDULE_RECORDS } from "./NativeSettingsTasksProbe";

const [sample] = SAMPLE_SCHEDULE_RECORDS;

type MockTask = Record<string, unknown> & {
  taskId: string;
  projectId: string | null;
  progressSeq: number;
  readProgressSeq: number;
};

function makeTask(overrides: Partial<MockTask> & { taskId: string; title: string }): MockTask {
  return {
    ...sample,
    projectId: "proj-areal",
    claimedRunCount: 1,
    createdRevision: 1,
    revision: 2,
    paused: false,
    completionState: "active",
    latestFinding: null,
    completionSummary: null,
    progressSeq: 0,
    readProgressSeq: 0,
    sourceThreadId: null,
    workspacePreference: "local",
    lastProgressAtMs: "2000",
    runs: [],
    ...overrides,
  };
}

function buildDataset(dataset: string): MockTask[] {
  if (dataset === "empty") return [];
  if (dataset === "single") {
    return [
      makeTask({
        taskId: "t-single",
        title: "Daily greeting",
        paused: true,
        completionState: "completed",
        completionSummary: "Greeting sent cleanly.",
        nextRunAt: null,
      }),
    ];
  }
  return [
    makeTask({
      taskId: "t-ci",
      title: "Weekly CI Flake Patrol",
      projectId: "proj-areal",
      progressSeq: 2,
      readProgressSeq: 1,
      latestFinding: "0 flakes this week; Verify PR P50 dropped to 5.3m",
      runs: [
        {
          ...sample.runs[0],
          runId: "run-ci-1",
          status: "completed",
          summary: "0 flakes this week; Verify PR P50 dropped to 5.3m",
        },
      ],
    }),
    makeTask({
      taskId: "t-relay",
      title: "Relay Latency Soak Watch",
      projectId: "proj-other",
      progressSeq: 0,
      readProgressSeq: 0,
      latestFinding: "P99 18ms, 0 disconnects",
    }),
    makeTask({
      taskId: "t-done",
      title: "Verify PR Merge Queue",
      projectId: "proj-areal",
      paused: true,
      completionState: "completed",
      nextRunAt: null,
      progressSeq: 1,
      readProgressSeq: 0,
      latestFinding: "PR merged and watcher stopped automatically",
      runs: [
        {
          ...sample.runs[0],
          runId: "run-done-1",
          status: "completed",
          summary: "PR merged and watcher stopped automatically",
        },
      ],
    }),
  ];
}

function mountProbe() {
  const ready = signal(false);
  const locale = signal<SettingsLocale>("en");
  const markReadLog = signal<string[]>([]);
  let tasks: MockTask[] = [];

  const host = createMockWorkbenchHost({ enableSchedules: true });
  const watchers = new Set<DomainSubscribeSpec>();
  const notify = () => {
    for (const w of watchers) w.onDelta({}, {} as never);
  };

  Object.assign(host, {
    domainTransport: {
      getConnectionState: () => ({
        phase: "connected",
        domainsV1Negotiated: true,
        nativeParent: true,
        readOnly: false,
        hostId: "chrome-budget-host",
      }),
      onConnectionStateChange: () => () => {},
      watch: async (spec: DomainSubscribeSpec) => {
        watchers.add(spec);
        return { snapshot: { revision: 1 }, dispose: async () => watchers.delete(spec) };
      },
      call: async ({ method, params, scope }: DomainCallSpec) => {
        if (method === "domain.schedules.threadPostbacks") return { postbacks: [] };
        if (method === "domain.schedules.get" || method === "domain.schedules.globalGet") {
          return { task: tasks.find((t) => t.taskId === params.taskId) };
        }
        if (method === "domain.schedules.list" && scope.kind === "project") {
          return { tasks: tasks.filter((t) => t.projectId === scope.projectId) };
        }
        if (method === "domain.schedules.hostOverview" && scope.kind === "host") {
          return { tasks };
        }
        throw Error(method);
      },
      mutate: async ({ method, params }: DomainMutationSpec) => {
        const target = tasks.find((t) => t.taskId === params.taskId);
        if (!target) throw Error("unknown task: " + String(params.taskId));
        if (method.endsWith("markRead") || method.endsWith("MarkRead")) {
          target.readProgressSeq = Number(params.upToProgressSeq);
          markReadLog.set([...markReadLog(), `${target.taskId}:${target.readProgressSeq}`]);
          notify();
          return { taskId: target.taskId, status: "completed" };
        }
        throw Error(method);
      },
      receipt: async () => ({
        commandId: "cmd",
        admissionState: "accepted",
        submissionUnknown: false,
      }),
    } as unknown as DomainTransport,
  });

  const store = createThreadPersistenceStore("chrome-budget-probe");

  void Promise.all([Storage.getItem("dataset"), Storage.getItem("locale")]).then(
    ([ds, loc]) => {
      tasks = buildDataset(ds ?? "multi-unread");
      locale.set(loc === "zh-CN" ? "zh-CN" : "en");
      ready.set(true);
    },
  );

  mount(() => (
    <Window id="main" title="Automations Chrome Budget Probe" defaultSize={{ width: 1360, height: 900 }}>
      {() => {
        if (!ready()) return <View class="flex-1 bg-background" />;
        return (
          <View class="flex-1 flex-col">
            <Text testID="budget.markReadLog" class="text-[10px] text-muted-foreground">
              {() => JSON.stringify(markReadLog())}
            </Text>
            <AppShell adapter={host} demo={false} store={store} nativeLocale={locale()} />
          </View>
        );
      }}
    </Window>
  ));
}

mountProbe();
