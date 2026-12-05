import * as protocol from "@areal/workbench/desktop-contract/generated/management-tasks-protocol";
import * as ownerProtocol from "@areal/workbench/desktop-contract/generated/management-owner-directory-protocol";
import { isCoreThread, modelRecord } from "@areal/workbench/core-model-contract";
import * as conversation from "@areal/workbench/desktop-contract/conversation";
export type ScheduleRule = Schedule["rule"];
export type Schedule = NonNullable<Task["scheduleV2"]>;
export type LegacySchedule = NonNullable<Task["schedule"]>;
export type TaskWorker = NonNullable<TaskRun["workers"]>[number];
export type TaskRun =
  import("@areal/workbench/desktop-contract/generated/management-tasks-protocol").ResponseMap["taskRun"];
export type Task =
  import("@areal/workbench/desktop-contract/generated/management-tasks-protocol").ResponseMap["task"];
export type InboxEntry =
  import("@areal/workbench/desktop-contract/generated/management-tasks-protocol").ResponseMap["taskInbox"]["data"][number];
const integer = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);
function schedule(value: unknown): value is Schedule {
  return protocol.responses.taskSchedulePreview({
    coreNow: 0,
    from: 0,
    schedule: value,
    timeZone: "UTC",
    occurrences: [],
    warnings: [],
  });
}

function taskRun(value: unknown): value is TaskRun {
  return protocol.responses.taskRun(value);
}

function task(value: unknown): value is Task {
  return protocol.responses.task(value);
}

function readTask(value: unknown): Task {
  if (!task(value)) throw new Error("Core 任务结构无效");
  return value;
}
function readTaskAdmission(value: unknown): Task {
  if (!task(value))
    throw Object.assign(new Error("Core 任务受理结果不完整，请查询原请求"), {
      code: "ADMISSION_RESULT_INVALID",
      submissionUnknown: true,
      outcome: { kind: "unconfirmed" },
      recovery: { kind: "queryOriginal" },
    });
  return value;
}
function readTaskRun(value: unknown): TaskRun {
  if (!taskRun(value)) throw new Error("Core 任务运行结构无效");
  return value;
}
function readTaskPage(value: unknown): {
  data: Task[];
  nextCursor?: string | null;
  hasMore?: boolean;
} {
  if (
    !modelRecord(value) ||
    !Array.isArray(value.data) ||
    !value.data.every(task) ||
    (value.nextCursor != null && typeof value.nextCursor !== "string") ||
    (value.hasMore !== undefined && typeof value.hasMore !== "boolean")
  )
    throw new Error("Core 任务目录结构无效");
  return { ...value, data: value.data, nextCursor: value.nextCursor, hasMore: value.hasMore };
}
function inboxEntry(value: unknown): value is InboxEntry {
  return protocol.responses.taskInbox({ data: [value], nextCursor: null });
}

function readInboxPage(value: unknown): { data: InboxEntry[]; nextCursor?: string | null } {
  if (
    !modelRecord(value) ||
    !Array.isArray(value.data) ||
    !value.data.every(inboxEntry) ||
    (value.nextCursor != null && typeof value.nextCursor !== "string")
  )
    throw new Error("Core 任务收件箱结构无效");
  return { ...value, data: value.data, nextCursor: value.nextCursor };
}
export {
  taskDirectoryRow,
  readTaskDirectoryRow,
  readDirectoryPage,
  readDirectoryRows,
  readAttentionPage,
  readOwnerBarrier,
  readOwnerInvalidation,
  readTask,
  readTaskAdmission,
  readTaskRun,
  readTaskPage,
  readInboxPage,
  readTaskRequest,
  task,
  inboxEntry,
  taskRun,
  schedule,
  isTaskDraftSend,
  readTaskDraftSend,
  localTaskRequest,
  localTaskResponse,
  draftRead,
};

