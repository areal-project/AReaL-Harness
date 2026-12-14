import {
  compactionLabelKey,
  formatCompactionDetail,
  type SystemNoticeEntry,
} from "../ConversationTimeline.js";
import { isTurnTimelineNotice, type TurnTimelineNotice } from "../conversationEvents.js";
import {
  additionalSettlementMessages,
  goalContinuationLabel,
  hasVisibleProgressEntries,
  turnSettlementMessage,
} from "../conversationPresentation.js";
import { dataItems } from "../data-shapes.js";
import type { Translate } from "../i18n/IntlProvider.js";
import type { Data } from "../services.js";

export type GroupEntry = { item: Data };

export type DisplayTurnGroup = {
  id: string;
  progress: boolean;
  entries: GroupEntry[];
  hasInitialUser: boolean;
  compactionCount: number;
};

export function sameSystemNoticeCluster(a: Data, b: Data): boolean {
  if (a.type !== "systemNoticeCluster" || b.type !== "systemNoticeCluster" || a.id !== b.id) {
    return false;
  }
  const ae = a.entries as SystemNoticeEntry[] | undefined;
  const be = b.entries as SystemNoticeEntry[] | undefined;
  if (ae === be) return true;
  if (!ae || !be || ae.length !== be.length) return false;
  for (let i = 0; i < ae.length; i += 1) {
    if (
      ae[i].id !== be[i].id ||
      ae[i].label !== be[i].label ||
      ae[i].continuedFromTurnId !== be[i].continuedFromTurnId ||
      ae[i].detail !== be[i].detail ||
      ae[i].timestampMs !== be[i].timestampMs ||
      ae[i].status !== be[i].status ||
      Boolean(ae[i].onContinue) !== Boolean(be[i].onContinue)
    ) {
      return false;
    }
  }
  return true;
}

export function noticeEntryFromTurnItem(
  item: Data,
  turn: Data,
  t: Translate,
  firstUserId: string | undefined,
  inlineContinueRetryId: string | undefined,
  onContinue: (() => void) | undefined,
): SystemNoticeEntry | null {
  if (isTurnTimelineNotice(item)) {
    if (item.noticeKind === "compaction") {
      const { activity } = item;
      return {
        id: item.id,
        kind: "compaction",
        label: t(compactionLabelKey(activity.status)),
        detail: formatCompactionDetail(activity, t),
        timestampMs:
          typeof activity.completedAtMs === "number"
            ? activity.completedAtMs
            : typeof activity.startedAtMs === "number"
              ? activity.startedAtMs
              : undefined,
        status: typeof activity.status === "string" ? activity.status : undefined,
        dataCompaction: typeof activity.id === "string" ? activity.id : undefined,
      };
    }
    const { retry } = item;
    return {
      id: item.id,
      kind: "retry",
      label: `${t(`chat.timeline.retry.${retry.state}.label`)} · ${t("chat.timeline.retry.attempts", { attempts: retry.attempts })}`,
      status: retry.state,
      onContinue: item.id === inlineContinueRetryId ? onContinue : undefined,
    };
  }
  if (item.type === "userMessage" && item.id === firstUserId) {
    const continuation = turn.continuedFromTurnId
      ? t("chat.timeline.continuation")
      : goalContinuationLabel(turn);
    if (continuation) {
      return {
        id: item.id,
        kind: "continuation",
        label: continuation,
        continuedFromTurnId: turn.continuedFromTurnId,
      };
    }
  }
  return null;
}

function coalesceAdjacentNoticeEntries(
  entries: GroupEntry[],
  turn: Data,
  t: Translate,
  firstUserId: string | undefined,
  inlineContinueRetryId: string | undefined,
  onContinue: (() => void) | undefined,
): GroupEntry[] {
  const result: GroupEntry[] = [];
  let pendingRaw: GroupEntry[] = [];
  let pendingNotices: SystemNoticeEntry[] = [];
  const flush = () => {
    if (pendingNotices.length >= 2) {
      result.push({
        item: {
          id: `notice-cluster:${pendingNotices.map((entry) => entry.id).join("+")}`,
          type: "systemNoticeCluster",
          entries: pendingNotices,
        },
      });
    } else if (pendingRaw.length === 1) {
      result.push(pendingRaw[0]);
    }
    pendingRaw = [];
    pendingNotices = [];
  };
  for (const entry of entries) {
    const mapped = noticeEntryFromTurnItem(
      entry.item,
      turn,
      t,
      firstUserId,
      inlineContinueRetryId,
      onContinue,
    );
    if (mapped) {
      pendingRaw.push(entry);
      pendingNotices.push(mapped);
    } else {
      flush();
      result.push(entry);
    }
  }
  flush();
  return result;
}

