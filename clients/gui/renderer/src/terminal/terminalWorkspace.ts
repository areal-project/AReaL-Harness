import { useSyncExternalStore } from "react";
import { currentErrorText, currentTranslate } from "../errors/currentErrorText.js";
import { isProjectHibernated, projectUserState } from "../state/userStates.js";
import type { Action, Data } from "../services.js";
import { createTerminalServices, terminalAttemptKey } from "./coreTerminalService.js";
import { createTerminalLifecycle } from "./lifecycle.js";
import { sidePaneTerminalSessionRegistry } from "./sidePaneTerminalSessionRegistry.js";

type Workspace = { ids: string[]; active: string; closing: string[] };
const workspaces = new Map<string, Workspace>();
const listeners = new Set<() => void>();
const services = new Map<string, ReturnType<typeof createTerminalServices>>();
const failures = new Map<string, { message: string; unknown: boolean }>();
const generationKey = (owner: string) => `areal-gui:terminal-generation:${owner}`;
export const terminalLifecycle = createTerminalLifecycle({
  load(owner) {
    const value = Number(localStorage.getItem(generationKey(owner)));
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  },
  save(owner, generation) {
    localStorage.setItem(generationKey(owner), String(generation));
  },
  remove(owner) {
    localStorage.removeItem(generationKey(owner));
  },
});
export const terminalOwner = (projectId: string, threadId: string) => `${projectId}:${threadId}`;
export const isTerminalTab = (id: string) => id.startsWith("terminal:");
const snapshot = (owner: string): Workspace => {
  if (!workspaces.has(owner)) {
    let ids: string[] = [],
      active = "";
    try {
      const saved = JSON.parse(localStorage.getItem(`areal-gui:terminals:${owner}`) ?? "null");
      if (Array.isArray(saved?.ids))
        ids = [
          ...new Set<string>(
            saved.ids.filter(
              (id: unknown) => typeof id === "string" && /^terminal:[0-9a-f-]{36}$/.test(id),
            ),
          ),
        ];
      active = ids.includes(saved?.active) ? saved.active : (ids.at(-1) ?? "");
    } catch {
      /* No execution can be inferred from invalid UI metadata. */
    }
    workspaces.set(owner, { ids, active, closing: [] });
  }
  return workspaces.get(owner)!;
};
const publish = (owner: string, state: Workspace) => {
  localStorage.setItem(
    `areal-gui:terminals:${owner}`,
    JSON.stringify({ ids: state.ids, active: state.active }),
  );
  workspaces.set(owner, state);
  listeners.forEach((fn) => fn());
};
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
export const useTerminalWorkspace = (owner: string) =>
  useSyncExternalStore(subscribe, () => snapshot(owner));
export const terminalFailure = (owner: string, id: string) => failures.get(`${owner}:${id}`);
export function recordTerminalFailure(owner: string, id: string, error?: unknown) {
  if (!snapshot(owner).ids.includes(id)) return;
  if (error)
    failures.set(`${owner}:${id}`, {
      message: currentErrorText(error),
      unknown: !!(error as { submissionUnknown?: boolean }).submissionUnknown,
    });
  else failures.delete(`${owner}:${id}`);
  publish(owner, { ...snapshot(owner) });
}
export type TerminalLifetime = "turn" | "thread";
const lifetimeKey = (owner: string, id: string) => `areal-gui:terminal-lifetime:${owner}:${id}`;
export const terminalLifetime = (owner: string, id: string): TerminalLifetime =>
  localStorage.getItem(lifetimeKey(owner, id)) === "turn" ? "turn" : "thread";
// 仅显式新建的标签可以唤醒休眠项目。恢复已有标签不重放唤醒意图。
type Wake = "requested" | "connecting" | "failed" | { generation: string };
const wakes = new Map<string, Wake>();
export function terminalWait(project: Data, id: string, submitting: boolean) {
  if (submitting) return "terminal.waitSubmission";
  if (project.scheduling?.suppressed) return "terminal.projectStopped";
  const wake = wakes.get(id);
  const state = projectUserState(project);
  if (
    wake === "failed" ||
    project.error ||
    project.state?.error ||
    state.kind === "unavailable" ||
    state.kind === "needsUpgrade"
  )
    return "terminal.projectUnavailable";
  if (wake === "connecting") return "terminal.connecting";
  if (state.canAct) {
    if (typeof wake === "object" && wake.generation !== project.core?.serviceGeneration)
      return "terminal.projectUnavailable";
    return undefined;
  }
  if (isProjectHibernated(project)) {
    if (wake !== "requested") return "terminal.projectStopped";
    return project.state.hostState === "stopped" ? "terminal.waking" : "terminal.connecting";
  }
  return "terminal.connecting";
}