export type TaskRequest = Record<string, unknown> & {
  operation: string;
  projectId?: string;
  requestId?: string;
  draftId?: string;
  viewId?: string;
  threadId?: string;
  taskId?: string;
  sourceThreadId?: string;
  turnId?: string;
  digest?: string;
  timeZone?: string;
  cwd?: string;
  effort?: string;
  limit?: number;
  expectedRevision?: number;
  model?: { providerId: string; modelId: string } | null;
  delivery?: "thread" | "newThread";
  parameters?: Record<string, unknown>;
};
function readTaskRequest(value: Record<string, unknown>): TaskRequest {
  if (!taskRequest(value)) throw new Error("任务请求结构无效");
  return value;
}
function taskRequest(value: Record<string, unknown>): value is TaskRequest {
  return (
    typeof value.operation === "string" &&
    [
      "projectId",
      "requestId",
      "draftId",
      "viewId",
      "threadId",
      "taskId",
      "sourceThreadId",
      "turnId",
      "digest",
      "timeZone",
      "cwd",
      "effort",
    ].every((key) => value[key] === undefined || typeof value[key] === "string") &&
    (value.limit === undefined || typeof value.limit === "number") &&
    (value.expectedRevision === undefined || typeof value.expectedRevision === "number") &&
    (value.delivery === undefined ||
      value.delivery === "thread" ||
      value.delivery === "newThread") &&
    (value.parameters === undefined || modelRecord(value.parameters)) &&
    (value.model == null ||
      (modelRecord(value.model) &&
        typeof value.model.providerId === "string" &&
        typeof value.model.modelId === "string"))
  );
}

export type TaskDraftSend = { threadId: string; turnId?: string };
function isTaskDraftSend(value: unknown): value is TaskDraftSend {
  return (
    modelRecord(value) &&
    typeof value.threadId === "string" &&
    (value.turnId === undefined || typeof value.turnId === "string")
  );
}
function readTaskDraftSend(value: unknown): TaskDraftSend {
  if (!isTaskDraftSend(value)) throw new Error("任务草稿受理结构无效");
  return value;
}

export type ScheduleIntent =
  import("@areal/workbench/desktop-contract/generated/management-tasks-protocol").RequestMap["taskSchedulePreview"]["schedule"];
