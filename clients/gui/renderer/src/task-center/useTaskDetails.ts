import { UiMessageError } from "../i18n/uiMessage.js";
import { currentErrorText } from "../errors/currentErrorText.js";
import type { Data } from "../services.js";
import { useState, useEffect, useCallback } from "react";
// 订阅仅作失效通知，按连接代次和请求顺序提交最新的完整快照。
export function useHostSchedules(
  api: import("../services.js").PlatformServices["schedules"],
  connected: boolean,
  taskId: string,
) {
  const [rows, setRows] = useState<Data[]>([]);
  const [detail, setDetail] = useState<Data>();
  const [recovery, setRecovery] = useState<{ backupPath: string; recoveredAt: number }>();
  const [warnings, setWarnings] = useState<Data[]>([]);
  const [failure, setFailure] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [refreshId, setRefreshId] = useState(0);
  const refresh = useCallback(async () => setRefreshId((n) => n + 1), []);
  useEffect(() => {
    if (!api || !connected) return;
    let live = true;
    let subscription: Data | undefined;
    let revision = 0;
    let early = false;
    const fail = (e: unknown) => {
      if (live) setFailure(currentErrorText(e));
    };
    const update = async (snapshot?: Data) => {
      const read = ++revision;
      const list = snapshot ?? (await api.call("list", {}));
      if (!live || read !== revision) return;
      const tasks: unknown = list.tasks;
      if (!Array.isArray(tasks) || !Array.isArray(list.warnings))
        throw new UiMessageError({ id: "errors.scheduleIdentity" });
      setRows(tasks);
      setWarnings(list.warnings);
      const notice = list.schedulesRecovery;
      setRecovery(
        typeof notice?.backupPath === "string" && typeof notice.recoveredAt === "number"
          ? { backupPath: notice.backupPath, recoveredAt: notice.recoveredAt }
          : undefined,
      );
      setLoaded(true);
      setFailure("");
      if (taskId && tasks.some((task: Data) => task.taskId === taskId)) {
        const value = await api.call("read", { taskId });
        if (live && read === revision) setDetail(value.task);
      } else setDetail(undefined);
    };
    const close = (id: string) =>
      void api
        .call("unsubscribe", { subscriptionId: id })
        .catch((e) => console.warn("Schedule unsubscribe failed", e));
    const off = api.listen((event) => {
      if (!subscription) {
        early = true;
        return;
      }
      if (event.subscriptionId !== subscription.subscriptionId) return;
      if (
        event.viewEpoch !== subscription.viewEpoch ||
        event.prevStreamSeq !== subscription.streamSeq ||
        event.streamSeq !== subscription.streamSeq + 1
      ) {
        void refresh();
        return;
      }
      subscription.streamSeq = event.streamSeq;
      void update().catch(fail);
    });
    void api
      .call("subscribe", {})
      .then(async (value) => {
        if (!live) {
          close(value.subscriptionId);
          return;
        }
        subscription = value;
        await update(early ? undefined : value);
      })
      .catch(fail);
    return () => {
      live = false;
      off();
      if (subscription) close(subscription.subscriptionId);
    };
  }, [api, taskId, connected, refresh, refreshId]);
  return {
    rows,
    detail: detail?.taskId === taskId ? detail : undefined,
    warnings,
    recovery,
    failure,
    loaded,
    refresh,
  };
}
