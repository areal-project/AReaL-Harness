import { classifyApprovalCard } from "./botReconcile.js";
import type { AvatarShape, BotApproval, BotItem, BotMessage } from "./botTypes.js";

export type ApprovalInboxCategory = "all" | string;

export interface BotApprovalInboxItem {
  approval: BotApproval;
  botId: string;
  botName: string;
  avatarShape: AvatarShape;
  avatarColor: string;
  messageCreatedAt: number;
  category: string;
  providerKey: string;
  providerLabel: string;
  isHighRisk: boolean;
}

export interface ApprovalInboxFilterChip {
  key: string;
  label: string;
  count: number;
}

export interface BotRosterGroups {
  /** 待拍板分组（pendingApprovalCount > 0） */
  pending: BotItem[];
  /** 值班运行中分组（工作/唤醒/有活跃后台任务，且无待拍板） */
  onDuty: BotItem[];
  /** 合并活跃分组（待拍板置顶 + 值班运行中），保留向后兼容 */
  active: BotItem[];
  /** 静默待命分组 */
  standby: BotItem[];
}

/**
 * 判断 Bot 当前是否处于“值班运行中”分组：
 * 正在工作/唤醒、有待拍板审批、或有运行中的后台专项任务。
 */
export function isBotOnDuty(bot: BotItem): boolean {
  return (
    bot.pendingApprovalCount > 0 ||
    bot.computerState === "working" ||
    bot.computerState === "waking" ||
    bot.activeRoutineCount > 0
  );
}

/**
 * 按实况将侧边栏 Bot 列表划分为「待拍板」「值班运行中」与「静默待命」三级轻分组，
 * 同时保留 `active`（待拍板置顶 + 值班中）聚合视图以兼容紧凑场景。
 */
export function partitionBotRoster(bots: BotItem[]): BotRosterGroups {
  const pending: BotItem[] = [];
  const onDuty: BotItem[] = [];
  const standby: BotItem[] = [];
  for (const bot of bots) {
    if (bot.pendingApprovalCount > 0) pending.push(bot);
    else if (isBotOnDuty(bot)) onDuty.push(bot);
    else standby.push(bot);
  }
  const byRecent = (a: BotItem, b: BotItem) => (b.updatedAt || 0) - (a.updatedAt || 0);
  pending.sort(byRecent);
  onDuty.sort(byRecent);
  const active = [...pending, ...onDuty];
  return { pending, onDuty, active, standby };
}

/**
 * 从各 Bot 的消息快照与用户级权威待审批列表中按 approvalId 规范化提取所有未决审批，
 * 按创建时间倒序返回全局「待你拍板」收件箱列表。
 */
export function collectPendingApprovals(
  bots: BotItem[],
  messagesByBot: Record<string, BotMessage[]>,
  authoritativeApprovals: BotApproval[] = [],
): BotApprovalInboxItem[] {
  const botById = new Map<string, BotItem>();
  for (const bot of bots) botById.set(bot.id, bot);

  const byApprovalId = new Map<string, BotApprovalInboxItem>();
  const resolvedIds = new Set<string>();

  const recordApproval = (bot: BotItem, apr: BotApproval, fallbackTimeMs = 0) => {
    if (apr.status !== "pending") {
      resolvedIds.add(apr.id);
      byApprovalId.delete(apr.id);
      return;
    }
    if (resolvedIds.has(apr.id)) return;
    const meta = classifyApprovalCard(apr);
    const item: BotApprovalInboxItem = {
      approval: apr,
      botId: bot.id,
      botName: bot.name,
      avatarShape: bot.avatarShape,
      avatarColor: bot.avatarColor,
      messageCreatedAt: apr.createdAt || fallbackTimeMs || 0,
      category: meta.providerKey,
      providerKey: meta.providerKey,
      providerLabel: meta.providerLabel,
      isHighRisk: meta.isHighRisk,
    };
    const existing = byApprovalId.get(apr.id);
    if (!existing || item.messageCreatedAt >= existing.messageCreatedAt) {
      byApprovalId.set(apr.id, item);
    }
  };

  for (const [botId, messages] of Object.entries(messagesByBot)) {
    const bot = botById.get(botId);
    if (!bot || !messages || messages.length === 0) continue;
    for (const msg of messages) {
      if (msg.approval) recordApproval(bot, msg.approval, msg.createdAt);
    }
  }

  for (const apr of authoritativeApprovals) {
    const bot = botById.get(apr.botId);
    if (!bot) continue;
    recordApproval(bot, apr, apr.createdAt);
  }

  return Array.from(byApprovalId.values()).sort((a, b) => b.messageCreatedAt - a.messageCreatedAt);
}

/**
 * 汇总全局待拍板总数：以各 Bot 服务端 pendingApprovalCount 与本地已加载未决审批的较大值为准，
 * 避免在跨 Bot 扇出补齐完成前漏报角标。
 */
export function countGlobalPendingApprovals(
  bots: BotItem[],
  pendingItems: BotApprovalInboxItem[],
): number {
  const localByBot = new Map<string, number>();
  for (const item of pendingItems) {
    localByBot.set(item.botId, (localByBot.get(item.botId) ?? 0) + 1);
  }
  let total = 0;
  for (const bot of bots) {
    total += Math.max(bot.pendingApprovalCount || 0, localByBot.get(bot.id) ?? 0);
  }
  return total;
}

/**
 * 找出服务端声明有待审批但本地消息尚未覆盖足够 pending 审批项的 Bot，供按需扇出拉取。
 * 过渡：到 0.2.0 删（待 Gateway/Host 提供用户级 listUserApprovals 权威聚合接口后切为主通道）。
 */
export function findBotsNeedingApprovalHydration(
  bots: BotItem[],
  messagesByBot: Record<string, BotMessage[]>,
): string[] {
  const targets: string[] = [];
  for (const bot of bots) {
    if (bot.pendingApprovalCount <= 0) continue;
    const msgs = messagesByBot[bot.id];
    if (!msgs) {
      targets.push(bot.id);
      continue;
    }
    const localPending = msgs.filter((m) => m.approval?.status === "pending").length;
    if (localPending < bot.pendingApprovalCount) {
      targets.push(bot.id);
    }
  }
  return targets;
}

export function collectApprovalInboxCategories(
  items: BotApprovalInboxItem[],
): ApprovalInboxFilterChip[] {
  const map = new Map<string, ApprovalInboxFilterChip>();
  for (const item of items) {
    const key = item.providerKey || item.category || "general";
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      map.set(key, {
        key,
        label: item.providerLabel || key,
        count: 1,
      });
    }
  }
  return Array.from(map.values());
}

export function filterApprovalInboxItems(
  items: BotApprovalInboxItem[],
  category: ApprovalInboxCategory,
): BotApprovalInboxItem[] {
  if (category === "all") return items;
  return items.filter((item) => item.providerKey === category || item.category === category);
}