export async function wakeTerminal(
  action: Action,
  projectId: string,
  threadId: string,
  id: string,
) {
  const owner = terminalOwner(projectId, threadId);
  if (!snapshot(owner).ids.includes(id) || wakes.get(id) !== "requested") return;
  wakes.set(id, "connecting");
  let generation: unknown;
  try {
    // connect 已校验原连接和激活代际，不传 resumeScheduling，尊重用户手动停止。
    const result = await action("connect", { projectId, threadId });
    const project = result.projects.find((item) => item.id === projectId);
    const thread = project?.state?.threads[threadId];
    generation = thread?.executionCore?.serviceGeneration ?? project?.core?.serviceGeneration;
  } catch {
    // 唤醒失败只影响本标签，不因重渲染重复发起。
  }
  if (!snapshot(owner).ids.includes(id) || wakes.get(id) !== "connecting") return;
  wakes.set(id, typeof generation === "string" && generation ? { generation } : "failed");
  publish(owner, { ...snapshot(owner) });
}

export function addTerminal(owner: string, lifetime: TerminalLifetime = "thread") {
  const id = `terminal:${crypto.randomUUID()}`,
    state = snapshot(owner);
  localStorage.setItem(lifetimeKey(owner, id), lifetime);
  wakes.set(id, "requested");
  publish(owner, { ...state, ids: [...state.ids, id], active: id });
  return id;
}
export const ensureTerminal = (owner: string) => snapshot(owner).active || addTerminal(owner);
// React 提交与首次挂载效果之间，标签可能已被关闭或重开。
export function terminalCanAttach(owner: string, key: string) {
  const state = snapshot(owner);
  return state.ids.some((id) => {
    const tab = `${owner}:${id}`;
    return (
      !state.closing.includes(id) && key === `${tab}:${terminalLifecycle.snapshot(tab).generation}`
    );
  });
}
export function selectTerminal(owner: string, id: string) {
  const state = snapshot(owner);
  if (state.ids.includes(id) && state.active !== id) publish(owner, { ...state, active: id });
}
export function terminalTitle(owner: string, id: string, root: string) {
  const state = snapshot(owner),
    name = root.split(/[\\/]/).filter(Boolean).at(-1) || currentTranslate("terminal.title");
  return state.ids.length > 1 ? `${name} ${state.ids.indexOf(id) + 1}` : name;
}
export function terminalServices(
  action: Action,
  projectId: string,
  threadId: string,
  onError: (s: string) => void,
) {
  const owner = terminalOwner(projectId, threadId);
  if (!services.has(owner))
    services.set(owner, createTerminalServices(action, projectId, threadId, onError, localStorage));
  return services.get(owner)!;
}
export async function closeTerminal(owner: string, id: string) {
  const state = snapshot(owner);
  if (!state.ids.includes(id)) return;
  if (state.closing.includes(id)) throw new Error(currentTranslate("terminal.closing"));
  const lifecycle = terminalLifecycle.snapshot(`${owner}:${id}`);
  if (lifecycle.restarting) throw new Error(currentTranslate("terminal.restarting"));
  const key = `${owner}:${id}:${lifecycle.generation}`;
  const entry = sidePaneTerminalSessionRegistry.get(key);
  const service = services.get(owner)?.terminalService;
  const failure = terminalFailure(owner, id) ?? service?.creationFailure(key);
  if (failure?.unknown) throw new Error(currentTranslate("terminal.closeUnknown"));
  if (entry?.creating) throw new Error(currentTranslate("terminal.creating"));
  // 重载后标签可能尚未挂载，持久化的创建请求仍须先恢复。
  if (
    !entry &&
    !failure &&
    (service?.hasAttempt(key) ?? localStorage.getItem(terminalAttemptKey(owner, key)) !== null)
  )
    throw new Error(currentTranslate("terminal.closeUnknown"));
  wakes.delete(id);
  publish(owner, { ...state, closing: [...state.closing, id] });
  try {
    // Keep identity and its tab until the existing process owner confirms cleanup.
    if (entry?.terminalId)
      await services.get(owner)!.terminalService.dispose({ id: entry.terminalId });
    if (entry) sidePaneTerminalSessionRegistry.release(entry.key);
    failures.delete(`${owner}:${id}`);
    const current = snapshot(owner),
      ids = current.ids.filter((value) => value !== id);
    publish(owner, {
      ids,
      active: current.active === id ? (ids.at(-1) ?? "") : current.active,
      closing: current.closing.filter((value) => value !== id),
    });
    service?.forget(key);
    terminalLifecycle.forget(`${owner}:${id}`);
    localStorage.removeItem(lifetimeKey(owner, id));
  } catch (error) {
    const current = snapshot(owner);
    publish(owner, { ...current, closing: current.closing.filter((value) => value !== id) });
    throw error;
  }
}
