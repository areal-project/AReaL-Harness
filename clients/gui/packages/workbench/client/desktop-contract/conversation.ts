import type {
  MessageContent,
  PluginCommandRef,
  Message,
  ReviewComment,
  ContextPart,
  WorktreeSpec,
  SideSelection,
  SideAnchor,
  Requests,
  Name,
  TurnAdmission,
  SubmissionRead,
  SideContext,
  Response,
} from "./types/conversation.js";
export type * from "./types/conversation.js";
import {
  modelRecord,
  count,
  resourceRef,
  isDesktopSnapshot,
  isLifecycleReceipt,
  admission,
  isSubmissionOutcomes,
  isOperationRef,
  clientOptions,
  isQueue,
} from "@areal/workbench/desktop-contract/shared";
import { isCoreTurn } from "@areal/workbench/core-model-contract";
import {
  historyPage,
  historySummary,
} from "@areal/workbench/desktop-contract/conversation-history";
import { modelRef, parameters, strings } from "@areal/workbench/desktop-contract/provider";
import * as managementTasks from "@areal/workbench/desktop-contract/management-tasks";
function identifier(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 256;
}
function uuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f-]{36}$/.test(value);
}
function only(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).every((key) => keys.includes(key));
}
function messageContent(value: unknown): value is MessageContent {
  if (!modelRecord(value) || (value._meta !== undefined && !modelRecord(value._meta))) return false;
  if (value.type === "text") return typeof value.text === "string" && !!value.text;
  if (value.type === "resource_link")
    return (
      typeof value.uri === "string" &&
      typeof value.name === "string" &&
      (value.mimeType === undefined || typeof value.mimeType === "string")
    );
  return (
    value.type === "resource" &&
    modelRecord(value.resource) &&
    typeof value.resource.uri === "string" &&
    (typeof value.resource.text === "string" || typeof value.resource.blob === "string") &&
    (value.resource.text === undefined || typeof value.resource.text === "string") &&
    (value.resource.blob === undefined || typeof value.resource.blob === "string") &&
    (value.resource.mimeType === undefined || typeof value.resource.mimeType === "string")
  );
}
function reviewComment(value: unknown): value is ReviewComment {
  const start = modelRecord(value) ? Number(value.start) : NaN;
  const end = modelRecord(value) ? Number(value.end) : NaN;
  return (
    modelRecord(value) &&
    only(value, [
      "id",
      "path",
      "root",
      "scope",
      "ref",
      "token",
      "head",
      "base",
      "side",
      "start",
      "end",
      "snippet",
      "body",
    ]) &&
    ["id", "path", "root", "scope", "ref", "token", "head", "base", "snippet", "body"].every(
      (key) => typeof value[key] === "string" && value[key].length <= 64 * 1024,
    ) &&
    (value.side === "additions" || value.side === "deletions") &&
    Number.isSafeInteger(value.start) &&
    Number.isSafeInteger(value.end) &&
    start > 0 &&
    end >= start &&
    end - start <= 999
  );
}
function contextPart(value: unknown): value is ContextPart {
  return (
    modelRecord(value) &&
    only(value, ["type", "comment"]) &&
    value.type === "reviewComment" &&
    reviewComment(value.comment)
  );
}
function message(value: unknown): value is Message & Record<string, unknown> {
  return (
    modelRecord(value) &&
    (value.text === undefined || typeof value.text === "string") &&
    (value.command === undefined || pluginCommand(value.command)) &&
    (value.attachments === undefined ||
      (Array.isArray(value.attachments) &&
        value.attachments.length <= 16 &&
        value.attachments.every(
          (item) =>
            modelRecord(item) &&
            ["image", "audio", "file"].some((type) => item.type === type) &&
            typeof item.url === "string" &&
            /^areal:\/\/blob\/[A-Za-z0-9_-]+$/.test(item.url) &&
            ["name", "mimeType"].every(
              (key) => item[key] === undefined || typeof item[key] === "string",
            ) &&
            (item._meta === undefined || modelRecord(item._meta)),
        ))) &&
    (value.mcpContent === undefined ||
      (Array.isArray(value.mcpContent) &&
        value.mcpContent.length <= 32 &&
        value.mcpContent.every(messageContent))) &&
    (value.conversationQuotes === undefined ||
      (Array.isArray(value.conversationQuotes) &&
        value.conversationQuotes.length <= 8 &&
        value.conversationQuotes.every(
          (quote) =>
            modelRecord(quote) &&
            only(quote, ["text"]) &&
            typeof quote.text === "string" &&
            !!quote.text.trim() &&
            quote.text.length <= 8000,
        ) &&
        value.conversationQuotes.reduce((total, quote) => total + quote.text.length, 0) <=
          16000)) &&
    (value.contextParts === undefined ||
      (Array.isArray(value.contextParts) &&
        value.contextParts.length <= 32 &&
        value.contextParts.every(contextPart)))
  );
}
const utf8Encoder = new TextEncoder();
const MAX_FIRST_MESSAGE_TEXT_UTF8_BYTES = 65536;

