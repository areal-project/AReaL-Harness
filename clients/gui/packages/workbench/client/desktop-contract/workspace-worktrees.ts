import { modelRecord } from "@areal/workbench/core-model-contract";
import {
  responses,
  type ResponseMap,
} from "@areal/workbench/desktop-contract/generated/management-processes-protocol";
import {
  isLifecycleReceipt,
  type LifecycleReceipt,
} from "@areal/workbench/desktop-contract/shared";
import type { WorktreeSpec } from "../desktop-contract.js";

export type EnvironmentScript = { default: string; macos?: string; linux?: string };
export type EnvironmentDefinition = {
  id: string;
  name: string;
  setup: EnvironmentScript;
  cleanup: EnvironmentScript;
  actions: Array<{ id: string; name: string; script: EnvironmentScript }>;
};
export type WorktreeSettings = {
  worktreeRoot: string;
  branchPrefix: string;
  fetchBeforeCreate: boolean;
  autoCleanup: boolean;
  keepCount: number;
};
export type WorktreeRequest = Record<string, unknown> & {
  requestId?: string;
  projectId?: string;
  threadId?: string;
  sourceThreadId?: string;
  parentThreadId?: string;
  threadIds?: string[];
  logicalProjectId?: string;
  taskId?: string;
  executionProjectId?: string;
  operation?: string;
  source?: string;
  sourceRoot?: string;
  ref?: string;
  worktreeRoot?: string;
  branch?: string;
  branchPrefix?: string;
  worktree?: WorktreeSpec;
  environmentId?: string;
  environment?: EnvironmentDefinition;
  expectedRevision?: number;
  worktreeRequestId?: string;
  actionId?: string;
  automatic?: boolean;
  fetchBeforeCreate?: boolean;
  autoCleanup?: boolean;
  keepCount?: number;
};
export type WorktreeRecord = Record<string, unknown> & {
  directory: string;
  branch: string;
  base: string;
  target: string;
  cwd?: string;
  requestId?: string;
  sourceCwd?: string;
  relativeCwd?: string;
  sourceHead?: string;
  source?: string;
  sourceRef?: string | null;
  commonDir?: string;
  copied?: string[];
  createdAt?: string;
};
export type WorktreeState =
  | "creating"
  | "created"
  | "binding"
  | "settingUp"
  | "ready"
  | "cancelled"
  | "failed"
  | "unknown";
