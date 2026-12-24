import { record } from "./bootstrap.js";

import type {
  ShellSubscriptionResult,
  ConversationOpenResult,
  ConversationMediaParams,
  ShellProject,
  ShellView,
  SourceNavigation,
  NavigationMetadata,
  NavigationSummary,
  WorktreeDisplay,
  NavigationPreferences,
  ScopedSettingsCapabilities,
  BrowserProviderEffective,
} from "./protocol.js";
export type {
  ShellProject,
  ShellView,
  SourceNavigation,
  NavigationMetadata,
  NavigationSummary,
  WorktreeDisplay,
  NavigationPreferences,
  ScopedSettingsCapabilities,
  BrowserProviderEffective,
} from "./protocol.js";
export type JsonObject = import("./protocol.js").NativeCoreObject;
export type SubscriptionIdentity = Pick<
  ShellSubscriptionResult,
  "connectionId" | "gatewayGeneration" | "subscriptionId" | "sequence"
>;
export type ShellRead = ShellSubscriptionResult;
export type SessionRead = ConversationOpenResult & {
  /** 仅客户端本地展示缓存使用，标识该投影已剥离队列/审批等实时操作控件，绝不经网络发送。 */
  cachedDisplay?: true;
};
export type ReadFailure = {
  message: string;
  code?: string;
  stage?: string;
  detail?: string;
  diagnosticId?: string;
  retryable?: boolean;
  coreError?: JsonObject;
};
export type Fresh<T> =
  | { state: "loading" | "unavailable"; previous?: T; error?: string; failure?: ReadFailure }
  | { state: "stale"; value: T; error?: string; failure?: ReadFailure }
  | { state: "fresh"; value: T };
