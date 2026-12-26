import { Notifications, type NotificationPermission, type ShowNotificationOptions } from "nsh";

export type NotificationTarget = {
  projectId: string;
  threadId: string;
  turnId?: string;
  event: string;
};

export type NotificationDispatchResult =
  | { sent: true; id: string }
  | { sent: false; reason: "deduplicated" | "permission_denied" | "unavailable" | "stale" };

export type NotificationsApi = {
  permission(): Promise<NotificationPermission>;
  show(options: ShowNotificationOptions): Promise<boolean>;
  close?(id: string): Promise<void>;
};

const DEFAULT_NOTIFICATIONS_API: NotificationsApi = {
  permission: () => Notifications.permission(),
  show: (options) => Notifications.show(options),
  close: (id) => Notifications.close(id),
};

export function notificationThreadKey(projectId: string, threadId: string): string {
  return JSON.stringify([projectId, threadId]);
}

export function notificationTargetKey(target: NotificationTarget): string {
  return JSON.stringify([target.projectId, target.threadId, target.turnId ?? "", target.event]);
}

export function notificationId(target: NotificationTarget): string {
  const parts = [target.projectId, target.threadId, target.turnId ?? "thread", target.event].map(
    (part) => encodeURIComponent(part),
  );
  return `areal:${parts.join(":")}`;
}

type TrackedEntry = {
  readonly token: number;
  readonly threadKey: string;
  /** 每次派发独立原生通知 ID（baseId#token），防止迟到旧 show() 误关闭后继同名通知。 */
  readonly nativeId: string;
  status: "pending" | "delivered";
};

/**
 * 系统通知分发器：
 * - 每次派发创建唯一单调对象占位与独立原生通知 ID，在 `await` 之前同步登记，杜绝并发重复 `show`；
 * - 所有异步恢复仅核验表内当前条目是否仍是本次占位对象，迟到关闭仅针对本次 `nativeId`；
 * - 支持按有效线程集合回收已移除线程记录，保持追踪表有界；
 * - 权限被拒、平台不可用或无签名 bundle 时静默降级，不弹报错噪声。
 */
export class NotificationDispatcher {
  private readonly api: NotificationsApi;
  private readonly entries = new Map<string, TrackedEntry>();
  private nextToken = 0;

  constructor(api: NotificationsApi = DEFAULT_NOTIFICATIONS_API) {
    this.api = api;
  }

  /** 当前已追踪的通知目标数量（用于测试与边界检查）。 */
  trackedCount(): number {
    return this.entries.size;
  }

  private isCurrent(key: string, reservation: TrackedEntry): boolean {
    return this.entries.get(key) === reservation;
  }

  async dispatch(
    target: NotificationTarget,
    content: { title: string; body?: string; silent?: boolean },
  ): Promise<NotificationDispatchResult> {
    const key = notificationTargetKey(target);
    if (this.entries.has(key)) {
      return { sent: false, reason: "deduplicated" };
    }
    const threadKey = notificationThreadKey(target.projectId, target.threadId);
    const token = ++this.nextToken;
    const nativeId = `${notificationId(target)}#${token}`;
    const reservation: TrackedEntry = {
      token,
      threadKey,
      nativeId,
      status: "pending",
    };
    // 同步占位，阻止并发派发在 permission()/show() 返回前重复发送。
    this.entries.set(key, reservation);

    let permission: NotificationPermission;
    try {
      permission = await this.api.permission();
    } catch {
      if (this.isCurrent(key, reservation)) this.entries.delete(key);
      return { sent: false, reason: "unavailable" };
    }
    if (!this.isCurrent(key, reservation)) {
      return { sent: false, reason: "stale" };
    }
    if (permission === "denied") {
      this.entries.delete(key);
      return { sent: false, reason: "permission_denied" };
    }
    if (permission !== "granted") {
      this.entries.delete(key);
      return { sent: false, reason: "unavailable" };
    }

    try {
      const shown = await this.api.show({
        id: nativeId,
        title: content.title,
        body: content.body,
        silent: content.silent ?? false,
      });
      if (!this.isCurrent(key, reservation)) {
        // 派发在途期间线程已读、被回收或已被新占位取代，仅关闭本次迟到的 nativeId，绝不误关新通知。
        if (shown) {
          try {
            await this.api.close?.(reservation.nativeId);
          } catch {
            // 静默忽略关闭失败。
          }
        }
        return { sent: false, reason: "stale" };
      }
      if (!shown) {
        this.entries.delete(key);
        return { sent: false, reason: "permission_denied" };
      }
      reservation.status = "delivered";
      return { sent: true, id: nativeId };
    } catch {
      if (this.isCurrent(key, reservation)) this.entries.delete(key);
      return { sent: false, reason: "unavailable" };
    }
  }

  /** 用户回到该会话后清理已读与在途占位，允许后续新事件再次提醒。 */
  async clearThread(projectId: string, threadId: string): Promise<void> {
    const threadKey = notificationThreadKey(projectId, threadId);
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.threadKey !== threadKey) continue;
      this.entries.delete(key);
      try {
        await this.api.close?.(entry.nativeId);
      } catch {
        // 清理失败静默忽略。
      }
    }
  }

  /** 按当前壳层仍存在的会话集合回收已移除线程的记录，保持追踪表有界且不破坏在途失效判定。 */
  pruneThreads(validThreadKeys: ReadonlySet<string>): void {
    for (const [key, entry] of [...this.entries.entries()]) {
      if (!validThreadKeys.has(entry.threadKey)) {
        this.entries.delete(key);
      }
    }
  }
}