export type DraftMessage = { id: string; role: "user" | "assistant"; text: string };
export type DraftProposal = {
  action?: "pause" | "resume" | "cancel";
  taskId?: string;
  expectedRevision?: number;
  objective?: string;
  mode?: "scheduled";
  threadId?: string;
  sourceThreadId?: string;
  scheduleV2?: ScheduleIntent;
  interactionMode?: "interactive";
  tokenBudget?: number;
  maxTurns?: number;
  maxActiveSeconds?: number;
};
export type DraftRead = {
  threadId: string;
  turnId: string | null;
  running: boolean;
  messages: DraftMessage[];
  proposal: DraftProposal | null;
  digest: string | null;
  error: string;
  timeZone: string;
  thread: import("../core-model-contract.js").CoreThread & { cwd: string };
  preview?: import("@areal/workbench/desktop-contract/generated/management-tasks-protocol").ResponseMap["taskSchedulePreview"];
  task?: Task;
};
export type LocalTaskRequestMap = {
  taskDraftStart: {
    projectId: string;
    operation: "taskDraftStart";
    draftId: string;
    timeZone?: string;
    cwd?: string;
    taskId?: string;
  };
  taskDraftSend: {
    projectId: string;
    operation: "taskDraftSend";
    threadId: string;
    requestId?: string;
    timeZone?: string;
    model?: { providerId: string; modelId: string } | null;
    effort?: string;
  } & import("./conversation.js").Message;
  taskDraftConfirm: {
    projectId: string;
    operation: "taskDraftConfirm";
    threadId: string;
    turnId: string;
    digest: string;
  };
  taskDraftRead: { projectId: string; operation: "taskDraftRead"; threadId: string };
  taskDraftHistory: { projectId: string; operation: "taskDraftHistory"; taskId: string };
  taskHistoryCapabilities: { projectId: string; operation: "taskHistoryCapabilities" };
  taskWatch: { projectId: string; operation: "taskWatch"; taskId: string; viewId: string };
  taskUnwatch: { projectId: string; operation: "taskUnwatch"; viewId: string };
};
export type LocalTaskResponseMap = {
  taskDraftStart: {
    threadId: string;
    requestId: string;
    modelNotice?: "effort-unsupported" | "model-unavailable";
  };
  taskDraftSend: TaskDraftSend;
  taskDraftConfirm: Task;
  taskDraftRead: DraftRead;
  taskDraftHistory: { messages: DraftMessage[]; threadId?: string; timeZone?: string };
  taskHistoryCapabilities: { enabled: boolean; runNow: boolean };
  taskWatch: Task;
  taskUnwatch: { removed: true };
};
function draftMessage(value: unknown): value is DraftMessage {
  return (
    modelRecord(value) &&
    typeof value.id === "string" &&
    (value.role === "user" || value.role === "assistant") &&
    typeof value.text === "string"
  );
}
function draftProposal(value: unknown): value is DraftProposal {
  return (
    modelRecord(value) &&
    ["taskId", "objective", "threadId", "sourceThreadId"].every(
      (key) => value[key] === undefined || typeof value[key] === "string",
    ) &&
    ["expectedRevision", "tokenBudget", "maxTurns", "maxActiveSeconds"].every(
      (key) => value[key] === undefined || integer(value[key]),
    ) &&
    (value.action === undefined ||
      (typeof value.action === "string" && ["pause", "resume", "cancel"].includes(value.action))) &&
    (value.mode === undefined || value.mode === "scheduled") &&
    (value.interactionMode === undefined || value.interactionMode === "interactive") &&
    (value.scheduleV2 === undefined ||
      protocol.requests.taskSchedulePreview({
        operation: "taskSchedulePreview",
        projectId: "",
        schedule: value.scheduleV2,
        count: 5,
      }))
  );
}
function draftRead(value: unknown): value is DraftRead {
  return (
    modelRecord(value) &&
    typeof value.threadId === "string" &&
    (value.turnId === null || typeof value.turnId === "string") &&
    typeof value.running === "boolean" &&
    Array.isArray(value.messages) &&
    value.messages.every(draftMessage) &&
    (value.proposal === null || draftProposal(value.proposal)) &&
    (value.digest === null || typeof value.digest === "string") &&
    typeof value.error === "string" &&
    typeof value.timeZone === "string" &&
    isCoreThread(value.thread) &&
    modelRecord(value.thread) &&
    typeof value.thread.cwd === "string" &&
    (value.preview === undefined || protocol.responses.taskSchedulePreview(value.preview)) &&
    (value.task === undefined || task(value.task))
  );
}
function localTaskRequest(value: unknown): value is LocalTaskRequestMap[keyof LocalTaskRequestMap] {
  if (!modelRecord(value) || typeof value.projectId !== "string") return false;
  switch (value.operation) {
    case "taskDraftStart":
      return (
        typeof value.draftId === "string" &&
        ["timeZone", "cwd", "taskId"].every(
          (key) => value[key] === undefined || typeof value[key] === "string",
        )
      );
    case "taskDraftSend":
      return (
        typeof value.threadId === "string" &&
        ["requestId", "timeZone", "effort"].every(
          (key) => value[key] === undefined || typeof value[key] === "string",
        ) &&
        (value.model == null ||
          (modelRecord(value.model) &&
            typeof value.model.providerId === "string" &&
            typeof value.model.modelId === "string")) &&
        conversation.message(value)
      );
    case "taskDraftConfirm":
      return ["threadId", "turnId", "digest"].every((key) => typeof value[key] === "string");
    case "taskDraftRead":
      return typeof value.threadId === "string";
    case "taskDraftHistory":
      return typeof value.taskId === "string";
    case "taskHistoryCapabilities":
      return true;
    case "taskWatch":
      return typeof value.taskId === "string" && typeof value.viewId === "string";
    case "taskUnwatch":
      return typeof value.viewId === "string";
    default:
      return false;
  }
}
function localTaskResponse(operation: string, value: unknown) {
  if (operation === "taskDraftSend") return isTaskDraftSend(value);
  if (operation === "taskDraftConfirm" || operation === "taskWatch") return task(value);
  if (operation === "taskDraftRead") return draftRead(value);
  if (!modelRecord(value)) return false;
  if (operation === "taskUnwatch") return value.removed === true;
  if (operation === "taskHistoryCapabilities")
    return typeof value.enabled === "boolean" && typeof value.runNow === "boolean";
  if (operation === "taskDraftStart")
    return (
      typeof value.threadId === "string" &&
      typeof value.requestId === "string" &&
      (value.modelNotice === undefined ||
        value.modelNotice === "effort-unsupported" ||
        value.modelNotice === "model-unavailable")
    );
  if (operation === "taskDraftHistory")
    return (
      Array.isArray(value.messages) &&
      value.messages.every(draftMessage) &&
      ["threadId", "timeZone"].every(
        (key) => value[key] === undefined || typeof value[key] === "string",
      )
    );
  return false;
}

