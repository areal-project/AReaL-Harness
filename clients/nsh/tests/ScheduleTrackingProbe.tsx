import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell, createThreadPersistenceStore } from "../app-shell/AppShell";
import type { TimelineItem } from "../features/chat/types";
import { createMockWorkbenchHost, SAMPLE_SCHEDULE_RECORDS } from "./NativeSettingsTasksProbe";
import type { DomainTransport, DomainSubscribeSpec, DomainMutationSpec, DomainCallSpec } from "../shared/domainTransport";

const host = createMockWorkbenchHost({ enableSchedules: true });
const summary = signal("initial");
const [sample] = SAMPLE_SCHEDULE_RECORDS;
function rule(id: string, completed = false) {
  return { ...sample, title: id, taskId: id, claimedRunCount: completed ? 1 : 0, createdRevision: 1,
    revision: completed ? 2 : 1, paused: completed, completionState: completed ? "completed" : "active",
    latestFinding: completed ? "Found the release" : null,
    progressSeq: completed ? 1 : 0, readProgressSeq: 0, runs: [], threadId: null,
    sourceThreadId: "thread-task-101", workspacePreference: "local", lastProgressAtMs: "2000" };
}
let tasks = [rule("watch"), rule("done", true), rule("undo")];
let ownerTasks = [
  { ...rule("global"), scopeKind: "global_internal", projectId: null, sourceThreadId: null,
    progressSeq: 1, latestFinding: "Standalone progress", claimedRunCount: 1 },
  { ...rule("orphan"), healthState: "orphan", healthReason: "registrationChanged",
    runs: [{ ...sample.runs[0], runId: "live", status: "running", completedAt: null }] },
];
const openThread = host.openThread;
function tool(id: string, task: ReturnType<typeof rule>): TimelineItem {
  const body = { task: { ...task, id: task.taskId }, result: { status: "completed", taskId: task.taskId },
    receipt: { requestId: id, method: "areal/task/create" } };
  return { id, type: "dynamicToolCall", tool: "scheduled_task_create", text: "", status: "completed", success: true,
    arguments: {}, contentItems: [{ type: "inputText", text: JSON.stringify(body) }] };
}
host.openThread = async (...args) => {
  const opened = await openThread(...args);
  if (opened.identity.threadId === "thread-task-101") {
    Object.assign(opened.snapshot.thread as object, { turns: [
      { id: "a", status: "completed", startedAt: 1, items: [
        { id: "first", type: "userMessage", text: "Before", createdAtMs: 1000 },
        tool("t1", tasks[0]), tool("t2", tasks[1]), tool("t3", tasks[2]),
      ] },
      { id: "b", status: "completed", startedAt: 3, items: [
        { id: "last", type: "userMessage", text: "After", createdAtMs: 3000 }, tool("t4", tasks[0]),
      ] },
    ] });
  }
  return opened;
};
const watchers = new Set<DomainSubscribeSpec>();
const notify = () => { for (const w of watchers) w.onDelta({}, {} as never); };
let pending: { taskId: string; status: string } | undefined;
Object.assign(host, { domainTransport: {
  getConnectionState: () => ({ phase: "connected", domainsV1Negotiated: true, nativeParent: true, readOnly: false, hostId: "test" }),
  onConnectionStateChange: () => () => {},
  watch: async (spec: DomainSubscribeSpec) => {
    watchers.add(spec);
    return { snapshot: { revision: 1 }, dispose: async () => watchers.delete(spec) };
  },
  call: async ({method, params, scope}: DomainCallSpec) => {
    if (method === "domain.schedules.threadPostbacks") return { postbacks: params.threadId === "thread-task-101" ? [{
      postbackId: "p1", taskId: "done", taskTitleSnapshot: "Done", summaryText: "Found the release",
      progressSeq: 1, createdAtMs: "2000", outcomeKind: "completed",
    }] : [] };
    if (method === "domain.schedules.get") return { task: tasks.find(t => t.taskId === params.taskId) };
    if (method === "domain.schedules.globalGet" && scope.kind === "host") {
      const task = ownerTasks.find(t => t.taskId === params.taskId);
      return { task: task?.taskId === "orphan" ? { ...task, title: "Stored owner detail" } : task };
    }
    if (method === "domain.schedules.list" && scope.kind === "project") return { tasks };
    if (method === "domain.schedules.hostOverview" && scope.kind === "host") return { tasks: [...tasks, ...ownerTasks] };
    throw Error(method);
  },
  mutate: async ({method,params,scope}: DomainMutationSpec) => {
    const task = tasks.find(t => t.taskId === params.taskId);
    if (method.endsWith("Create")) {
      summary.set(JSON.stringify(params));
      return {taskId:"new",status:"completed"};
    }
    const ownerTask = ownerTasks.find(t => t.taskId === params.taskId);
    if (scope.kind === "host" && ownerTask) {
      if (method === "domain.schedules.globalMarkRead") {
        ownerTask.readProgressSeq = Number(params.upToProgressSeq);
        summary.set("globalMarkRead " + ownerTask.taskId + " " + ownerTask.readProgressSeq);
      } else if (method === "domain.schedules.globalControl") {
        if (params.action === "pause") ownerTask.paused = true;
        if (params.action === "stopRun" && params.expectedRunId !== "live") throw Error("wrong run");
        if (params.action === "delete") ownerTasks = ownerTasks.filter(t => t !== ownerTask);
        ownerTask.revision++;
        summary.set("globalControl " + ownerTask.taskId + " " + params.action);
      } else throw Error(method);
      notify();
      return { taskId: ownerTask.taskId, status: "completed" };
    }
    if (!task || scope.kind !== "project") throw Error(method);
    if (method.endsWith("markRead")) {
      task.readProgressSeq = Number(params.upToProgressSeq);
      summary.set("read " + task.taskId + " " + task.readProgressSeq);
    } else if (method.endsWith("update")) {
      task.title = String(params.title);
      task.revision++;
      summary.set("updated " + task.taskId);
    } else {
      if (params.action === "delete") tasks = tasks.filter(t => t !== task);
      if (params.action === "pause") task.paused = true;
      if (params.action === "reopen") {task.paused = false; task.completionState = "active";}
      task.revision++;
      summary.set([params.action,task.taskId,params.safeUndo].join(" "));
    }
    notify();
    pending = {taskId:task.taskId,status:"completed"};
    if (params.action === "pause") throw Error("lost reply");
    return pending;
  },
  receipt: async ({commandId}: {commandId:string}) => {
    summary.set("receipt " + summary());
    return { commandId, result: pending, admissionState:"accepted", submissionUnknown:false };
  },
} as unknown as DomainTransport });
const store = createThreadPersistenceStore("schedule-tracking-probe");
mount(() => <Window id="main" defaultSize={{ width: 1450, height: 1200 }}>
  <View class="flex-1"><Text testID="probe.status">{summary()}</Text>
    <AppShell adapter={host} demo={false} store={store} nativeLocale="zh-CN" />
  </View>
</Window>);