export type ReadSnapshot = {
  shell: Fresh<ShellRead>;
  session: Fresh<SessionRead>;
  sessionTarget?: { projectId: string; threadId: string; serviceGeneration?: string };
};
export const SESSION_READ_CACHE_MS = 3 * 60 * 1000;
export const SESSION_DISPLAY_CACHE_MS = 30 * 60 * 1000;
export const SESSION_READ_CACHE_LIMIT = 64;
export function sessionReadKey(
  host: { hostId: string; hostGeneration: string },
  session: Pick<SessionRead, "projectId" | "serviceGeneration" | "threadId"> &
    Partial<Pick<SessionRead, "access">>,
): string {
  return JSON.stringify([
    host.hostId,
    host.hostGeneration,
    session.projectId,
    session.serviceGeneration,
    session.threadId,
    session.access?.kind === "persisted" ? session.access.snapshotId : null,
  ]);
}
/** 跨项目休眠/重启与代际更替保持命中的展示缓存键，按 hostId 与执行项目隔离命名空间。 */
export function sessionDisplayKey(
  hostId: string,
  target: { projectId: string; threadId: string },
): string {
  return JSON.stringify([hostId, target.projectId, target.threadId]);
}
/** 剥离实时队列、审批、交互、收据与预测等运行态控件，确保缓存只承载纯历史展示内容。 */
export function sanitizeSessionDisplay(session: SessionRead): SessionRead {
  const snapshot = record(session.snapshot) ? session.snapshot : undefined;
  const thread = snapshot && record(snapshot.thread) ? snapshot.thread : undefined;
  if (!snapshot || !thread) return { ...session, cachedDisplay: true };
  const desktop = record(thread.desktop) ? thread.desktop : undefined;
  const sanitizedDesktop = desktop
    ? {
        ...desktop,
        queue: undefined,
        interactions: undefined,
        interactionRevision: undefined,
        promptPrediction: undefined,
        receipts: undefined,
      }
    : thread.desktop;
  return {
    ...session,
    cachedDisplay: true,
    snapshot: {
      ...snapshot,
      thread: {
        ...thread,
        ...(sanitizedDesktop !== undefined ? { desktop: sanitizedDesktop } : {}),
      },
    },
  };
}
export function previous<T>(state: Fresh<T>): T | undefined {
  return "value" in state ? state.value : state.previous;
}
export function stale<T>(state: Fresh<T>, error?: string | ReadFailure): Fresh<T> {
  const value = previous(state);
  const failure = typeof error === "string" ? { message: error } : error;
  const text = failure?.message;
  return value
    ? { state: "stale", value, ...(text ? { error: text } : {}), ...(failure ? { failure } : {}) }
    : {
        state: "unavailable",
        ...(text ? { error: text } : {}),
        ...(failure ? { failure } : {}),
      };
}
export function identity(value: unknown): value is SubscriptionIdentity & JsonObject {
  return (
    record(value) &&
    [value.connectionId, value.gatewayGeneration, value.subscriptionId].every(
      (v) => typeof v === "string" && !!v,
    ) &&
    Number.isSafeInteger(value.sequence) &&
    Number(value.sequence) >= 0
  );
}
function keyed<T>(old: T[], upsert: T[], remove: string[], key: (value: T) => string) {
  const changes = new Map(upsert.map((v) => [key(v), v]));
  const removed = new Set(remove);
  const result = old
    .filter((v) => !removed.has(key(v)))
    .map((v) => {
      const replacement = changes.get(key(v));
      changes.delete(key(v));
      return replacement ?? v;
    });
  return [...result, ...changes.values()];
}
export function applyShellDelta(current: ShellView, delta: unknown): ShellView {
  if (
    !record(delta) ||
    !record(delta.projects) ||
    !record(delta.navigation) ||
    !Array.isArray(delta.projects.upsert) ||
    !Array.isArray(delta.projects.remove) ||
    !Array.isArray(delta.navigation.upsert) ||
    !Array.isArray(delta.navigation.remove)
  )
    throw new Error("Invalid shell delta");
  const patch = readShell({ projects: delta.projects.upsert, navigation: delta.navigation.upsert });
  if (
    !delta.projects.remove.every((v) => typeof v === "string") ||
    !delta.navigation.remove.every((v) => typeof v === "string")
  )
    throw new Error("Invalid shell removal");
  return {
    projects: keyed(current.projects, patch.projects, delta.projects.remove, (v) => v.projectId),
    navigation: keyed(
      current.navigation,
      patch.navigation,
      delta.navigation.remove,
      (v) => v.sourceId,
    ),
    ...(current.scopedSettingsCapabilities
      ? { scopedSettingsCapabilities: current.scopedSettingsCapabilities }
      : {}),
    ...(current.browserProviderEffective
      ? { browserProviderEffective: current.browserProviderEffective }
      : {}),
  };
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
function metadata(value: unknown): value is NavigationMetadata {
  return (
    record(value) &&
    ["name", "title", "sectionId", "completionId", "scheduledCompletionId"].every(
      (key) => value[key] === undefined || typeof value[key] === "string",
    ) &&
    ["pinned", "unread", "hidden"].every(
      (key) => value[key] === undefined || typeof value[key] === "boolean",
    ) &&
    (value.threadOrder === undefined || strings(value.threadOrder))
  );
}
function metadataMap(value: unknown): value is Record<string, NavigationMetadata> {
  return record(value) && Object.values(value).every(metadata);
}
function summary(value: unknown): value is NavigationSummary {
  return (
    record(value) &&
    typeof value.id === "string" &&
    !!value.id &&
    ["parentThreadId", "name", "preview"].every(
      (key) => value[key] === undefined || typeof value[key] === "string",
    ) &&
    ["createdAt", "updatedAt"].every(
      (key) =>
        value[key] === undefined || (typeof value[key] === "number" && Number.isFinite(value[key])),
    ) &&
    (value.conversation === undefined ||
      (record(value.conversation) && typeof value.conversation.kind === "string")) &&
    record(value.desktop) &&
    typeof value.desktop.archived === "boolean" &&
    (value.activity === undefined ||
      value.activity === "working" ||
      value.activity === "needsYou" ||
      value.activity === "failed")
  );
}
function worktree(value: unknown): value is WorktreeDisplay {
  return (
    record(value) &&
    ["state", "directory", "checkoutRoot", "branch", "base", "sourceRoot", "requestId"].every(
      (key) => typeof value[key] === "string",
    ) &&
    typeof value.automatic === "boolean"
  );
}
function shellProject(p: unknown): p is ShellProject {
  return (
    record(p) &&
    typeof p.projectId === "string" &&
    !!p.projectId &&
    typeof p.workspace === "string" &&
    (p.workspaceAvailable === undefined || typeof p.workspaceAvailable === "boolean") &&
    (p.executionReady === undefined || typeof p.executionReady === "boolean") &&
    typeof p.state === "string" &&
    typeof p.projectless === "boolean" &&
    (p.serviceGeneration === undefined || typeof p.serviceGeneration === "string") &&
    (p.logicalProjectId === undefined || typeof p.logicalProjectId === "string") &&
    (p.worktree === undefined || worktree(p.worktree)) &&
    (p.alias === undefined ||
      (record(p.alias) &&
        typeof p.alias.sourceId === "string" &&
        typeof p.alias.projectId === "string")) &&
    record(p.summaries) &&
    ["fresh", "cached", "unknown"].includes(String(p.summaries.state)) &&
    Array.isArray(p.summaries.items) &&
    p.summaries.items.every(summary) &&
    (p.taskRevision === undefined || typeof p.taskRevision === "string") &&
    (p.modelCatalogRevision === undefined || typeof p.modelCatalogRevision === "string") &&
    (p.kind === undefined || p.kind === "local" || p.kind === "cloud") &&
    record(p.attention) &&
    (p.attention.state === "unknown" ||
      (p.attention.state === "fresh" &&
        Number.isSafeInteger(p.attention.count) &&
        Number(p.attention.count) >= 0))
  );
}
function preferences(value: unknown): value is NavigationPreferences {
  return (
    record(value) &&
    ["sidebarSort", "sidebarSortChats", "sidebarSortProjects", "sidebarSortPinned"].every(
      (key) =>
        value[key] === undefined ||
        ["manual", "priority", "updated_at"].includes(String(value[key])),
    ) &&
    ["showPinned", "showCompleted"].every(
      (key) => value[key] === undefined || typeof value[key] === "boolean",
    )
  );
}
function navigation(n: unknown): n is SourceNavigation {
  return (
    record(n) &&
    typeof n.sourceId === "string" &&
    !!n.sourceId &&
    (n.providerRevision === undefined || typeof n.providerRevision === "string") &&
    ["available", "unknown"].includes(String(n.state)) &&
    Array.isArray(n.bindings) &&
    n.bindings.every(
      (b) =>
        record(b) &&
        typeof b.projectId === "string" &&
        typeof b.alias === "string" &&
        typeof b.projectless === "boolean" &&
        (b.logicalProjectId === undefined || typeof b.logicalProjectId === "string"),
    ) &&
    preferences(n.preferences) &&
    record(n.settings) &&
    metadataMap(n.projects) &&
    metadataMap(n.threads) &&
    strings(n.projectOrder) &&
    Array.isArray(n.sections) &&
    n.sections.every(
      (section) =>
        record(section) && typeof section.id === "string" && typeof section.title === "string",
    ) &&
    strings(n.sidebarThreadOrder) &&
    Number.isSafeInteger(n.sidebarRevision)
  );
}
export function readScopedSettingsCapabilities(
  value: unknown,
): ScopedSettingsCapabilities | undefined {
  if (
    !record(value) ||
    !Array.isArray(value.pages) ||
    !Array.isArray(value.writableOps) ||
    !value.pages.every((item): item is string => typeof item === "string") ||
    !value.writableOps.every((item): item is string => typeof item === "string")
  )
    return undefined;
  return { pages: [...value.pages], writableOps: [...value.writableOps] };
}
function readBrowserProviderEffective(value: unknown): BrowserProviderEffective | undefined {
  if (
    !record(value) ||
    (value.configuredMode !== null &&
      value.configuredMode !== "auto" &&
      value.configuredMode !== "hostChromium" &&
      value.configuredMode !== "disabledForExternalMcp") ||
    (value.effectiveMode !== "hostChromium" && value.effectiveMode !== "disabled") ||
    (value.reason !== "autoResolved" &&
      value.reason !== "pinnedHostChromium" &&
      value.reason !== "disabledByConfig" &&
      value.reason !== "invalidConfig") ||
    typeof value.restartRequiredToApply !== "boolean"
  )
    return undefined;
  return {
    configuredMode: value.configuredMode,
    effectiveMode: value.effectiveMode,
    reason: value.reason,
    restartRequiredToApply: value.restartRequiredToApply,
  };
}
export function readShell(value: unknown): ShellView {
  if (
    !record(value) ||
    !Array.isArray(value.projects) ||
    !Array.isArray(value.navigation) ||
    !value.projects.every(shellProject) ||
    !value.navigation.every(navigation)
  )
    throw new Error("Invalid shell snapshot");
  if (
    new Set(value.projects.map((p) => p.projectId)).size !== value.projects.length ||
    new Set(value.navigation.map((n) => n.sourceId)).size !== value.navigation.length
  )
    throw new Error("Duplicate shell identity");
  const scopedSettingsCapabilities = readScopedSettingsCapabilities(
    value.scopedSettingsCapabilities,
  );
  const browserProviderEffective = readBrowserProviderEffective(value.browserProviderEffective);
  return {
    projects: value.projects,
    navigation: value.navigation,
    ...(scopedSettingsCapabilities ? { scopedSettingsCapabilities } : {}),
    ...(browserProviderEffective ? { browserProviderEffective } : {}),
  };
}
function ordered(values: JsonObject[], order: unknown): JsonObject[] {
  if (order === undefined) return values;
  if (
    !Array.isArray(order) ||
    !order.every((v) => typeof v === "string") ||
    new Set(order).size !== order.length
  )
    throw new Error("Invalid conversation order");
  const byId = new Map(values.map((v) => [v.id, v]));
  return order.map((id) => {
    const value = byId.get(id);
    if (!value) throw new Error("Missing conversation entry");
    return value;
  });
}
// 记录已通过唯一性与结构校验的节点数组，供单条目流式增量热路径跳过全表重建。
const validatedNodeArrays = new WeakSet<readonly JsonObject[]>();
// 记录由 textAppend 生成的新条目与其直接前驱条目，使流式续传判断为 O(1) 而非 O(N) startsWith。
const textAppendPredecessors = new WeakMap<object, object>();
// 客户端侧结构版本号（零线协议改动）：用于驱动侧栏阶段投影缓存，仅在结构变化时递增。
const threadStructuralRevisions = new WeakMap<JsonObject, number>();
let nextStructuralRevision = 1;
const TEXT_ONLY_ITEM_KEYS = new Set(["text", "summary", "content"]);

/**
 * 返回线程的客户端结构版本号；首次观测/水合时分配新版本号，纯文本或思考增量更新沿用旧版本号。
 */
export function threadStructuralRevision(thread: JsonObject | undefined): number {
  if (!thread || typeof thread !== "object" || Array.isArray(thread)) return 0;
  const existing = threadStructuralRevisions.get(thread);
  if (existing !== undefined) return existing;
  const assigned = nextStructuralRevision++;
  threadStructuralRevisions.set(thread, assigned);
  return assigned;
}

function isProvenTextOnlyItemUpdate(
  previous: JsonObject | undefined,
  next: JsonObject,
  isTextAppend: boolean,
): boolean {
  if (!previous) return false;
  if (previous.type !== "agentMessage" && previous.type !== "reasoning") return false;
  if (next.type !== previous.type || next.id !== previous.id || next.status !== previous.status) {
    return false;
  }
  if (isTextAppend) return true;
  for (const key of Object.keys(previous)) {
    if (TEXT_ONLY_ITEM_KEYS.has(key)) continue;
    if (!Object.hasOwn(next, key) || !Object.is(previous[key], next[key])) return false;
  }
  for (const key of Object.keys(next)) {
    if (TEXT_ONLY_ITEM_KEYS.has(key)) continue;
    if (!Object.hasOwn(previous, key)) return false;
  }
  return true;
}

export function isTextAppendContinuation(previous: unknown, next: unknown): boolean {
  if (!previous || !next || typeof previous !== "object" || typeof next !== "object") return false;
  let cursor: object | undefined = next;
  // 防御性步数上限，覆盖单帧内多条合批或连续增量回溯。
  for (let steps = 0; steps < 64 && cursor; steps += 1) {
    const parent = textAppendPredecessors.get(cursor);
    if (parent === previous) return true;
    cursor = parent;
  }
  return false;
}

function nodes(value: unknown): JsonObject[] {
  if (!Array.isArray(value)) throw new Error("Invalid conversation entries");
  if (validatedNodeArrays.has(value)) return value as JsonObject[];
  if (!value.every((v) => record(v) && typeof v.id === "string"))
    throw new Error("Invalid conversation entries");
  if (new Set(value.map((node) => node.id)).size !== value.length)
    throw new Error("Duplicate conversation identity");
  validatedNodeArrays.add(value);
  return value;
}

function findNodeIndex(list: readonly JsonObject[], id: string): number {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].id === id) return i;
  }
  return -1;
}