export type RunDirectoryRow =
  import("@areal/workbench/desktop-contract/generated/management-owner-directory-protocol").RunDirectoryRow;
export type TaskDirectoryRow =
  import("@areal/workbench/desktop-contract/generated/management-owner-directory-protocol").TaskDirectoryRow;
export type OwnerAttention =
  import("@areal/workbench/desktop-contract/generated/management-owner-directory-protocol").OwnerAttention;
export type OwnerNoticeFact =
  import("@areal/workbench/desktop-contract/generated/management-owner-directory-protocol").OwnerNoticeFact;
export type OwnerBarrier =
  import("@areal/workbench/desktop-contract/generated/management-owner-directory-protocol").OwnerWatch;
export type OwnerInvalidation =
  import("@areal/workbench/desktop-contract/generated/management-owner-directory-protocol").OwnerInvalidation;
const boundedPreview = (value: string | null | undefined, bytes: number) =>
  value == null || new TextEncoder().encode(value).length <= bytes;
function taskDirectoryRow(value: unknown): value is TaskDirectoryRow {
  return (
    ownerProtocol.isTaskDirectoryRow(value) &&
    boundedPreview(value.objectivePreview, 512) &&
    boundedPreview(value.latestRun?.reasonPreview, 256) &&
    boundedPreview(value.activeRun?.reasonPreview, 256)
  );
}
function readTaskDirectoryRow(value: unknown): TaskDirectoryRow {
  if (!taskDirectoryRow(value)) throw new Error("Core 任务摘要结构无效");
  return value;
}
function readOwnerBarrier(value: unknown) {
  if (!ownerProtocol.isOwnerWatch(value)) throw new Error("Core owner watch 屏障结构无效");
  return value;
}
function readOwnerInvalidation(value: unknown) {
  if (
    !ownerProtocol.isOwnerInvalidation(value) ||
    !value.facts.every((fact) => boundedPreview(fact.objectivePreview, 512))
  )
    throw new Error("Core owner 失效通知结构无效");
  return value;
}
function readDirectoryPage(value: unknown) {
  if (!ownerProtocol.isTaskDirectoryPage(value) || !value.data.every(taskDirectoryRow))
    throw new Error("Core 任务摘要分页结构无效");
  return { ...value, nextCursor: value.nextCursor ?? null };
}
function readDirectoryRows(value: unknown) {
  if (!ownerProtocol.isTaskDirectoryRows(value) || !value.data.every(taskDirectoryRow))
    throw new Error("Core 任务摘要定向读取结构无效");
  return value;
}
function readAttentionPage(value: unknown) {
  if (
    !ownerProtocol.isOwnerAttentionPage(value) ||
    !value.data.every(
      (row) => boundedPreview(row.objectivePreview, 512) && boundedPreview(row.summary, 256),
    )
  )
    throw new Error("Core 任务关注分页结构无效");
  return { ...value, nextCursor: value.nextCursor ?? null };
}