/** 合并连续外层与轮内相邻系统通知，同时统计各过程组内的已完成上下文整理次数。 */
export function buildCoalescedDisplayGroups({
  groups,
  leadingExternalNotices,
  turn,
  threadCloud,
  initialUser,
  t,
  firstUserId,
  inlineContinueRetryId,
  onContinue,
}: {
  groups: { id: string; progress: boolean; entries: GroupEntry[] }[];
  leadingExternalNotices?: SystemNoticeEntry[];
  turn: Data;
  threadCloud: boolean;
  initialUser: Data | undefined;
  t: Translate;
  firstUserId: string | undefined;
  inlineContinueRetryId: string | undefined;
  onContinue: (() => void) | undefined;
}): DisplayTurnGroup[] {
  const displayGroups: DisplayTurnGroup[] = [];
  let pendingOuterNotices: SystemNoticeEntry[] = leadingExternalNotices
    ? [...leadingExternalNotices]
    : [];
  let pendingOuterOriginals: { id: string; progress: boolean; entries: GroupEntry[] }[] = [];

  const flushOuterNotices = () => {
    if (pendingOuterNotices.length >= 2) {
      const clusterId = `notice-cluster:${pendingOuterNotices.map((entry) => entry.id).join("+")}`;
      displayGroups.push({
        id: clusterId,
        progress: false,
        entries: [
          {
            item: {
              id: clusterId,
              type: "systemNoticeCluster",
              entries: pendingOuterNotices,
            },
          },
        ],
        hasInitialUser: pendingOuterOriginals.some((original) =>
          original.entries.some(({ item }) => !threadCloud && item === initialUser),
        ),
        compactionCount: 0,
      });
    } else if (pendingOuterOriginals.length === 1) {
      const original = pendingOuterOriginals[0];
      displayGroups.push({
        id: original.id,
        progress: false,
        entries: original.entries,
        hasInitialUser: original.entries.some(({ item }) => !threadCloud && item === initialUser),
        compactionCount: 0,
      });
    } else if (pendingOuterNotices.length === 1) {
      const solo = pendingOuterNotices[0];
      displayGroups.push({
        id: solo.id,
        progress: false,
        entries: [
          {
            item: {
              id: solo.id,
              type: "systemNoticeCluster",
              entries: [solo],
            },
          },
        ],
        hasInitialUser: false,
        compactionCount: 0,
      });
    }
    pendingOuterNotices = [];
    pendingOuterOriginals = [];
  };

  for (const group of groups) {
    if (group.progress) {
      if (!hasVisibleProgressEntries(group.entries)) continue;
      flushOuterNotices();
      const compactionCount = group.entries.filter(
        ({ item }) =>
          isTurnTimelineNotice(item) &&
          item.noticeKind === "compaction" &&
          item.activity.status === "completed",
      ).length;
      displayGroups.push({
        id: group.id,
        progress: true,
        entries: coalesceAdjacentNoticeEntries(
          group.entries,
          turn,
          t,
          firstUserId,
          inlineContinueRetryId,
          onContinue,
        ),
        hasInitialUser: group.entries.some(({ item }) => !threadCloud && item === initialUser),
        compactionCount,
      });
      continue;
    }
    const singleItem = group.entries.length === 1 ? group.entries[0].item : undefined;
    const mappedOuter = singleItem
      ? noticeEntryFromTurnItem(singleItem, turn, t, firstUserId, inlineContinueRetryId, onContinue)
      : null;
    if (mappedOuter) {
      pendingOuterNotices.push(mappedOuter);
      pendingOuterOriginals.push(group);
    } else {
      flushOuterNotices();
      displayGroups.push({
        id: group.id,
        progress: false,
        entries: coalesceAdjacentNoticeEntries(
          group.entries,
          turn,
          t,
          firstUserId,
          inlineContinueRetryId,
          onContinue,
        ),
        hasInitialUser: group.entries.some(({ item }) => !threadCloud && item === initialUser),
        compactionCount: 0,
      });
    }
  }
  flushOuterNotices();
  return displayGroups;
}

