import { Notifications, type NotificationPermission, type ShowNotificationOptions } from "nsh";
import { statusText, tr } from "../shared/i18n";
import type { HostNotice } from "../transports/nativeDesktop";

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

export type NotificationSettingsSnapshot = {
  taskNotifications?: boolean;
  turnNotifications?: "always" | "unfocused" | "never";
  permissionNotifications?: boolean;
  questionNotifications?: boolean;
  notificationSound?: string;
};

export type HostNoticeContext = {
  focused: boolean;
  activeTarget: { projectId: string; threadId: string } | null;
  settings: NotificationSettingsSnapshot;
};

function hostNoticeKindLabel(kind: string | undefined): string {
  switch (kind) {
    case "completion":
      return tr("Reply completed");
    case "approval":
      return tr("Approval required");
    case "question":
      return tr("Answer needed");
    case "recovery":
      return "AReaL Harness";
    default:
      return "";
  }
}

/** 将结构化 host.notice 格式化为带上下文的本地化文案，绝不在活跃对话上裸露无上下文标题。 */
export function formatHostNotice(notice: HostNotice): string {
  const title = notice.title?.trim() ? statusText(notice.title.trim()) : hostNoticeKindLabel(notice.kind);
  const body = notice.body?.trim() ? statusText(notice.body.trim()) : "";
  if (title && body && title !== body) return `${title} · ${body}`;
  return body || title;
}

/**
 * 对齐 Electron `nativeNotificationDelivery()` 的主机通知门控：
 * - 按 `notice.id` 去重（上限 4096 条，含被策略静默拦截的事件）；
 * - 遵守 `taskNotifications`、`turnNotifications`（默认 `"unfocused"`）、`permissionNotifications`、`questionNotifications`；
 * - 用户正在聚焦窗口查看对应 `(projectId, threadId)` 时，始终静默该线程的 `completion` 提示。
 */
export function createHostNoticeGate() {
  const seen = new Set<string>();
  return {
    evaluate(notice: string | HostNotice, ctx: HostNoticeContext): (() => string) | null {
      if (typeof notice === "string") {
        const trimmed = notice.trim();
        return trimmed ? () => statusText(trimmed) : null;
      }
      if (notice.id) {
        if (seen.has(notice.id)) return null;
        seen.add(notice.id);
        if (seen.size > 4096) {
          const oldest = seen.values().next().value;
          if (oldest !== undefined) seen.delete(oldest);
        }
      }
      if (notice.kind !== "recovery" && ctx.settings.taskNotifications === false) return null;
      if (notice.kind === "completion") {
        const policy = ctx.settings.turnNotifications ?? "unfocused";
        if (policy === "never" || (policy === "unfocused" && ctx.focused)) return null;
        if (
          ctx.focused &&
          ctx.activeTarget &&
          notice.projectId &&
          notice.threadId &&
          ctx.activeTarget.projectId === notice.projectId &&
          ctx.activeTarget.threadId === notice.threadId
        ) {
          return null;
        }
      }
      if (notice.kind === "approval" && ctx.settings.permissionNotifications === false) return null;
      if (notice.kind === "question" && ctx.settings.questionNotifications === false) return null;
      if (!formatHostNotice(notice)) return null;
      return () => formatHostNotice(notice);
    },
  };
}
