type Turn = { id?: string; status?: string };
type Pending = { accepted?: boolean; steer?: boolean; turnId?: string };

// 派发前已登记的身份只有在不再等待本次响应时才能进入回执恢复。
export function recoverableSendId({ commandId, sending }: { commandId: string | null; sending: boolean }) {
  return sending || !commandId ? null : commandId;
}

export function unprojectedStopTarget(turns: readonly Turn[], pending?: Pending, recovered?: string) {
  // 当前已有新发起的未回执非引导发送时，未投影的旧恢复目标不得抢占本次发送的 Stop/Esc。
  if (pending && !pending.accepted && !pending.steer) return undefined;
  if (
    pending?.accepted === true &&
    !pending.steer &&
    typeof pending.turnId === "string" &&
    pending.turnId &&
    !turns.some((item) => item.id === pending.turnId)
  ) {
    return pending.turnId;
  }
  if (recovered && !turns.some((item) => item.id === recovered)) return recovered;
}

// 只能中断原回执指定的轮次，其他运行轮次仅影响是否保留待投影目标。
export function specificStopTarget(turns: readonly Turn[], turnId: string) {
  const projected = turns.find((item) => item.id === turnId);
  if (!turnId || (projected && projected.status !== "inProgress")) return;
  return {
    turnId,
    awaitingProjection: !projected,
    remember: !projected && !turns.some((item) => item.status === "inProgress"),
  };
}

export function composerControls({ activeDraft, projectionPending, compacting, running, editing, cached }: {
  activeDraft?: { steer: boolean };
  projectionPending: boolean;
  compacting: boolean;
  running?: Turn;
  editing: boolean;
  cached: boolean;
}) {
  // 首条发送或已受理但回合尚未投影时，直接进入停止态，避免发送按钮先闪成置灰发送再切停止。
  const startingTurn = Boolean(
    !running &&
    !compacting &&
    !editing &&
    ((activeDraft && !activeDraft.steer) || projectionPending),
  );
  return {
    startingTurn,
    selectorsLocked:
      !!activeDraft ||
      projectionPending ||
      compacting ||
      !!running ||
      editing ||
      cached,
  };
}

type PendingCommand = {
  params?: { threadId?: string; requestId?: string };
  method?: string;
  awaitingResponse?: boolean;
  unresolved?: boolean;
};

export function hasPendingSubmission(entries: PendingCommand[] | undefined, threadId: string) {
  return entries?.some((entry) => entry.params?.threadId === threadId) === true;
}

export function composerPending(
  entries: PendingCommand[],
  threadId: string,
  configurationRequestId: string | null,
) {
  const owned = entries.filter((entry) => entry.params?.threadId === threadId);
  // 回执与投影可能交错；已知在途的配置只锁提交，未知结果仍阻塞再次提交。
  const saving = (entry: PendingCommand) =>
    entry.method === "areal/thread/configure" && entry.awaitingResponse === true;
  return {
    configuring: configurationRequestId !== null || owned.some(saving),
    // 查不到回执不能证明未受理，仍保留同一会话的提交屏障。
    pending: owned.some(
      (entry) => entry.params?.requestId !== configurationRequestId && !saving(entry),
    ),
  };
}
