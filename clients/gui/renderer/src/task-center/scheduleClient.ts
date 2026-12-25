import { UiMessageError } from "../i18n/uiMessage.js";
import { currentErrorText } from "../errors/currentErrorText.js";
import { createContext } from "react";
import type { PlatformServices, Data } from "../services.js";
export type ScheduleApi = NonNullable<PlatformServices["schedules"]>;
export const ScheduleContext = createContext<ScheduleApi | undefined>(undefined);
import { scheduleProject } from "./scheduleProject.js";
export { scheduleProjectId, scheduleTarget, scheduleProject } from "./scheduleProject.js";
export const scheduleTitle = (title: string | undefined, objective: string) =>
  title?.trim() || objective.trim().split("\n")[0].slice(0, 80);
export function scheduleRow(row: Data, projects: Data[] = []): Data {
  const records: unknown = row.runs;
  if (!Array.isArray(records)) throw new UiMessageError({ id: "errors.scheduleIdentity" });
  const runs = records.map((r: Data) => ({ ...r, id: r.runId }));
  return {
    ...row,
    id: row.taskId,
    projectId: scheduleProject(projects, row.projectId)?.id ?? row.projectId ?? "global_internal",
    title: scheduleTitle(row.title, row.objective ?? ""),
    mode: "scheduled",
    scheduleV2: row.schedule,
    schedule: undefined,
    latestRun: runs[0],
    runs: runs.reverse(),
  };
}
export async function scheduleMutation(api: ScheduleApi, method: string, params: Data) {
  try {
    return await api.call(method, params);
  } catch (cause) {
    // 响应丢失时只查原回执，绝不重提。
    try {
      return await api.call("receipt", { method, requestId: params.requestId });
    } catch (failure) {
      throw new AggregateError([cause, failure], currentErrorText(cause));
    }
  }
}

// 右栏和虚拟化消息卡共享一个失效流，避免每张卡片占一个 Host 订阅。
type ScheduleListener = (error?: unknown) => void;
type Feed = { ready: boolean; listeners: Set<ScheduleListener>; close: () => void };
const feeds = new WeakMap<ScheduleApi, Feed>();
export function watchSchedules(api: ScheduleApi, listener: ScheduleListener) {
  let feed = feeds.get(api);
  if (!feed) {
    const listeners = new Set<ScheduleListener>();
    let id: string | undefined;
    let live = true;
    const changed = (error?: unknown) => {
      for (const next of listeners) next(error);
    };
    const off = api.listen((event) => {
      if (id === event.subscriptionId) changed();
    });
    const unsubscribe = () =>
      void api
        .call("unsubscribe", { subscriptionId: id })
        .catch((e) => console.warn("Schedule unsubscribe failed", e));
    feed = {
      ready: false,
      listeners,
      close: () => {
        live = false;
        off();
        if (id) unsubscribe();
      },
    };
    const active = feed;
    feeds.set(api, active);
    void api
      .call("subscribe", {})
      .then((snapshot) => {
        id = snapshot.subscriptionId;
        if (!live) unsubscribe();
        else {
          active.ready = true;
          changed();
        }
      })
      .catch((error) => {
        if (live) {
          feeds.delete(api);
          changed(error);
        }
      });
  }
  feed.listeners.add(listener);
  if (feed.ready) listener();
  return () => {
    feed.listeners.delete(listener);
    if (!feed.listeners.size) {
      feed.close();
      if (feeds.get(api) === feed) feeds.delete(api);
    }
  };
}