export type EnvironmentAttempt = {
  requestId: string;
  kind: "setup" | "cleanup" | "action";
  script: string;
  status: "running" | "unknown" | "succeeded" | "failed" | "cancelled";
  startedAt?: string;
  timeoutMs?: number;
  output?: string;
  actionId?: string;
  processId?: string;
  receipt?: ResponseMap["processStart"];
  message?: string;
  terminateRequestId?: string;
  closeRequestId?: string;
  cursor?: string | null;
  outputTruncated?: boolean;
  runtime?: ResponseMap["process"]["runtime"];
  managed?: ResponseMap["process"]["process"];
  finishedAt?: string;
  exitCode?: number | null;
};
export type DeletionAttempt = {
  requestId: string;
  status: "running" | "unknown" | "succeeded" | "blocked";
  blockers?: string[];
  stopRequestId?: string;
  stopReceipt?: LifecycleReceipt;
  result?: WorktreeRemoval;
};
export type WorktreeOperation = Record<string, unknown> & {
  kind: "thread" | "checkout";
  requestId: string;
  projectId: string;
  parameters: WorktreeRequest;
  state: WorktreeState;
  events?: Array<{ id: string; state: WorktreeState; time: string; message?: string }>;
  record?: WorktreeRecord;
  executionProjectId?: string;
  threadId?: string;
  turnId?: string;
  sourceRoot?: string;
  environment?: EnvironmentDefinition;
  environmentRevision?: number;
  settings?: WorktreeSettings;
  intent?: string;
  createdAt?: string;
  automatic?: boolean;
  usesSource?: boolean;
  message?: string;
  setup?: EnvironmentAttempt;
  cleanup?: EnvironmentAttempt;
  actions?: Record<string, EnvironmentAttempt>;
  deletion?: DeletionAttempt;
  deleted?: boolean;
  deletedAt?: string;
};
export type WorktreeRemoval = {
  requestId: string;
  creationId: string;
  directory: string;
  branch: string;
  target: string;
  removed: boolean;
};
function environmentScript(value: unknown): value is EnvironmentScript {
  return (
    modelRecord(value) &&
    typeof value.default === "string" &&
    ["macos", "linux"].every((key) => value[key] === undefined || typeof value[key] === "string")
  );
}
export function environmentDefinition(value: unknown): value is EnvironmentDefinition {
  return (
    modelRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    environmentScript(value.setup) &&
    environmentScript(value.cleanup) &&
    Array.isArray(value.actions) &&
    value.actions.every(
      (action) =>
        modelRecord(action) &&
        typeof action.id === "string" &&
        typeof action.name === "string" &&
        environmentScript(action.script),
    )
  );
}
export function worktreeSettings(value: unknown): value is WorktreeSettings {
  return (
    modelRecord(value) &&
    typeof value.worktreeRoot === "string" &&
    typeof value.branchPrefix === "string" &&
    typeof value.fetchBeforeCreate === "boolean" &&
    typeof value.autoCleanup === "boolean" &&
    typeof value.keepCount === "number"
  );
}
export function isWorktreeRecord(value: unknown): value is WorktreeRecord {
  return (
    modelRecord(value) &&
    ["directory", "branch", "base", "target"].every((key) => typeof value[key] === "string") &&
    [
      "cwd",
      "requestId",
      "sourceCwd",
      "relativeCwd",
      "sourceHead",
      "source",
      "commonDir",
      "createdAt",
    ].every((key) => value[key] === undefined || typeof value[key] === "string") &&
    (value.sourceRef == null || typeof value.sourceRef === "string") &&
    (value.copied === undefined ||
      (Array.isArray(value.copied) && value.copied.every((item) => typeof item === "string")))
  );
}
export function readWorktreeRequest(value: unknown): WorktreeRequest {
  if (!isWorktreeRequest(value)) throw new Error("工作树请求字段无效");
  return value;
}
export function isWorktreeRequest(value: unknown): value is WorktreeRequest {
  const worktree = modelRecord(value) && modelRecord(value.worktree) ? value.worktree : {};
  return (
    modelRecord(value) &&
    [
      "requestId",
      "projectId",
      "threadId",
      "sourceThreadId",
      "parentThreadId",
      "logicalProjectId",
      "taskId",
      "executionProjectId",
      "operation",
      "source",
      "sourceRoot",
      "ref",
      "worktreeRoot",
      "branch",
      "branchPrefix",
      "environmentId",
      "worktreeRequestId",
      "actionId",
    ].every((key) => value[key] === undefined || typeof value[key] === "string") &&
    (value.expectedRevision === undefined || typeof value.expectedRevision === "number") &&
    ["automatic", "fetchBeforeCreate", "autoCleanup"].every(
      (key) => value[key] === undefined || typeof value[key] === "boolean",
    ) &&
    (value.keepCount === undefined || typeof value.keepCount === "number") &&
    (value.threadIds === undefined ||
      (Array.isArray(value.threadIds) && value.threadIds.every((id) => typeof id === "string"))) &&
    (value.environment === undefined || environmentDefinition(value.environment)) &&
    (value.worktree === undefined ||
      (modelRecord(value.worktree) &&
        ["sourceRoot", "ref", "worktreeRoot", "branch", "branchPrefix", "environmentId"].every(
          (key) => worktree[key] === undefined || typeof worktree[key] === "string",
        ) &&
        (value.worktree.environmentRevision === undefined ||
          typeof value.worktree.environmentRevision === "number") &&
        (value.worktree.mode === undefined ||
          value.worktree.mode === "source" ||
          value.worktree.mode === "worktree")))
  );
}
export function environmentAttempt(value: unknown): value is EnvironmentAttempt {
  return (
    modelRecord(value) &&
    ["requestId", "script"].every((key) => typeof value[key] === "string") &&
    typeof value.kind === "string" &&
    ["setup", "cleanup", "action"].includes(value.kind) &&
    typeof value.status === "string" &&
    ["running", "unknown", "succeeded", "failed", "cancelled"].includes(value.status) &&
    (value.timeoutMs === undefined || typeof value.timeoutMs === "number") &&
    [
      "actionId",
      "processId",
      "message",
      "terminateRequestId",
      "closeRequestId",
      "finishedAt",
      "startedAt",
      "output",
    ].every((key) => value[key] === undefined || typeof value[key] === "string") &&
    (value.cursor == null || typeof value.cursor === "string") &&
    (value.outputTruncated === undefined || typeof value.outputTruncated === "boolean") &&
    (value.exitCode == null || typeof value.exitCode === "number") &&
    (value.receipt === undefined || responses.processStart(value.receipt)) &&
    (value.runtime === undefined ||
      value.runtime === null ||
      responses.processWait({
        timedOut: false,
        runtime: value.runtime,
      })) &&
    (value.managed === undefined ||
      responses.processes({
        data: [value.managed],
      }))
  );
}
function deletionAttempt(value: unknown): value is DeletionAttempt {
  return (
    modelRecord(value) &&
    typeof value.requestId === "string" &&
    typeof value.status === "string" &&
    ["running", "unknown", "succeeded", "blocked"].includes(value.status) &&
    (value.blockers === undefined ||
      (Array.isArray(value.blockers) &&
        value.blockers.every((item) => typeof item === "string"))) &&
    (value.stopRequestId === undefined || typeof value.stopRequestId === "string") &&
    (value.stopReceipt === undefined || isLifecycleReceipt(value.stopReceipt)) &&
    (value.result === undefined || isWorktreeRemoval(value.result))
  );
}
export function readOperation(value: unknown): WorktreeOperation {
  if (!isOperation(value)) throw new Error("工作树创建日志无效");
  return value;
}
export function isOperation(value: unknown): value is WorktreeOperation {
  return (
    modelRecord(value) &&
    ["requestId", "projectId"].every((key) => typeof value[key] === "string") &&
    (value.kind === "thread" || value.kind === "checkout") &&
    worktreeState(value.state) &&
    isWorktreeRequest(value.parameters) &&
    (value.events === undefined ||
      (Array.isArray(value.events) &&
        value.events.every(
          (event) =>
            modelRecord(event) &&
            ["id", "time"].every((key) => typeof event[key] === "string") &&
            worktreeState(event.state) &&
            (event.message === undefined || typeof event.message === "string"),
        ))) &&
    [
      "executionProjectId",
      "threadId",
      "turnId",
      "sourceRoot",
      "intent",
      "createdAt",
      "message",
      "deletedAt",
    ].every((key) => value[key] === undefined || typeof value[key] === "string") &&
    ["automatic", "usesSource", "deleted"].every(
      (key) => value[key] === undefined || typeof value[key] === "boolean",
    ) &&
    (value.environmentRevision === undefined || typeof value.environmentRevision === "number") &&
    (value.record === undefined || isWorktreeRecord(value.record)) &&
    (value.settings === undefined || worktreeSettings(value.settings)) &&
    (value.environment === undefined || environmentDefinition(value.environment)) &&
    (value.setup === undefined || environmentAttempt(value.setup)) &&
    (value.cleanup === undefined || environmentAttempt(value.cleanup)) &&
    (value.actions === undefined ||
      (modelRecord(value.actions) && Object.values(value.actions).every(environmentAttempt))) &&
    (value.deletion === undefined || deletionAttempt(value.deletion))
  );
}

export function isWorktreeRemoval(value: unknown): value is WorktreeRemoval {
  return (
    modelRecord(value) &&
    ["requestId", "creationId", "directory", "branch", "target"].every(
      (key) => typeof value[key] === "string",
    ) &&
    typeof value.removed === "boolean"
  );
}
export function readWorktreeRemoval(value: unknown): WorktreeRemoval {
  if (!isWorktreeRemoval(value)) throw new Error("工作树删除回执结构无效");
  return value;
}
export function readEnvironmentProcess(value: unknown): ResponseMap["process"] {
  if (!responses.process(value)) throw new Error("环境脚本运行状态无效");
  return value;
}
export function readEnvironmentOutput(value: unknown): ResponseMap["processOutput"] {
  if (!responses.processOutput(value)) throw new Error("环境脚本输出页无效");
  return value;
}

function worktreeState(value: unknown): value is WorktreeState {
  return (
    typeof value === "string" &&
    [
      "creating",
      "created",
      "binding",
      "settingUp",
      "ready",
      "cancelled",
      "failed",
      "unknown",
    ].includes(value)
  );
}