export function turnStatusLabel(turn: Data, t: Translate): string {
  if (turn.status === "completed") return t("chat.turn.statusCompleted");
  if (turn.status === "interrupted") return t("chat.turn.statusInterrupted");
  return String(turn.status);
}

export function collectTurnTailNoticeEntries({
  turn,
  t,
  firstUserId,
  hasInterruption,
  settlementMessage,
  canContinueHere,
  additionalMessages,
  trailingNotices,
  inlineContinueRetryId,
  forkPreTurnCompaction,
  statusNoticeVisible,
  onContinue,
}: {
  turn: Data;
  t: Translate;
  firstUserId: string | undefined;
  hasInterruption: boolean;
  settlementMessage: Parameters<Translate>[0] | null | undefined;
  canContinueHere: boolean;
  additionalMessages: Parameters<Translate>[0][];
  trailingNotices: TurnTimelineNotice[];
  inlineContinueRetryId: string | undefined;
  forkPreTurnCompaction: boolean;
  statusNoticeVisible: boolean;
  onContinue: (() => void) | undefined;
}): SystemNoticeEntry[] {
  const entries: SystemNoticeEntry[] = [];
  if (hasInterruption && settlementMessage) {
    entries.push({
      id: `interruption:${turn.id}`,
      kind: "interruption",
      label: t(settlementMessage),
      onContinue: canContinueHere ? onContinue : undefined,
    });
  }
  for (const notice of additionalMessages) {
    entries.push({
      id: `settlement:${turn.id}:${notice}`,
      kind: "status",
      label: t(notice),
    });
  }
  for (const notice of trailingNotices) {
    const mapped = noticeEntryFromTurnItem(
      notice,
      turn,
      t,
      firstUserId,
      inlineContinueRetryId,
      onContinue,
    );
    if (mapped) entries.push(mapped);
  }
  if (forkPreTurnCompaction) {
    entries.push({
      id: `compaction:fork-checkpoint:${turn.id}`,
      kind: "compaction",
      label: t("chat.timeline.compaction.completed"),
      status: "completed",
      dataCompaction: "fork-checkpoint",
    });
  }
  // 失败原因和详情始终留在本轮末尾，避免被相邻的整理或重试记录折叠。
  if (statusNoticeVisible && turn.status !== "failed") {
    entries.push({
      id: `status:${turn.id}`,
      kind: "status",
      label: turnStatusLabel(turn, t),
    });
  }
  return entries;
}

/** 提取已结束轮次尾部可与紧邻续跑轮次开头合并的系统事件，避免跨轮堆叠全宽分隔线。 */
export function absorbableTurnTailNotices(
  turn: Data,
  t: Translate,
  forkPreTurnCompaction: boolean,
): SystemNoticeEntry[] {
  if (turn.status === "inProgress") return [];
  const settlementMessage = turnSettlementMessage(turn);
  const additional = additionalSettlementMessages(turn);
  const entries: SystemNoticeEntry[] = [];
  if (settlementMessage) {
    entries.push({
      id: `interruption:${turn.id}`,
      kind: "interruption",
      label: t(settlementMessage),
    });
  }
  for (const notice of additional) {
    entries.push({
      id: `settlement:${turn.id}:${notice}`,
      kind: "status",
      label: t(notice),
    });
  }
  if (forkPreTurnCompaction) {
    entries.push({
      id: `compaction:fork-checkpoint:${turn.id}`,
      kind: "compaction",
      label: t("chat.timeline.compaction.completed"),
      status: "completed",
      dataCompaction: "fork-checkpoint",
    });
  }
  return entries;
}

/** 判断某轮是否以系统续跑分隔项开头（如“继续执行”或目标自动继续）。 */
export function turnStartsWithContinuationNotice(turn: Data): boolean {
  if (!turn.continuedFromTurnId && !goalContinuationLabel(turn)) return false;
  return dataItems(turn.items).some((item) => item.type === "userMessage");
}