function createFirstMessage(value: unknown, parent: Record<string, unknown>): boolean {
  if (
    !modelRecord(value) ||
    typeof value.text !== "string" ||
    utf8Encoder.encode(value.text).byteLength > MAX_FIRST_MESSAGE_TEXT_UTF8_BYTES ||
    !only(value, [
      "text",
      "conversationQuotes",
      "mcpContent",
      "contextParts",
      "model",
      "parameters",
      "options",
    ]) ||
    !message({
      text: value.text,
      conversationQuotes: value.conversationQuotes,
      mcpContent: value.mcpContent,
      contextParts: value.contextParts,
    })
  )
    return false;
  const hasText = /\S/.test(value.text);
  const hasRichContent =
    (Array.isArray(value.conversationQuotes) && value.conversationQuotes.length > 0) ||
    (Array.isArray(value.mcpContent) && value.mcpContent.length > 0) ||
    (Array.isArray(value.contextParts) && value.contextParts.length > 0);
  if (!hasText && !hasRichContent) return false;
  if (parent.model !== undefined && value.model !== undefined) return false;
  if (parent.parameters !== undefined && value.parameters !== undefined) return false;
  if (parent.options !== undefined && value.options !== undefined) return false;
  if (value.model !== undefined && value.model !== null && !modelRef(value.model)) return false;
  if (value.parameters !== undefined) {
    if (
      !modelRecord(value.parameters) ||
      !only(value.parameters, ["reasoningEffort"]) ||
      typeof value.parameters.reasoningEffort !== "string" ||
      !["default", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(
        value.parameters.reasoningEffort,
      )
    )
      return false;
  }
  if (value.options !== undefined) {
    if (
      !modelRecord(value.options) ||
      !only(value.options, ["permissionPreset"]) ||
      !["ask", "autoReview", "fullAccess"].includes(String(value.options.permissionPreset))
    )
      return false;
  }
  return true;
}
function worktree(value: unknown): value is WorktreeSpec {
  return (
    modelRecord(value) &&
    only(value, [
      "sourceRoot",
      "ref",
      "worktreeRoot",
      "branch",
      "branchPrefix",
      "environmentId",
      "environmentRevision",
      "mode",
    ]) &&
    Object.entries(value).every(([key, item]) =>
      key === "environmentRevision"
        ? count(item)
        : typeof item === "string" &&
          item.length <= 4096 &&
          ![...item].some(
            (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
          ),
    ) &&
    (value.mode === undefined || value.mode === "source" || value.mode === "worktree")
  );
}
function sideSelection(value: unknown): value is SideSelection {
  if (!modelRecord(value)) return false;
  if (value.kind === "itemRange")
    return (
      identifier(value.turnId) &&
      identifier(value.itemId) &&
      count(value.startUtf8) &&
      count(value.endUtf8) &&
      value.endUtf8 >= value.startUtf8 &&
      typeof value.textSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(value.textSha256)
    );
  return (
    value.kind === "userQuote" &&
    typeof value.text === "string" &&
    ["claimedTurnId", "claimedItemId"].every(
      (key) => value[key] == null || typeof value[key] === "string",
    )
  );
}
function sideAnchor(value: unknown): value is SideAnchor {
  return (
    modelRecord(value) &&
    typeof value.kind === "string" &&
    ["turnId", "boundary"].every((key) => value[key] == null || typeof value[key] === "string")
  );
}
function isRequest<N extends Name>(name: N, value: unknown): value is Requests[N] {
  if (!modelRecord(value) || !identifier(value.projectId)) return false;
  if (
    [
      "open",
      "history",
      "prediction",
      "editMessage",
      "continue",
      "stop",
      "respond",
      "configure",
      "queue",
      "queueEdit",
      "steer",
    ].includes(name) &&
    !identifier(value.threadId)
  )
    return false;
  if (name === "send" && !identifier(value.threadId) && !uuid(value.creationCommandId))
    return false;
  if (
    ["create", "configure", "fork", "continue", "send", "queueEdit", "steer"].includes(name) &&
    value.requestId !== undefined &&
    !uuid(value.requestId)
  )
    return false;
  if (["send", "editMessage", "steer", "queueEdit"].includes(name) && !message(value)) return false;
  if (value.command !== undefined && !["send", "editMessage"].includes(name)) return false;
  switch (name) {
    case "connect":
      return (
        (value.resumeScheduling === undefined || typeof value.resumeScheduling === "boolean") &&
        (value.threadId === undefined || identifier(value.threadId)) &&
        only(value, ["projectId", "resumeScheduling", "threadId"])
      );
    case "list":
      return only(value, ["projectId"]);
    case "reconcile":
      return (
        (value.requestId === undefined || identifier(value.requestId)) &&
        (value.executionProjectId === undefined ||
          (identifier(value.requestId) && identifier(value.executionProjectId))) &&
        only(value, ["projectId", "requestId", "executionProjectId"])
      );
    case "open":
      return only(value, ["projectId", "threadId"]);
    case "dismissRecovery":
      return identifier(value.requestId) && only(value, ["projectId", "requestId"]);
    case "prepareCreator":
      return (
        only(value, ["projectId", "profile"]) &&
        (value.profile === undefined ||
          (resourceRef(value.profile) && only(value.profile, ["id", "revision"])))
      );
    case "history":
      return (
        identifier(value.viewId) &&
        ["acquire", "release", "loadItem", "loadOlder", "retain", "ensureAnchor"].some(
          (entry) => value.operation === entry,
        ) &&
        (value.operation !== "loadItem" || identifier(value.itemId)) &&
        (value.pageId === undefined || identifier(value.pageId)) &&
        (value.viewIntentEpoch === undefined || count(value.viewIntentEpoch)) &&
        (value.reason === undefined || value.reason === "user" || value.reason === "disjoint") &&
        (!["retain", "ensureAnchor"].includes(String(value.operation)) ||
          (count(value.revision) &&
            ((value.operation === "retain" && value.anchor === null) ||
              (modelRecord(value.anchor) &&
                identifier(value.anchor.turnId) &&
                identifier(value.anchor.itemId) &&
                only(value.anchor, ["turnId", "itemId"]))))) &&
        only(value, [
          "projectId",
          "threadId",
          "viewId",
          "operation",
          ...(value.operation === "loadItem" ? ["itemId"] : []),
          ...(value.operation === "loadOlder" ? ["pageId", "viewIntentEpoch", "reason"] : []),
          ...(["retain", "ensureAnchor"].includes(String(value.operation))
            ? ["revision", "anchor", "viewIntentEpoch"]
            : []),
        ])
      );
    case "create":
    case "configure":
      return (
        (value.model == null || modelRef(value.model)) &&
        (value.parameters === undefined || parameters(value.parameters)) &&
        (value.options === undefined || clientOptions(value.options)) &&
        (value.profile === undefined || resourceRef(value.profile)) &&
        (name === "create"
          ? (value.browserEnabled === undefined || typeof value.browserEnabled === "boolean") &&
            (value.worktree === undefined || worktree(value.worktree)) &&
            (value.firstMessage === undefined || createFirstMessage(value.firstMessage, value))
          : ["model", "profile", "options", "parameters", "selectedSkills"].some(
              (key) => value[key] !== undefined,
            ) &&
            (value.expectedRevision === undefined || count(value.expectedRevision)) &&
            (value.selectedSkills === undefined ||
              (Array.isArray(value.selectedSkills) && value.selectedSkills.every(resourceRef))))
      );
    case "fork":
      return (
        identifier(value.sourceThreadId) &&
        value.workspaceMode === "sharedCurrent" &&
        modelRecord(value.anchor) &&
        identifier(value.anchor.turnId) &&
        (value.anchor.boundary === "before" || value.anchor.boundary === "after") &&
        (value.target === undefined ||
          (modelRecord(value.target) &&
            (value.target.agentProfile == null || resourceRef(value.target.agentProfile)) &&
            (value.target.model == null || modelRef(value.target.model)) &&
            (value.target.parameters == null || parameters(value.target.parameters))))
      );
    case "side":
      return sideRequest(value);
    case "prediction":
      return (
        identifier(value.sourceTurnId) &&
        ["request", "cancel"].some((entry) => value.operation === entry) &&
        only(value, ["projectId", "threadId", "sourceTurnId", "operation"])
      );
    case "send":
      return (
        (value.creationCommandId === undefined || uuid(value.creationCommandId)) &&
        !(value.threadId !== undefined && value.creationCommandId !== undefined)
      );
    case "editMessage":
      return (
        identifier(value.expectedTurnId) &&
        identifier(value.itemId) &&
        typeof value.text === "string" &&
        (!!value.text.trim() || value.command !== undefined) &&
        count(value.expectedConfigRevision) &&
        uuid(value.requestId) &&
        only(value, [
          "projectId",
          "threadId",
          "expectedTurnId",
          "itemId",
          "expectedConfigRevision",
          "requestId",
          "text",
          "attachments",
          "mcpContent",
          "conversationQuotes",
          "command",
        ])
      );
    case "continue":
      return (
        identifier(value.expectedTurnId) &&
        (value.expectedConfigRevision === undefined || count(value.expectedConfigRevision)) &&
        only(value, [
          "projectId",
          "threadId",
          "expectedTurnId",
          "expectedConfigRevision",
          "requestId",
        ])
      );
    case "stop":
      return (
        identifier(value.turnId) &&
        uuid(value.requestId) &&
        only(value, ["projectId", "threadId", "turnId", "requestId"])
      );
    case "respond":
      return (
        identifier(value.requestId) &&
        (value.answers === undefined
          ? ["deny", "allowOnce", "allowSession", "allowProject"].some(
              (entry) => value.decision === entry,
            )
          : value.decision === undefined &&
            modelRecord(value.answers) &&
            Object.values(value.answers).every((answer) => typeof answer === "string"))
      );
    case "queue":
      return value.requestId === undefined
        ? value.operation === undefined
        : uuid(value.requestId) &&
            ["update", "remove", "reorder", "pause", "resume", "steer"].some(
              (entry) => value.operation === entry,
            );
    case "queueEdit":
      return (
        count(value.expectedRevision) &&
        (["pause", "resume"].some((entry) => value.operation === entry) ||
          (value.operation === "reorder" &&
            strings(value.queueItemIds) &&
            value.queueItemIds.length <= 128 &&
            new Set(value.queueItemIds).size === value.queueItemIds.length) ||
          (["update", "remove", "steer"].some((entry) => value.operation === entry) &&
            identifier(value.queueItemId) &&
            (value.operation !== "steer" || identifier(value.expectedTurnId)) &&
            (value.retainedInput === undefined ||
              (Array.isArray(value.retainedInput) && value.retainedInput.every(modelRecord)))))
      );
    case "steer":
      return identifier(value.expectedTurnId);
  }
  return false;
}
function sideRequest(value: Record<string, unknown>) {
  if (
    (value.requestId !== undefined && !identifier(value.requestId)) ||
    (value.resetModel !== undefined && typeof value.resetModel !== "boolean") ||
    (value.resetModel === true && value.model !== undefined) ||
    (value.model !== undefined && !modelRef(value.model)) ||
    (value.parameters !== undefined && !parameters(value.parameters))
  )
    return false;
  if (
    value.contextParts !== undefined &&
    (!Array.isArray(value.contextParts) ||
      value.contextParts.length > 32 ||
      !value.contextParts.every(contextPart))
  )
    return false;
  switch (value.operation) {
    case "start":
      return (
        identifier(value.sourceThreadId) &&
        typeof value.text === "string" &&
        !!value.text.trim() &&
        (value.workspaceAccess === undefined ||
          value.workspaceAccess === "none" ||
          value.workspaceAccess === "readOnly") &&
        (value.anchor === undefined || sideAnchor(value.anchor)) &&
        (value.selection === undefined || sideSelection(value.selection))
      );
    case "send":
      return identifier(value.threadId) && typeof value.text === "string" && !!value.text.trim();
    case "create":
      return (
        identifier(value.sourceThreadId) &&
        identifier(value.requestId) &&
        (value.firstInput === undefined ||
          (modelRecord(value.firstInput) &&
            typeof value.firstInput.text === "string" &&
            !!value.firstInput.text.trim() &&
            only(value.firstInput, ["text"]))) &&
        only(value, ["projectId", "operation", "sourceThreadId", "requestId", "firstInput"])
      );
    case "close":
      return (
        identifier(value.threadId) &&
        identifier(value.requestId) &&
        only(value, ["projectId", "operation", "threadId", "requestId"])
      );
    case "recover":
      return (
        identifier(value.requestId) &&
        ["sourceThreadId", "threadId"].every(
          (key) => value[key] === undefined || identifier(value[key]),
        ) &&
        (value.method === undefined ||
          ["areal/side/start", "areal/side/create", "areal/side/close"].some(
            (entry) => value.method === entry,
          ))
      );
    case "context":
      return (
        identifier(value.threadId) &&
        ["cursor", "evidenceRef"].every(
          (key) => value[key] === undefined || typeof value[key] === "string",
        ) &&
        (value.maxBytes === undefined ||
          (count(value.maxBytes) && value.maxBytes >= 64 && value.maxBytes <= 16384))
      );
    case "list":
      return (
        identifier(value.sourceThreadId) &&
        (value.includeArchived === undefined || typeof value.includeArchived === "boolean") &&
        (value.cursor === undefined || typeof value.cursor === "string")
      );
  }
  return false;
}
function turnAdmission(value: unknown): value is TurnAdmission {
  return (
    admission(value) &&
    ((isCoreTurn(value.turn) && typeof value.turn.status === "string") ||
      (count(value.queueRevision) &&
        count(value.configRevision) &&
        (value.queueItemId === null || typeof value.queueItemId === "string")))
  );
}
function sideContext(value: unknown): value is SideContext {
  return (
    modelRecord(value) &&
    typeof value.snapshotId === "string" &&
    typeof value.complete === "boolean" &&
    (value.nextCursor === null || typeof value.nextCursor === "string") &&
    Array.isArray(value.evidence) &&
    value.evidence.every(
      (entry) =>
        modelRecord(entry) &&
        ["evidenceRef", "sourceTurnId", "sourceItemId", "sourceTurnStatus", "text"].every(
          (key) => typeof entry[key] === "string",
        ) &&
        modelRecord(entry.range) &&
        count(entry.range.startUtf8) &&
        count(entry.range.endUtf8) &&
        count(entry.range.totalBytes),
    )
  );
}
function submissionRead(value: unknown): value is SubmissionRead {
  return (
    modelRecord(value) &&
    (value.confirmed === false
      ? typeof value.state === "string"
      : value.confirmed === true &&
        value.accepted === true &&
        typeof value.status === "string" &&
        (value.operation === undefined || isOperationRef(value.operation)) &&
        (value.message === undefined || typeof value.message === "string") &&
        (value.error === undefined ||
          (modelRecord(value.error) &&
            typeof value.error.message === "string" &&
            (value.error.code === undefined ||
              typeof value.error.code === "number" ||
              typeof value.error.code === "string"))))
  );
}
function response(name: Name, request: Record<string, unknown>, value: unknown) {
  if (["connect", "list", "open", "configure", "respond", "dismissRecovery"].includes(name))
    return isDesktopSnapshot(value);
  if (name === "steer")
    return (
      isDesktopSnapshot(value) ||
      (modelRecord(value) &&
        typeof value.threadId === "string" &&
        ((value.queued === true &&
          (value.queueItemId === undefined || typeof value.queueItemId === "string")) ||
          (value.queued === undefined && typeof value.turnId === "string")) &&
        (value.operationId === undefined || typeof value.operationId === "string"))
    );
  if (name === "stop")
    return (
      modelRecord(value) &&
      typeof value.stopped === "boolean" &&
      isLifecycleReceipt(value.operation) &&
      value.operation.requestId === request.requestId &&
      value.operation.threadId === request.threadId &&
      value.operation.turnId === request.turnId &&
      (value.kind === undefined || typeof value.kind === "string")
    );
  if (name === "prediction")
    return (
      value === null ||
      (modelRecord(value) &&
        ["pending", "ready", "unavailable"].some((status) => value.status === status) &&
        typeof value.sourceTurnId === "string" &&
        count(value.configurationRevision) &&
        (value.status !== "ready" || typeof value.text === "string"))
    );
  if (name === "continue" || name === "editMessage") return turnAdmission(value);
  if (name === "send") return turnAdmission(value) || managementTasks.isTaskDraftSend(value);
  if (!modelRecord(value)) return false;
  if (name === "create" || name === "fork")
    return (
      typeof value.threadId === "string" &&
      typeof value.requestId === "string" &&
      (request.requestId === undefined || value.requestId === request.requestId) &&
      (name !== "create" ||
        ((value.commandId === undefined || typeof value.commandId === "string") &&
          (value.operationId === undefined || typeof value.operationId === "string") &&
          (value.turnId === undefined || typeof value.turnId === "string") &&
          (value.queueItemId === undefined || typeof value.queueItemId === "string") &&
          (value.configRevision === undefined || count(value.configRevision))))
    );
  if (name === "reconcile") return isSubmissionOutcomes(value.outcomes);
  if (name === "queue")
    return request.requestId === undefined ? isQueue(value) : submissionRead(value);
  if (name === "queueEdit")
    return request.operation === "steer"
      ? count(value.queueRevision) &&
          ["queueItemId", "turnId", "itemId"].every((key) => typeof value[key] === "string")
      : isQueue(value);
  if (name === "history") {
    if (request.operation === "release") return value.released === true;
    if (value.supported === false) return typeof value.message === "string";
    if (request.operation === "acquire")
      return value.supported === true && typeof value.complete === "boolean";
    if (request.operation === "retain" || request.operation === "ensureAnchor") {
      if (
        value.supported !== true ||
        value.revision !== request.revision ||
        !identifier(value.viewGeneration)
      )
        return false;
      if (request.operation === "retain") return typeof value.retained === "boolean";
      return (
        ["ready", "missing", "cancelled"].includes(String(value.kind)) ||
        (value.kind === "limited" &&
          ["scanBudget", "cacheBudget", "deferred", "unavailable"].includes(String(value.reason)))
      );
    }
    if (request.operation === "loadItem")
      return value.loaded === true && value.itemId === request.itemId;
    return (
      historyPage(value) ||
      (Array.isArray(value.data) &&
        value.data.length === 0 &&
        value.complete === true &&
        value.nextCursor === null)
    );
  }
  if (name === "side") {
    if (request.operation === "context") return sideContext(value);
    if (request.operation === "list")
      return (
        Array.isArray(value.data) &&
        value.data.every(historySummary) &&
        (value.nextCursor == null || typeof value.nextCursor === "string")
      );
    if (request.operation === "recover")
      return (
        value.confirmed === false ||
        (value.confirmed === true &&
          (typeof value.threadId === "string" ||
            (value.status === "failed" &&
              typeof value.accepted === "boolean" &&
              typeof value.message === "string")) &&
          typeof value.requestId === "string" &&
          (value.turnId === undefined || typeof value.turnId === "string") &&
          ["accepted", "cleanupConfirmed"].every(
            (key) => value[key] === undefined || typeof value[key] === "boolean",
          ))
      );
    if (request.operation === "send") return turnAdmission(value);
    return (
      typeof value.threadId === "string" &&
      typeof value.requestId === "string" &&
      (value.turnId === undefined || typeof value.turnId === "string") &&
      (request.operation !== "close" ||
        (typeof value.requestId === "string" &&
          typeof value.accepted === "boolean" &&
          typeof value.cleanupConfirmed === "boolean"))
    );
  }
  if (name === "prepareCreator")
    return (
      value.projectId === request.projectId &&
      resourceRef(value.profile) &&
      modelRecord(value.skill) &&
      resourceRef(value.skill) &&
      value.skill.id === "openai-skill-creator" &&
      typeof value.skill.name === "string" &&
      !!value.skill.name.trim() &&
      value.skill.name.length <= 256 &&
      typeof value.skill.description === "string" &&
      value.skill.description.length <= 8192 &&
      modelRecord(value.provenance) &&
      identifier(value.provenance.upstream) &&
      identifier(value.provenance.revision) &&
      typeof value.provenance.contentDigest === "string" &&
      /^[a-f0-9]{64}$/.test(value.provenance.contentDigest) &&
      only(value, ["projectId", "profile", "skill", "provenance"]) &&
      only(value.profile, ["id", "revision"]) &&
      only(value.skill, ["id", "revision", "name", "description"]) &&
      only(value.provenance, ["upstream", "revision", "contentDigest"])
    );
  return false;
}
function validateResponse<N extends Name, P extends Requests[N]>(
  name: N,
  request: P,
  value: unknown,
): asserts value is Response<N, P> {
  if (!response(name, request, value))
    throw Object.assign(new Error("Invalid Desktop conversation response"), {
      code: "DESKTOP_RESPONSE_INVALID",
    });
}
export {
  sideSelection,
  sideAnchor,
  isRequest,
  validateResponse,
  clientOptions,
  message,
  messageContent,
  turnAdmission,
  sideContext,
  submissionRead,
};

function pluginCommand(value: unknown): value is PluginCommandRef {
  return (
    modelRecord(value) &&
    ["pluginId", "componentId", "installedDigest"].every(
      (key) => typeof value[key] === "string" && value[key].length > 0,
    ) &&
    typeof value.arguments === "string" &&
    new TextEncoder().encode(value.arguments).length <= 65536 &&
    only(value, ["pluginId", "componentId", "installedDigest", "arguments"])
  );
}