export function applyConversationPatch(snapshot: JsonObject, patch: unknown): JsonObject {
  if (!record(snapshot.thread) || !record(patch) || !Array.isArray(patch.turns))
    throw new Error("Invalid conversation patch");
  const prevStructuralRevision = threadStructuralRevision(snapshot.thread);
  const oldTurns = nodes(snapshot.thread.turns);
  // 流式高频热路径：单轮单条目就地增量更新，不重建全轮次/全条目 Map 与 Set。
  if (patch.head === undefined && patch.order === undefined && patch.turns.length === 1) {
    const turnPatch = patch.turns[0];
    if (
      record(turnPatch) &&
      typeof turnPatch.id === "string" &&
      turnPatch.head === undefined &&
      turnPatch.order === undefined &&
      Array.isArray(turnPatch.items) &&
      turnPatch.items.length === 1
    ) {
      const turnIndex = findNodeIndex(oldTurns, turnPatch.id);
      if (turnIndex >= 0) {
        const oldTurn = oldTurns[turnIndex];
        const oldItems = nodes(oldTurn.items ?? []);
        const itemPatch = turnPatch.items[0];
        if (!record(itemPatch) || typeof itemPatch.id !== "string")
          throw new Error("Invalid item patch");
        const hasValue = itemPatch.value !== undefined;
        const hasTextAppend = itemPatch.textAppend !== undefined;
        if (hasValue === hasTextAppend) throw new Error("Invalid item patch");
        const itemIndex = findNodeIndex(oldItems, itemPatch.id);
        if (itemIndex >= 0) {
          const previous = oldItems[itemIndex];
          let nextItem: JsonObject;
          if (hasValue) {
            if (!record(itemPatch.value) || itemPatch.value.id !== itemPatch.id)
              throw new Error("Invalid item patch");
            nextItem = itemPatch.value;
          } else {
            if (typeof itemPatch.textAppend !== "string") throw new Error("Invalid item patch");
            if (typeof previous.text !== "string")
              throw new Error("Missing item for textAppend patch");
            nextItem = { ...previous, text: `${previous.text}${itemPatch.textAppend}` };
            if (itemPatch.textAppend.length > 0) textAppendPredecessors.set(nextItem, previous);
          }
          const textOnly = isProvenTextOnlyItemUpdate(previous, nextItem, hasTextAppend);
          const nextItems = oldItems.slice();
          nextItems[itemIndex] = nextItem;
          validatedNodeArrays.add(nextItems);
          const nextTurns = oldTurns.slice();
          nextTurns[turnIndex] = { ...oldTurn, id: turnPatch.id, items: nextItems };
          validatedNodeArrays.add(nextTurns);
          const nextThread: JsonObject = { ...snapshot.thread, turns: nextTurns };
          threadStructuralRevisions.set(
            nextThread,
            textOnly ? prevStructuralRevision : nextStructuralRevision++,
          );
          return { ...snapshot, thread: nextThread };
        }
      }
    }
  }
  let structuralChanged = patch.head !== undefined || patch.order !== undefined;
  const turns = new Map(oldTurns.map((v) => [v.id, v]));
  for (const turn of patch.turns) {
    if (!record(turn) || typeof turn.id !== "string" || !Array.isArray(turn.items))
      throw new Error("Invalid turn patch");
    if (turn.head !== undefined && (!record(turn.head) || turn.head.id !== turn.id))
      throw new Error("Invalid turn head");
    const old = turns.get(turn.id);
    if (!old && (!record(turn.head) || !Array.isArray(turn.order)))
      throw new Error("Incomplete new turn");
    if (!old || turn.head !== undefined || turn.order !== undefined) structuralChanged = true;
    const items = new Map(nodes(old?.items ?? []).map((v) => [v.id, v]));
    for (const item of turn.items) {
      if (!record(item) || typeof item.id !== "string") throw new Error("Invalid item patch");
      const hasValue = item.value !== undefined;
      const hasTextAppend = item.textAppend !== undefined;
      if (hasValue === hasTextAppend) throw new Error("Invalid item patch");
      const previous = items.get(item.id);
      if (hasValue) {
        if (!record(item.value) || item.value.id !== item.id) throw new Error("Invalid item patch");
        if (!isProvenTextOnlyItemUpdate(previous, item.value, false)) structuralChanged = true;
        items.set(item.id, item.value);
      } else {
        if (typeof item.textAppend !== "string") throw new Error("Invalid item patch");
        if (!previous || typeof previous.text !== "string")
          throw new Error("Missing item for textAppend patch");
        const nextItem = { ...previous, text: `${previous.text}${item.textAppend}` };
        if (itemPatchTextChanged(item.textAppend)) textAppendPredecessors.set(nextItem, previous);
        if (!isProvenTextOnlyItemUpdate(previous, nextItem, true)) structuralChanged = true;
        items.set(item.id, nextItem);
      }
    }
    const nextItems = ordered([...items.values()], turn.order);
    validatedNodeArrays.add(nextItems);
    const next = {
      ...(record(turn.head) ? turn.head : old),
      id: turn.id,
      items: nextItems,
    };
    turns.set(turn.id, next);
  }
  if (
    patch.head !== undefined &&
    (!record(patch.head) ||
      !record(patch.head.thread) ||
      patch.head.thread.id !== snapshot.thread.id)
  )
    throw new Error("Invalid conversation head");
  const head = record(patch.head) ? patch.head : snapshot;
  const threadHead = record(head.thread) ? head.thread : snapshot.thread;
  const nextTurns = ordered([...turns.values()], patch.order);
  validatedNodeArrays.add(nextTurns);
  const nextThread: JsonObject = { ...threadHead, turns: nextTurns };
  threadStructuralRevisions.set(
    nextThread,
    structuralChanged ? nextStructuralRevision++ : prevStructuralRevision,
  );
  return { ...head, thread: nextThread };
}

function itemPatchTextChanged(textAppend: string): boolean {
  return textAppend.length > 0;
}

export type MediaSource = Pick<
  ConversationMediaParams,
  "sourceThreadId" | "turnId" | "itemId" | "uri"
>;
export type MediaBytes = { mime: string; bytes: Uint8Array };
