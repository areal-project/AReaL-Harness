import { UiMessageError } from "../i18n/uiMessage.js";
import { currentErrorText } from "../errors/currentErrorText.js";
import { createContext } from "react";
import type { PlatformServices, Data } from "../services.js";
export type ScheduleApi = NonNullable<PlatformServices["schedules"]>;
export const ScheduleContext = createContext<ScheduleApi | undefined>(undefined);
export function scheduleRow(row: Data): Data {
  const records: unknown = row.runs;
  if (!Array.isArray(records)) throw new UiMessageError({ id: "errors.scheduleIdentity" });
  const runs = records.map((r: Data) => ({ ...r, id: r.runId }));
  return {
    ...row,
    id: row.taskId,
    projectId: row.projectId ?? "global_internal",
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
