import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ApprovalScope,
  AuthActionResult,
  AuthCredentialsParams,
  BotActivityState,
  BotApproval,
  BotArtifact,
  BotAsyncWatch,
  BotComputerData,
  BotDeviceGrantView,
  BotEventNotification,
  BotExternalThread,
  BotGatewayStatus,
  BotItem,
  BotLibraryData,
  BotMessage,
  BotProbeResult,
  BotPromptCard,
  BotRoutine,
  BotServices,
  BotToolOpsSummary,
  BotUser,
  BotUserIdentity,
  ConfigureGatewayParams,
  ConnectorDescriptor,
  CreateBotParams,
  DeviceCodexJob,
  DevicePairingAppInit,
  DevicePairingPreview,
  DeviceSandboxMode,
  OAuthCLIConnectorState,
  PlatformConnectorProvider,
  QuickBotTemplate,
  UpdateBotParams,
  UploadAttachmentParams,
  UserDevice,
  UsernameCheckResult,
} from "../host-bots.js";
import type {
  BotInspectorTab,
  BotSendOutcome,
  BotUnknownSubmission,
  BotWorkspaceView,
  StepSummary,
} from "./botTypes.js";
import {
  asyncWatchToExternalThread,
  createDefaultConnectorState,
  detectDeviceTimezone,
  getQuickBotTemplates,
  isExternalThreadWatch,
  isPlatformConnectorProvider,
  mergeWatchEntry,
} from "./botTypes.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { setGatewayToolLabels } from "./botUserCopy.js";
import {
  collectPendingApprovals,
  countGlobalPendingApprovals,
  findBotsNeedingApprovalHydration,
} from "./botApprovalStore.js";
import { createBotTimelineStore } from "./botTimelineStore.js";
import {
  isForegroundCompletionMessage,
  isForegroundStreamEvent,
  mergeMessageSnapshots,
} from "./botReconcile.js";

function sortBots(list: BotItem[]): BotItem[] {
  return [...list].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export function useBotsWorkspace(service: BotServices | undefined, active: boolean) {
  const { t, locale } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const [gatewayStatus, setGatewayStatus] = useState<BotGatewayStatus | null>(null);
  const [statusReady, setStatusReady] = useState(false);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [user, setUser] = useState<BotUser | null>(null);
  const [identities, setIdentities] = useState<BotUserIdentity[]>([]);
  const [activeSessions, setActiveSessions] = useState(1);

  const [bots, setBots] = useState<BotItem[]>([]);
  const [botsReady, setBotsReady] = useState(false);
  const [loadingBots, setLoadingBots] = useState(false);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<BotWorkspaceView>("chat");
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<BotInspectorTab>("overview");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [messagesByBot, setMessagesByBot] = useState<Record<string, BotMessage[]>>({});
  const [steeredClientMsgIds, setSteeredClientMsgIds] = useState<Set<string>>(() => new Set());
  const timelineStoreRef = useRef<ReturnType<typeof createBotTimelineStore> | null>(null);
  if (!timelineStoreRef.current) {
    timelineStoreRef.current = createBotTimelineStore();
  }
  const timelineStore = timelineStoreRef.current;
  const [sendingByBot, setSendingByBot] = useState<Record<string, boolean>>({});
  const botsRef = useRef(bots);
  botsRef.current = bots;
  const sendingByBotRef = useRef(sendingByBot);
  sendingByBotRef.current = sendingByBot;
  const [reconcilingByBot, setReconcilingByBot] = useState<Record<string, boolean>>({});
  const [unknownByBot, setUnknownByBot] = useState<Record<string, BotUnknownSubmission | null>>({});
  const [lastConfirmedSubmission, setLastConfirmedSubmission] = useState<{
    botId: string;
    content: string;
    seq: number;
  } | null>(null);

  const [routinesByBot, setRoutinesByBot] = useState<Record<string, BotRoutine[]>>({});
  const [toolOpsByBot, setToolOpsByBot] = useState<Record<string, BotToolOpsSummary>>({});
  const [libraryByBot, setLibraryByBot] = useState<Record<string, BotLibraryData>>({});
  const [computerByBot, setComputerByBot] = useState<Record<string, BotComputerData>>({});

  const [userApprovals, setUserApprovals] = useState<BotApproval[]>([]);
  const [resolvingApproval, setResolvingApproval] = useState<Record<string, boolean>>({});
  const [hydratingApprovals, setHydratingApprovals] = useState(false);
  const [answeringPrompt, setAnsweringPrompt] = useState<Record<string, boolean>>({});

  const [connectorDescriptors, setConnectorDescriptors] = useState<ConnectorDescriptor[]>([]);
  const connectorDescriptorsRef = useRef(connectorDescriptors);
  connectorDescriptorsRef.current = connectorDescriptors;
  const [gatewayQuickTemplates, setGatewayQuickTemplates] = useState<QuickBotTemplate[]>([]);

  const [connectors, setConnectors] = useState<
    Record<PlatformConnectorProvider, OAuthCLIConnectorState>
  >({});
  const connectorsRef = useRef(connectors);
  connectorsRef.current = connectors;

  const [userDevices, setUserDevices] = useState<UserDevice[]>([]);
  const [userDevicesLoadState, setUserDevicesLoadState] = useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const [botDevicesByBot, setBotDevicesByBot] = useState<Record<string, BotDeviceGrantView[]>>({});
  const [deviceJobsByBot, setDeviceJobsByBot] = useState<Record<string, DeviceCodexJob[]>>({});
  const [appPairing, setAppPairing] = useState<DevicePairingAppInit | null>(null);

  const accountEpochRef = useRef(0);
  const hostAuthEpochRef = useRef<number | undefined>(undefined);
  hostAuthEpochRef.current = gatewayStatus?.authEpoch;
  const connectorVersionRef = useRef<Record<PlatformConnectorProvider, number>>({});
  const toolOpsVersionRef = useRef<Record<string, number>>({});
  const lastAuthIdentityRef = useRef("");
  const unknownByBotRef = useRef<Record<string, BotUnknownSubmission | null>>({});
  unknownByBotRef.current = unknownByBot;
  const reusableClientMsgIdRef = useRef<Record<string, string | undefined>>({});
  const selectedBotIdRef = useRef<string | null>(null);
  selectedBotIdRef.current = selectedBotId;
  const activeViewRef = useRef<BotWorkspaceView>(activeView);
  activeViewRef.current = activeView;
  const botSeqRef = useRef<Record<string, number>>({});
  const lastFgEventMsRef = useRef<Record<string, number>>({});
  const inFlightSyncRef = useRef<Record<string, boolean>>({});
  const resolvingApprovalRef = useRef<Record<string, boolean>>({});
  const approvalHydratedKeyRef = useRef("");
  const userApprovalsUnsupportedRef = useRef(false);
  const lastSyncedTzRef = useRef("");
  const signedInRef = useRef(false);

  const signedIn = Boolean(gatewayStatus?.signedIn && user);
  signedInRef.current = signedIn;

  const resetSignedInData = useCallback(() => {
    accountEpochRef.current += 1;
    connectorVersionRef.current = {};
    toolOpsVersionRef.current = {};
    setGatewayToolLabels(null);
    lastAuthIdentityRef.current = "";
    botSeqRef.current = {};
    lastFgEventMsRef.current = {};
    inFlightSyncRef.current = {};
    resolvingApprovalRef.current = {};
    approvalHydratedKeyRef.current = "";
    userApprovalsUnsupportedRef.current = false;
    reusableClientMsgIdRef.current = {};
    lastSyncedTzRef.current = "";
    timelineStore.reset();
    setUserApprovals([]);
    setHydratingApprovals(false);
    setUser(null);
    setIdentities([]);
    setActiveSessions(0);
    setBots([]);
    setBotsReady(false);
    setSelectedBotId(null);
    setMessagesByBot({});
    setSteeredClientMsgIds(new Set());
    setSendingByBot({});
    setReconcilingByBot({});
    setUnknownByBot({});
    setRoutinesByBot({});
    setToolOpsByBot({});
    setLibraryByBot({});
    setComputerByBot({});
    setResolvingApproval({});
    setAnsweringPrompt({});
    setConnectorDescriptors([]);
    setGatewayQuickTemplates([]);
    setConnectors({});
    setUserDevices([]);
    setUserDevicesLoadState("idle");
    setBotDevicesByBot({});
    setDeviceJobsByBot({});
    setAppPairing(null);
  }, [timelineStore]);

  const upsertBot = useCallback((item: BotItem) => {
    setBots((prev) => {
      const idx = prev.findIndex((b) => b.id === item.id);
      const next =
        idx >= 0
          ? [...prev.slice(0, idx), { ...prev[idx], ...item }, ...prev.slice(idx + 1)]
          : [item, ...prev];
      return sortBots(next);
    });
  }, []);

  const mergeSingleMessage = useCallback((botId: string, msg: BotMessage) => {
    setMessagesByBot((prev) => {
      const list = [...(prev[botId] ?? [])];
      const existingIdx = list.findIndex(
        (m) =>
          m.id === msg.id ||
          (msg.clientMsgId && m.clientMsgId && m.clientMsgId === msg.clientMsgId),
      );
      if (existingIdx >= 0) {
        list[existingIdx] = { ...msg, localPending: false };
      } else {
        list.push({ ...msg, localPending: false });
        list.sort((a, b) => a.createdAt - b.createdAt);
      }
      return { ...prev, [botId]: list };
    });
  }, []);

  const updatePromptInMessages = useCallback((botId: string, prompt: BotPromptCard) => {
    setMessagesByBot((prev) => {
      const list = prev[botId];
      if (!list || list.length === 0) return prev;
      let changed = false;
      const next = list.map((m) => {
        if (
          (m.prompt && m.prompt.id === prompt.id) ||
          (prompt.messageId && m.id === prompt.messageId)
        ) {
          changed = true;
          return { ...m, prompt };
        }
        return m;
      });
      return changed ? { ...prev, [botId]: next } : prev;
    });
  }, []);

  const updateApprovalInMessages = useCallback((botId: string, approval: BotApproval) => {
    setUserApprovals((prev) => {
      if (approval.status !== "pending") {
        return prev.some((item) => item.id === approval.id)
          ? prev.filter((item) => item.id !== approval.id)
          : prev;
      }
      const idx = prev.findIndex((item) => item.id === approval.id);
      if (idx >= 0) return prev.map((item, i) => (i === idx ? approval : item));
      return [approval, ...prev];
    });
    setMessagesByBot((prev) => {
      const list = prev[botId];
      if (!list || list.length === 0) return prev;
      return {
        ...prev,
        [botId]: list.map((m) =>
          m.approval && m.approval.id === approval.id ? { ...m, approval } : m,
        ),
      };
    });
  }, []);

  const upsertDevice = useCallback((dev: UserDevice) => {
    setUserDevices((prev) => {
      const idx = prev.findIndex((d) => d.id === dev.id);
      return idx >= 0 ? prev.map((d, i) => (i === idx ? dev : d)) : [dev, ...prev];
    });
    setBotDevicesByBot((prev) => {
      let changed = false;
      const next: Record<string, BotDeviceGrantView[]> = { ...prev };
      for (const botId of Object.keys(next)) {
        const list = next[botId] ?? [];
        if (list.some((g) => g.device.id === dev.id)) {
          next[botId] = list.map((g) => (g.device.id === dev.id ? { ...g, device: dev } : g));
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const removeDeviceLocal = useCallback((deviceId: string) => {
    setUserDevices((prev) => prev.filter((d) => d.id !== deviceId));
    setBotDevicesByBot((prev) => {
      const next: Record<string, BotDeviceGrantView[]> = {};
      for (const [botId, list] of Object.entries(prev)) {
        next[botId] = list.filter((g) => g.device.id !== deviceId);
      }
      return next;
    });
  }, []);

  const upsertDeviceJob = useCallback((botId: string, job: DeviceCodexJob) => {
    setDeviceJobsByBot((prev) => {
      const cur = prev[botId] ?? [];
      const idx = cur.findIndex((j) => j.id === job.id);
      const next = idx >= 0 ? cur.map((j, i) => (i === idx ? job : j)) : [job, ...cur].slice(0, 20);
      return { ...prev, [botId]: next };
    });
  }, []);

  const loadRoutines = useCallback(
    async (botId: string) => {
      if (!service) return;
      const epoch = accountEpochRef.current;
      const res = await service.listRoutines(botId);
      if (epoch !== accountEpochRef.current) return;
      if (res.ok && res.data) {
        setRoutinesByBot((prev) => ({ ...prev, [botId]: res.data?.routines ?? [] }));
      }
    },
    [service],
  );

  const bumpConnectorVersion = useCallback((provider: PlatformConnectorProvider) => {
    const next = (connectorVersionRef.current[provider] ?? 0) + 1;
    connectorVersionRef.current[provider] = next;
    return next;
  }, []);

  const bumpToolOpsVersion = useCallback((botId: string) => {
    const next = (toolOpsVersionRef.current[botId] ?? 0) + 1;
    toolOpsVersionRef.current[botId] = next;
    return next;
  }, []);

  const loadBotToolOps = useCallback(
    async (botId: string, allowRetry = true): Promise<BotToolOpsSummary | null> => {
      if (!service || !signedInRef.current) return null;
      const epoch = accountEpochRef.current;
      const startVer = toolOpsVersionRef.current[botId] ?? 0;
      const res = await service.getBotToolOps(botId);
      if (epoch !== accountEpochRef.current) return null;
      if ((toolOpsVersionRef.current[botId] ?? 0) !== startVer) {
        // 读取期间穿插了停止/检查等写操作：丢弃过期快照并重新拉取一次，避免已停止监听被复活。
        return allowRetry ? loadBotToolOps(botId, false) : null;
      }
      if (res.ok && res.data) {
        let watches: BotAsyncWatch[] = Array.isArray(res.data.watches) ? res.data.watches : [];
        let ops = Array.isArray(res.data.ops) ? res.data.ops : [];

        // 网关全平台聚合接口单次共享 20 条上限；达到上限时按当前网关下发的平台分片补齐，避免其他平台的活跃监听被截断。
        if (watches.length >= 20 && connectorDescriptorsRef.current.length > 0) {
          const perProviderResults = await Promise.all(
            connectorDescriptorsRef.current.map((d) => service.getBotToolOps(botId, d.provider)),
          );
          if (epoch !== accountEpochRef.current) return null;
          if ((toolOpsVersionRef.current[botId] ?? 0) !== startVer) {
            return allowRetry ? loadBotToolOps(botId, false) : null;
          }
          const watchById = new Map<string, BotAsyncWatch>();
          const opById = new Map<string, BotToolOpsSummary["ops"][number]>();
          for (const w of watches) watchById.set(w.id, mergeWatchEntry(watchById.get(w.id), w));
          for (const o of ops) opById.set(o.id, o);
          for (const pRes of perProviderResults) {
            if (!pRes.ok || !pRes.data) continue;
            for (const w of Array.isArray(pRes.data.watches) ? pRes.data.watches : []) {
              watchById.set(w.id, mergeWatchEntry(watchById.get(w.id), w));
            }
            for (const o of Array.isArray(pRes.data.ops) ? pRes.data.ops : []) {
              if (!opById.has(o.id)) opById.set(o.id, o);
            }
          }
          watches = Array.from(watchById.values()).sort(
            (a, b) => Number(b.active) - Number(a.active) || b.updatedAt - a.updatedAt,
          );
          ops = Array.from(opById.values()).sort((a, b) => b.updatedAt - a.updatedAt);
        }

        let mergedSummary: BotToolOpsSummary = {
          provider: res.data.provider,
          watches,
          ops,
        };
        setToolOpsByBot((prev) => {
          const prevWatchesById = new Map((prev[botId]?.watches ?? []).map((w) => [w.id, w]));
          const reconciledWatches = watches.map((w) =>
            mergeWatchEntry(prevWatchesById.get(w.id), w),
          );
          mergedSummary = {
            provider: res.data!.provider,
            watches: reconciledWatches,
            ops,
          };
          return { ...prev, [botId]: mergedSummary };
        });
        return mergedSummary;
      }
      return null;
    },
    [service],
  );

  const loadLibrary = useCallback(
    async (botId: string) => {
      if (!service) return;
      const epoch = accountEpochRef.current;
      const res = await service.getLibrary(botId);
      if (epoch !== accountEpochRef.current) return;
      if (res.ok && res.data) {
        setLibraryByBot((prev) => ({ ...prev, [botId]: res.data! }));
      }
    },
    [service],
  );

  const loadComputer = useCallback(
    async (botId: string) => {
      if (!service) return;
      const epoch = accountEpochRef.current;
      const res = await service.getComputer(botId);
      if (epoch !== accountEpochRef.current) return;
      if (res.ok && res.data) {
        setComputerByBot((prev) => ({ ...prev, [botId]: res.data! }));
        if (res.data.bot) upsertBot(res.data.bot);
      }
    },
    [service, upsertBot],
  );

  const loadBotDevices = useCallback(
    async (botId: string): Promise<BotDeviceGrantView[] | null> => {
      if (!service) return null;
      const epoch = accountEpochRef.current;
      const res = await service.listBotDevices(botId);
      if (epoch !== accountEpochRef.current) return null;
      if (res.ok && res.data) {
        const list = res.data.devices ?? [];
        setBotDevicesByBot((prev) => ({ ...prev, [botId]: list }));
        return list;
      }
      return null;
    },
    [service],
  );

  const loadBotDeviceJobs = useCallback(
    async (botId: string) => {
      if (!service) return;
      const epoch = accountEpochRef.current;
      const res = await service.listBotDeviceJobs(botId);
      if (epoch !== accountEpochRef.current) return;
      if (res.ok && res.data) {
        setDeviceJobsByBot((prev) => ({ ...prev, [botId]: res.data?.jobs ?? [] }));
      }
    },
    [service],
  );

  const markRead = useCallback(
    async (botId: string) => {
      if (!service) return;
      setBots((prev) =>
        prev.map((b) => (b.id === botId && b.unreadCount > 0 ? { ...b, unreadCount: 0 } : b)),
      );
      await service.markRead(botId);
    },
    [service],
  );

  const syncBotChat = useCallback(
    async (botId: string, opts?: { resetSeqBaseline?: boolean; silent?: boolean }) => {
      if (!service || !botId || !signedInRef.current || inFlightSyncRef.current[botId]) return;
      const epoch = accountEpochRef.current;
      inFlightSyncRef.current[botId] = true;
      if (!opts?.silent) {
        setReconcilingByBot((prev) => ({ ...prev, [botId]: true }));
      }
      try {
        if (!opts?.silent) {
          void loadRoutines(botId);
          void loadBotToolOps(botId);
        }
        const res = await service.listMessages(botId, 80);
        if (epoch !== accountEpochRef.current) return;
        if (res.ok && res.data) {
          const incoming = res.data.messages ?? [];
          setMessagesByBot((prev) => ({
            ...prev,
            [botId]: mergeMessageSnapshots(prev[botId] ?? [], incoming),
          }));
          // 依据权威历史消息中的原始 clientMsgId 结算未知提交，绝不在未查到记录时盲目清空告警。
          const pendingUnknown = unknownByBotRef.current[botId];
          if (pendingUnknown) {
            const confirmedInHistory = incoming.some(
              (m) => m.clientMsgId && m.clientMsgId === pendingUnknown.clientMsgId,
            );
            if (confirmedInHistory) {
              delete reusableClientMsgIdRef.current[botId];
              setUnknownByBot((prev) => ({ ...prev, [botId]: null }));
              setLastConfirmedSubmission((prev) => ({
                botId,
                content: pendingUnknown.content,
                seq: (prev?.seq ?? 0) + 1,
              }));
            } else {
              setUnknownByBot((prev) => {
                const cur = prev[botId];
                if (!cur || cur.clientMsgId !== pendingUnknown.clientMsgId) return prev;
                return {
                  ...prev,
                  [botId]: {
                    ...cur,
                    verifiedAbsent: true,
                    notice:
                      "已查看最新消息记录，暂未查到上条发送记录。可继续刷新确认，或点击「恢复草稿重试」（复用原消息 ID 防重复）。",
                  },
                };
              });
            }
          }
          const knownSeq = opts?.resetSeqBaseline ? 0 : (botSeqRef.current[botId] ?? 0);
          const serverSeq = res.data.botSeq;
          const hasSeq = typeof serverSeq === "number";
          const fresh = opts?.resetSeqBaseline || !hasSeq || serverSeq >= knownSeq;
          if (hasSeq && (opts?.resetSeqBaseline || serverSeq > knownSeq)) {
            botSeqRef.current[botId] = serverSeq;
          }
          if (fresh && res.data.activity !== undefined) {
            if (res.data.activity?.active) {
              timelineStore.setActivity(botId, res.data.activity);
            } else {
              timelineStore.clearForeground(botId);
              setSendingByBot((prev) => ({ ...prev, [botId]: false }));
            }
          }
          // 仅在用户位于该 Bot 聊天页且非静默扇出拉取时标记已读，避免浏览全局待拍板收件箱误清聊天未读数。
          if (
            !opts?.silent &&
            selectedBotIdRef.current === botId &&
            activeViewRef.current === "chat"
          ) {
            void markRead(botId);
          }
        }
      } finally {
        inFlightSyncRef.current[botId] = false;
        if (!opts?.silent) {
          setReconcilingByBot((prev) => ({ ...prev, [botId]: false }));
        }
      }
    },
    [loadBotToolOps, loadRoutines, markRead, service, timelineStore],
  );

  const refreshMe = useCallback(async () => {
    if (!service || !signedInRef.current) return;
    const epoch = accountEpochRef.current;
    const res = await service.getMe();
    if (epoch !== accountEpochRef.current || !res.ok || !res.data?.user) return;
    const nextUser = res.data.user;
    setUser(nextUser);
    setIdentities(res.data.identities ?? []);
    setActiveSessions(res.data.activeSessions ?? 1);
    const deviceTz = detectDeviceTimezone();
    const syncKey = `${nextUser.id}:${deviceTz}`;
    if (deviceTz && !nextUser.timezone && lastSyncedTzRef.current !== syncKey) {
      lastSyncedTzRef.current = syncKey;
      void service.updateMe({ timezone: deviceTz }).then((updated) => {
        if (epoch === accountEpochRef.current && updated.ok && updated.data?.user) {
          setUser(updated.data.user);
        }
      });
    }
  }, [service]);

  const refreshBots = useCallback(async () => {
    if (!service || !signedInRef.current) return;
    const epoch = accountEpochRef.current;
    setLoadingBots(true);
    try {
      const res = await service.listBots();
      if (epoch !== accountEpochRef.current) return;
      if (res.ok && res.data) {
        const list = sortBots(res.data.bots ?? []);
        setBots(list);
        setSelectedBotId((cur) => {
          if (cur && list.some((b) => b.id === cur)) return cur;
          return list[0]?.id ?? null;
        });
        setError(null);
      } else if (res.error && res.status !== 401) {
        setError(res.error);
      }
    } finally {
      if (epoch === accountEpochRef.current) {
        setBotsReady(true);
        setLoadingBots(false);
      }
    }
  }, [service]);

  const loadConnector = useCallback(
    async (
      provider: PlatformConnectorProvider,
      verify = false,
    ): Promise<OAuthCLIConnectorState | null> => {
      if (!service || !signedInRef.current) return null;
      const epoch = accountEpochRef.current;
      const startVer = connectorVersionRef.current[provider] ?? 0;
      const res = await service.getOAuthConnector(provider, verify);
      if (epoch !== accountEpochRef.current) return null;
      if ((connectorVersionRef.current[provider] ?? 0) !== startVer) {
        // 读取开始后该连接器已有更新的变更或 WS 推送，丢弃过期的 GET 响应。
        return connectorsRef.current[provider] ?? null;
      }
      if (res.ok && res.data) {
        setConnectors((prev) => ({ ...prev, [provider]: res.data! }));
        return res.data;
      }
      return null;
    },
    [service],
  );

  const loadAllConnectors = useCallback(
    async (mode: "cached" | "verify-active" = "cached") => {
      if (!service || !signedInRef.current) return;
      const epoch = accountEpochRef.current;
      const startVersions: Record<string, number> = { ...connectorVersionRef.current };
      const res = await service.listOAuthConnectors(mode === "verify-active");
      if (epoch !== accountEpochRef.current) return;
      if (!res.ok || !res.data) return;
      const validDescriptors = (
        Array.isArray(res.data.connectors) ? res.data.connectors : []
      ).filter((item): item is ConnectorDescriptor =>
        Boolean(
          item && isPlatformConnectorProvider(item.provider) && typeof item.title === "string",
        ),
      );
      setConnectorDescriptors(validDescriptors);
      setGatewayToolLabels(res.data.toolLabels ?? null);
      setGatewayQuickTemplates(
        Array.isArray(res.data.quickTemplates) ? res.data.quickTemplates : [],
      );
      setConnectors((prev) => {
        const next: Record<PlatformConnectorProvider, OAuthCLIConnectorState> = {};
        for (const desc of validDescriptors) {
          const currentVer = connectorVersionRef.current[desc.provider] ?? 0;
          const startVer = startVersions[desc.provider] ?? 0;
          if (currentVer !== startVer && prev[desc.provider]) {
            next[desc.provider] = prev[desc.provider]!;
          } else if (desc.state) {
            next[desc.provider] = desc.state;
          } else if (prev[desc.provider]) {
            next[desc.provider] = prev[desc.provider]!;
          } else {
            next[desc.provider] = createDefaultConnectorState(desc.provider, desc.authMode);
          }
        }
        return next;
      });
      const missingState = validDescriptors.filter((desc) => !desc.state);
      if (missingState.length > 0) {
        await Promise.all(
          missingState.map((desc) => {
            const st = connectorsRef.current[desc.provider]?.status;
            const shouldVerify =
              mode === "verify-active" && (st === "connected" || st === "pending_auth");
            return loadConnector(desc.provider, shouldVerify);
          }),
        );
      }
    },
    [loadConnector, service],
  );

  const loadAllBotsToolOps = useCallback(
    async (botList?: BotItem[]) => {
      if (!service || !signedInRef.current) return;
      const targets = botList ?? bots;
      if (targets.length === 0) return;
      await Promise.all(targets.map((b) => loadBotToolOps(b.id)));
    },
    [bots, loadBotToolOps, service],
  );

  const loadUserDevices = useCallback(async () => {
    if (!service || !signedInRef.current) return false;
    const epoch = accountEpochRef.current;
    setUserDevicesLoadState("loading");
    const res = await service.listUserDevices();
    if (epoch !== accountEpochRef.current) return false;
    if (res.ok && res.data) {
      setUserDevices(res.data.devices ?? []);
      setUserDevicesLoadState("ready");
      return true;
    }
    setUserDevicesLoadState("error");
    return false;
  }, [service]);

  const refreshStatus = useCallback(async () => {
    if (!service || !service.available()) return;
    setLoadingStatus(true);
    try {
      const st = await service.status();
      setGatewayStatus(st);
      if (st.signedIn && st.user) {
        const nextIdentity = `${st.gatewayUrl}::${st.user.id}::${st.authEpoch ?? 0}`;
        hostAuthEpochRef.current = st.authEpoch;
        if (lastAuthIdentityRef.current && lastAuthIdentityRef.current !== nextIdentity) {
          resetSignedInData();
        }
        lastAuthIdentityRef.current = nextIdentity;
        setUser(st.user);
        signedInRef.current = true;
        void refreshBots();
        void refreshMe();
        void loadAllConnectors("cached");
      } else {
        resetSignedInData();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause)); // raw-error-ok: 展示侧经 formatUserError/BotErrorCallout 格式化
    } finally {
      setStatusReady(true);
      setLoadingStatus(false);
    }
  }, [loadAllConnectors, refreshBots, refreshMe, resetSignedInData, service]);

  useEffect(() => {
    if (!active || !service || !service.available()) return;
    void refreshStatus();
  }, [active, refreshStatus, service]);

  // 订阅 Host 推送的实时事件（网关流状态、认证变化、Bot 消息与任务推送）
  useEffect(() => {
    if (!service) return;
    return service.onEvent((ev: BotEventNotification) => {
      switch (ev.kind) {
        case "configChanged": {
          const nextStatus = ev.status;
          hostAuthEpochRef.current = nextStatus.authEpoch;
          setGatewayStatus(nextStatus);
          setStatusReady(true);
          if (!nextStatus.signedIn || !nextStatus.user) {
            resetSignedInData();
          } else {
            const nextIdentity = `${nextStatus.gatewayUrl}::${nextStatus.user.id}::${nextStatus.authEpoch ?? 0}`;
            if (lastAuthIdentityRef.current && lastAuthIdentityRef.current !== nextIdentity) {
              resetSignedInData();
              lastAuthIdentityRef.current = nextIdentity;
              setUser(nextStatus.user);
              signedInRef.current = true;
              void refreshBots();
              void refreshMe();
              void loadAllConnectors("cached");
            }
          }
          return;
        }
        case "streamStateChanged":
          setGatewayStatus((prev) => (prev ? { ...prev, streamState: ev.state } : prev));
          if (ev.state.phase === "connected" && signedInRef.current) {
            // 重连或 Gateway 重启后服务端内存 botSeq 会归零，重置本地序列基线并补刷连接器状态以消除过期横幅。
            botSeqRef.current = {};
            void refreshBots();
            void loadAllConnectors("cached");
            const cur = selectedBotIdRef.current;
            if (cur) void syncBotChat(cur, { resetSeqBaseline: true });
          }
          return;
        case "authChanged":
          if (ev.authEpoch !== undefined) hostAuthEpochRef.current = ev.authEpoch;
          setGatewayStatus((prev) =>
            prev
              ? {
                  ...prev,
                  signedIn: ev.signedIn,
                  user: ev.user,
                  ...(ev.authEpoch !== undefined ? { authEpoch: ev.authEpoch } : {}),
                }
              : prev,
          );
          if (!ev.signedIn) {
            resetSignedInData();
            if (ev.reason === "sessionExpired") {
              setError("登录状态已失效，请重新登录账号。你的云端 Bot 数据完好无损。");
            }
          } else if (ev.user) {
            if (ev.reason === "profileUpdated") {
              setUser(ev.user);
            } else {
              // 另一端或当前端发生新登录/账号切换时重置旧账号状态，防止串号残留。
              const nextIdentity = `::${ev.user.id}::${ev.authEpoch ?? 0}`;
              if (!lastAuthIdentityRef.current.endsWith(nextIdentity)) {
                resetSignedInData();
                lastAuthIdentityRef.current = nextIdentity;
                setUser(ev.user);
                signedInRef.current = true;
                void refreshBots();
                void refreshMe();
                void loadAllConnectors("cached");
              } else {
                setUser(ev.user);
              }
            }
          }
          return;
        case "gatewayEvent": {
          const frame = ev.event;
          const botId = frame.botId ?? "";
          if (
            botId &&
            typeof frame.botSeq === "number" &&
            frame.botSeq > (botSeqRef.current[botId] ?? 0)
          ) {
            botSeqRef.current[botId] = frame.botSeq;
          }
          if (botId && isForegroundStreamEvent(frame.type)) {
            lastFgEventMsRef.current[botId] = Date.now();
          }
          switch (frame.type) {
            case "connected": {
              botSeqRef.current = {};
              break;
            }
            case "bot.created":
            case "bot.updated": {
              const item = frame.payload as BotItem | undefined;
              if (item?.id) upsertBot(item);
              break;
            }
            case "bot.deleted": {
              const p = frame.payload as { id?: string } | undefined;
              const delId = p?.id || botId;
              if (delId) {
                setBots((prev) => {
                  const next = prev.filter((b) => b.id !== delId);
                  if (selectedBotIdRef.current === delId) {
                    setSelectedBotId(next[0]?.id ?? null);
                  }
                  return next;
                });
              }
              break;
            }
            case "bot.activity": {
              const p = frame.payload as BotActivityState | undefined;
              if (botId && p) {
                timelineStore.setActivity(
                  botId,
                  p.active
                    ? {
                        active: true,
                        phase: p.phase || "thinking",
                        label: p.label || tRef.current("bots.stateExtra.processing"),
                        at: p.at || Date.now(),
                      }
                    : null,
                );
              }
              break;
            }
            case "computer.state": {
              const p = frame.payload as (Partial<BotItem> & { botId?: string }) | undefined;
              const targetId = p?.botId || botId;
              if (targetId && p) {
                setBots((prev) =>
                  prev.map((b) =>
                    b.id === targetId
                      ? {
                          ...b,
                          computerState: p.computerState ?? b.computerState,
                          computerStage: p.computerStage ?? b.computerStage,
                          computerDetail: p.computerDetail ?? b.computerDetail,
                          arenaProviderState: p.arenaProviderState ?? b.arenaProviderState,
                        }
                      : b,
                  ),
                );
              }
              break;
            }
            case "message.created": {
              const msg = frame.payload as BotMessage | undefined;
              if (msg?.botId) {
                mergeSingleMessage(msg.botId, msg);
                const pendingUnknown = unknownByBotRef.current[msg.botId];
                if (pendingUnknown && msg.clientMsgId === pendingUnknown.clientMsgId) {
                  delete reusableClientMsgIdRef.current[msg.botId];
                  setUnknownByBot((prev) => ({ ...prev, [msg.botId]: null }));
                  setLastConfirmedSubmission((prev) => ({
                    botId: msg.botId,
                    content: pendingUnknown.content,
                    seq: (prev?.seq ?? 0) + 1,
                  }));
                }
              }
              break;
            }
            case "message.delta": {
              const p = frame.payload as { messageId?: string; delta?: string } | undefined;
              if (!botId || !p?.delta) break;
              timelineStore.appendDelta(botId, p.messageId, p.delta);
              break;
            }
            case "message.step": {
              const p = frame.payload as { messageId?: string; steps?: StepSummary[] } | undefined;
              if (!botId || !p) break;
              timelineStore.setSteps(botId, p.messageId, p.steps ?? []);
              break;
            }
            case "message.completed": {
              const msg = frame.payload as BotMessage | undefined;
              if (msg?.botId) {
                if (isForegroundCompletionMessage(msg)) {
                  lastFgEventMsRef.current[msg.botId] = Date.now();
                  timelineStore.clearForeground(msg.botId);
                  setSendingByBot((prev) => ({ ...prev, [msg.botId]: false }));
                }
                mergeSingleMessage(msg.botId, msg);
                if (selectedBotIdRef.current === msg.botId && activeViewRef.current === "chat") {
                  void markRead(msg.botId);
                }
              }
              break;
            }
            case "prompt.updated": {
              const prm = frame.payload as BotPromptCard | undefined;
              if (prm?.botId) updatePromptInMessages(prm.botId, prm);
              break;
            }
            case "approval.created":
            case "approval.resolved": {
              const apr = frame.payload as BotApproval | undefined;
              if (apr?.botId) {
                updateApprovalInMessages(apr.botId, apr);
                void refreshBots();
              }
              break;
            }
            case "routine.updated": {
              const rt = frame.payload as BotRoutine | undefined;
              if (rt?.botId) {
                setRoutinesByBot((prev) => {
                  const list = [...(prev[rt.botId] ?? [])];
                  const idx = list.findIndex((r) => r.id === rt.id);
                  if (idx >= 0) list[idx] = rt;
                  else list.unshift(rt);
                  return { ...prev, [rt.botId]: list };
                });
              }
              break;
            }
            case "routine.deleted": {
              const p = frame.payload as { id?: string } | undefined;
              if (botId && p?.id) {
                setRoutinesByBot((prev) => ({
                  ...prev,
                  [botId]: (prev[botId] ?? []).filter((r) => r.id !== p.id),
                }));
              }
              break;
            }
            case "connector.updated": {
              const payload = frame.payload as Partial<OAuthCLIConnectorState> | undefined;
              if (
                payload &&
                isPlatformConnectorProvider(payload.provider) &&
                typeof payload.status === "string"
              ) {
                const provider = payload.provider;
                bumpConnectorVersion(provider);
                setConnectors((prev) => ({
                  ...prev,
                  [provider]: payload as OAuthCLIConnectorState,
                }));
              }
              break;
            }
            case "tool_ops.updated": {
              const payload = frame.payload as { botId?: string; provider?: string } | undefined;
              const targetId = payload?.botId || botId;
              if (targetId) void loadBotToolOps(targetId);
              break;
            }
            case "memory.updated":
            case "artifact.created":
              if (botId) void loadLibrary(botId);
              break;
            case "device.updated": {
              const dev = frame.payload as UserDevice | undefined;
              if (dev?.id) upsertDevice(dev);
              break;
            }
            case "device.revoked": {
              const p = frame.payload as { deviceId?: string } | undefined;
              if (p?.deviceId) removeDeviceLocal(p.deviceId);
              break;
            }
            case "device.job.updated": {
              const job = frame.payload as DeviceCodexJob | undefined;
              const target = job?.botId || botId;
              if (target && job?.id) upsertDeviceJob(target, job);
              break;
            }
            default:
              break;
          }
          return;
        }
        default: {
          const _exhaustive: never = ev;
          return _exhaustive;
        }
      }
    });
  }, [
    bumpConnectorVersion,
    loadAllConnectors,
    loadBotToolOps,
    loadLibrary,
    markRead,
    mergeSingleMessage,
    refreshBots,
    refreshMe,
    removeDeviceLocal,
    resetSignedInData,
    service,
    syncBotChat,
    timelineStore,
    updateApprovalInMessages,
    updatePromptInMessages,
    upsertBot,
    upsertDevice,
    upsertDeviceJob,
  ]);

  // 选中 Bot 时自动预热云端电脑、拉取对话与设备授权
  useEffect(() => {
    if (!active || !signedIn || !selectedBotId || !service) return;
    void service.prewarmBot(selectedBotId);
    void syncBotChat(selectedBotId);
    void loadBotDevices(selectedBotId);
    void loadBotDeviceJobs(selectedBotId);
  }, [active, loadBotDeviceJobs, loadBotDevices, selectedBotId, service, signedIn, syncBotChat]);

  // 活跃前台轮次 15 秒无事件看门狗：自动拉取最新消息防止漏帧
  useEffect(() => {
    if (!active || !signedIn || !selectedBotId) return;
    const timer = window.setInterval(() => {
      const id = selectedBotIdRef.current;
      if (!id || !signedInRef.current) return;
      const busy = Boolean(sendingByBot[id] || timelineStore.getSnapshot(id).activity?.active);
      if (!busy || inFlightSyncRef.current[id]) return;
      const lastMs = lastFgEventMsRef.current[id] ?? 0;
      if (Date.now() - lastMs >= 15_000) {
        lastFgEventMsRef.current[id] = Date.now();
        void syncBotChat(id);
      }
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [active, selectedBotId, sendingByBot, signedIn, syncBotChat, timelineStore]);

  // Inspector 切换 Tab 时按需刷新数据
  useEffect(() => {
    if (!active || !signedIn || !inspectorOpen || !selectedBotId) return;
    if (inspectorTab === "routines") {
      void loadRoutines(selectedBotId);
      void loadBotToolOps(selectedBotId);
    }
    if (inspectorTab === "library") void loadLibrary(selectedBotId);
    if (inspectorTab === "computer") {
      void loadComputer(selectedBotId);
      void loadBotDeviceJobs(selectedBotId);
    }
    if (inspectorTab === "overview") {
      void loadBotDevices(selectedBotId);
      void loadRoutines(selectedBotId);
      void loadAllConnectors("cached");
    }
  }, [
    active,
    inspectorOpen,
    inspectorTab,
    loadAllConnectors,
    loadBotDeviceJobs,
    loadBotDevices,
    loadBotToolOps,
    loadComputer,
    loadLibrary,
    loadRoutines,
    selectedBotId,
    signedIn,
  ]);

  // 优先调用用户级权威接口 listUserApprovals；若旧版 Gateway 暂未实现该路由（404/405/501），
  // 过渡：到 0.2.0 删 — 自动静默回退至按需扇出拉取待拍板 Bot 消息，且不触发 markRead。
  const refreshPendingApprovals = useCallback(
    async (force = false) => {
      if (!service || !signedInRef.current) return;
      const epoch = accountEpochRef.current;
      const hasPendingBots = bots.some((b) => b.pendingApprovalCount > 0);
      if (!force && !hasPendingBots) return;
      setHydratingApprovals(true);
      try {
        if (service.listUserApprovals && !userApprovalsUnsupportedRef.current) {
          const res = await service.listUserApprovals();
          if (epoch !== accountEpochRef.current) return;
          if (res.ok && res.data && Array.isArray(res.data.approvals)) {
            setUserApprovals(res.data.approvals);
            return;
          }
          if (res.status === 404 || res.status === 405 || res.status === 501) {
            userApprovalsUnsupportedRef.current = true;
          }
        }
        const targets = force
          ? bots.filter((b) => b.pendingApprovalCount > 0).map((b) => b.id)
          : findBotsNeedingApprovalHydration(bots, messagesByBot);
        if (targets.length === 0) return;
        await Promise.all(targets.map((botId) => syncBotChat(botId, { silent: true })));
      } finally {
        if (epoch === accountEpochRef.current) {
          setHydratingApprovals(false);
        }
      }
    },
    [bots, messagesByBot, service, syncBotChat],
  );

  useEffect(() => {
    if (!active || !signedIn) return;
    const targets = findBotsNeedingApprovalHydration(bots, messagesByBot);
    if (targets.length === 0) return;
    const key = `${accountEpochRef.current}:${targets.join(",")}:${bots
      .filter((b) => targets.includes(b.id))
      .map((b) => `${b.id}:${b.pendingApprovalCount}`)
      .join("|")}`;
    if (approvalHydratedKeyRef.current === key) return;
    approvalHydratedKeyRef.current = key;
    void refreshPendingApprovals(false);
  }, [active, bots, messagesByBot, refreshPendingApprovals, signedIn]);

  const selectBot = useCallback((botId: string) => {
    setSelectedBotId(botId);
    setActiveView("chat");
    setError(null);
  }, []);

  const openInspector = useCallback((tab: BotInspectorTab) => {
    setInspectorTab(tab);
    setInspectorOpen(true);
  }, []);

  const configureGateway = useCallback(
    async (params: ConfigureGatewayParams): Promise<boolean> => {
      if (!service) return false;
      setError(null);
      try {
        const res = await service.configureGateway(params);
        setGatewayStatus(res.status);
        if (!res.status.signedIn) resetSignedInData();
        return true;
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause)); // raw-error-ok: 展示侧经 formatUserError/BotErrorCallout 格式化
        return false;
      }
    },
    [resetSignedInData, service],
  );

  const probeGateway = useCallback(
    async (params?: { gatewayUrl?: string; apiToken?: string }): Promise<BotProbeResult | null> => {
      if (!service) return null;
      try {
        return await service.probe(params);
      } catch (cause) {
        return {
          ok: false,
          status: 0,
          latencyMs: 0,
          version: "",
          arenaEnabled: false,
          modelEnabled: false,
          mcpEnabled: false,
          pushEnabled: false,
          keepAliveMode: "",
          message: cause instanceof Error ? cause.message : String(cause), // raw-error-ok: 诊断态经 formatUserError 格式化展示
        };
      }
    },
    [service],
  );

  const checkUsername = useCallback(
    async (username: string): Promise<UsernameCheckResult | null> => {
      if (!service) return null;
      return service.checkUsername(username);
    },
    [service],
  );

  const completeAuth = useCallback(
    (res: AuthActionResult) => {
      if (res.ok && res.user) {
        const gwUrl = res.gatewayStatus?.gatewayUrl ?? "";
        const authEpoch = res.gatewayStatus?.authEpoch ?? 0;
        if (res.gatewayStatus?.authEpoch !== undefined) {
          hostAuthEpochRef.current = res.gatewayStatus.authEpoch;
        }
        const suffix = `::${res.user.id}::${authEpoch}`;
        const alreadyLoaded = lastAuthIdentityRef.current.endsWith(suffix);
        if (!alreadyLoaded) {
          resetSignedInData();
        }
        lastAuthIdentityRef.current = `${gwUrl}${suffix}`;
        setUser(res.user);
        setGatewayStatus(
          (prev) =>
            res.gatewayStatus ?? (prev ? { ...prev, signedIn: true, user: res.user! } : prev),
        );
        signedInRef.current = true;
        setError(null);
        setActiveView("chat");
        if (!alreadyLoaded) {
          void refreshBots();
          void refreshMe();
          void loadAllConnectors("cached");
        }
      }
    },
    [loadAllConnectors, refreshBots, refreshMe, resetSignedInData],
  );

  const login = useCallback(
    async (params: AuthCredentialsParams): Promise<AuthActionResult> => {
      if (!service) return { ok: false, status: 0, error: "Bot 服务暂不可用" };
      const res = await service.login({
        ...params,
        timezone: params.timezone ?? detectDeviceTimezone(),
        clientType: "desktop",
        deviceName: "AReaL GUI",
      });
      completeAuth(res);
      return res;
    },
    [completeAuth, service],
  );

  const register = useCallback(
    async (params: AuthCredentialsParams): Promise<AuthActionResult> => {
      if (!service) return { ok: false, status: 0, error: "Bot 服务暂不可用" };
      const res = await service.register({
        ...params,
        timezone: params.timezone ?? detectDeviceTimezone(),
        clientType: "desktop",
        deviceName: "AReaL GUI",
      });
      completeAuth(res);
      return res;
    },
    [completeAuth, service],
  );

  const logout = useCallback(async () => {
    if (!service) return;
    const res = await service.logout();
    resetSignedInData();
    if (res.status) setGatewayStatus(res.status);
    else setGatewayStatus((prev) => (prev ? { ...prev, signedIn: false, user: null } : prev));
    setActiveView("chat");
    setError(null);
  }, [resetSignedInData, service]);

  const updateProfile = useCallback(
    async (patch: {
      displayName?: string;
      avatarColor?: string;
      quietHoursStart?: string;
      quietHoursEnd?: string;
      timezone?: string;
    }) => {
      if (!service) return false;
      const res = await service.updateMe(patch);
      if (res.ok && res.data?.user) {
        setUser(res.data.user);
        setNotice("个人资料已更新");
        return true;
      }
      if (res.error) setError(res.error);
      return false;
    },
    [service],
  );

  const createBot = useCallback(
    async (params: CreateBotParams): Promise<BotItem | null> => {
      if (!service) return null;
      const hasInitialPrompt = Boolean(params.initialPrompt?.trim());
      const autoGreet = !hasInitialPrompt && params.autoGreet !== false;
      const res = await service.createBot({ ...params, autoGreet });
      if (!res.ok || !res.data?.bot) {
        setError(res.error || "创建 Bot 失败");
        return null;
      }
      const created = res.data.bot;
      upsertBot(created);
      if (res.data.message) {
        mergeSingleMessage(created.id, res.data.message);
      } else if (autoGreet) {
        timelineStore.setActivity(created.id, {
          active: true,
          phase: "initializing",
          label: tRef.current("bots.stateExtra.preparing"),
          at: Date.now(),
        });
      }
      setSelectedBotId(created.id);
      setActiveView("chat");
      return created;
    },
    [mergeSingleMessage, service, timelineStore, upsertBot],
  );

  const updateBot = useCallback(
    async (botId: string, patch: UpdateBotParams): Promise<BotItem | null> => {
      if (!service) return null;
      const res = await service.updateBot(botId, patch);
      if (res.ok && res.data?.bot) {
        upsertBot(res.data.bot);
        return res.data.bot;
      }
      if (res.error) setError(res.error);
      return null;
    },
    [service, upsertBot],
  );

  const deleteBot = useCallback(
    async (botId: string): Promise<boolean> => {
      if (!service) return false;
      const res = await service.deleteBot(botId);
      if (!res.ok) {
        setError(res.error || "删除 Bot 失败");
        return false;
      }
      setBots((prev) => {
        const next = prev.filter((b) => b.id !== botId);
        if (selectedBotIdRef.current === botId) {
          setSelectedBotId(next[0]?.id ?? null);
        }
        return next;
      });
      setInspectorOpen(false);
      return true;
    },
    [service],
  );

  const sendMessage = useCallback(
    async (botId: string, rawText: string): Promise<BotSendOutcome> => {
      if (!service) return "failed";
      const content = rawText.trim();
      if (!content) return "failed";
      // 未核对完成的未知提交期间阻止盲目新发，避免重复入队。
      const pendingUnknown = unknownByBotRef.current[botId];
      if (pendingUnknown && !pendingUnknown.verifiedAbsent) {
        return "unknown";
      }

      // 立即折叠待回答的问答卡，避免重复点击
      setMessagesByBot((prev) => {
        const list = prev[botId];
        if (!list) return prev;
        let changed = false;
        const next = list.map((m) => {
          if (m.prompt && m.prompt.status === "pending") {
            changed = true;
            return {
              ...m,
              prompt: { ...m.prompt, status: "dismissed" as const, answeredAt: Date.now() },
            };
          }
          return m;
        });
        return changed ? { ...prev, [botId]: next } : prev;
      });

      const epoch = accountEpochRef.current;
      const clientMsgId =
        reusableClientMsgIdRef.current[botId] ||
        `gui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      delete reusableClientMsgIdRef.current[botId];
      const commandId = crypto.randomUUID();

      // 在切换为 sending 状态前判定原操作是否为“运行中实时插话”，按 clientMsgId 持久到权威消息替换后。
      const botNow = botsRef.current.find((b) => b.id === botId);
      const liveSnap = timelineStore.getSnapshot(botId);
      const isLiveSteering = Boolean(
        sendingByBotRef.current[botId] ||
        botNow?.computerState === "working" ||
        liveSnap.activity?.active ||
        liveSnap.streaming,
      );
      if (isLiveSteering) {
        setSteeredClientMsgIds((prev) => {
          const next = new Set(prev);
          next.add(clientMsgId);
          return next;
        });
      }

      mergeSingleMessage(botId, {
        id: clientMsgId,
        botId,
        role: "user",
        kind: "chat",
        content,
        clientMsgId,
        createdAt: Date.now(),
        localPending: true,
      });
      lastFgEventMsRef.current[botId] = Date.now();
      setSendingByBot((prev) => ({ ...prev, [botId]: true }));
      timelineStore.setActivity(botId, {
        active: true,
        phase: "thinking",
        label: tRef.current("bots.stateExtra.thinking"),
        at: Date.now(),
      });

      let res: Awaited<ReturnType<BotServices["sendMessage"]>>;
      try {
        res = await service.sendMessage(botId, content, clientMsgId, commandId);
      } catch {
        if (epoch !== accountEpochRef.current) return "unknown";
        setSendingByBot((prev) => ({ ...prev, [botId]: false }));
        timelineStore.setActivity(botId, null);
        setUnknownByBot((prev) => ({
          ...prev,
          [botId]: {
            clientMsgId,
            commandId,
            content,
            verifiedAbsent: false,
            notice:
              "本地服务通信中断，尚不确定消息是否送达。请先点击「刷新最新消息」核对，避免重复发送。",
          },
        }));
        return "unknown";
      }

      if (epoch !== accountEpochRef.current) return res.ok ? "sent" : "failed";

      if (res.submissionUnknown) {
        setSendingByBot((prev) => ({ ...prev, [botId]: false }));
        timelineStore.setActivity(botId, null);
        setUnknownByBot((prev) => ({
          ...prev,
          [botId]: {
            clientMsgId,
            commandId,
            content,
            verifiedAbsent: false,
            notice: "网络中断，尚不确定消息是否送达。请先点击「刷新最新消息」核对，避免重复发送。",
          },
        }));
        return "unknown";
      }
      if (!res.ok) {
        setMessagesByBot((prev) => ({
          ...prev,
          [botId]: (prev[botId] ?? []).filter((m) => m.clientMsgId !== clientMsgId),
        }));
        if (isLiveSteering) {
          setSteeredClientMsgIds((prev) => {
            if (!prev.has(clientMsgId)) return prev;
            const next = new Set(prev);
            next.delete(clientMsgId);
            return next;
          });
        }
        setSendingByBot((prev) => ({ ...prev, [botId]: false }));
        timelineStore.setActivity(botId, null);
        setError(res.error || "发送失败");
        return "failed";
      }
      setUnknownByBot((prev) => (prev[botId] ? { ...prev, [botId]: null } : prev));
      if (res.data?.message) mergeSingleMessage(botId, res.data.message);
      if (res.data?.bot) upsertBot(res.data.bot);
      return "sent";
    },
    [mergeSingleMessage, service, timelineStore, upsertBot],
  );

  const recoverUnknownSubmission = useCallback((botId: string): string | null => {
    const pending = unknownByBotRef.current[botId];
    if (!pending) return null;
    // 复用原 clientMsgId：若远端稍后恰好落库，Gateway 侧仍可按 clientMsgId 幂等去重。
    reusableClientMsgIdRef.current[botId] = pending.clientMsgId;
    setMessagesByBot((prev) => ({
      ...prev,
      [botId]: (prev[botId] ?? []).filter(
        (m) => !(m.localPending && m.clientMsgId === pending.clientMsgId),
      ),
    }));
    setUnknownByBot((prev) => ({ ...prev, [botId]: null }));
    return pending.content;
  }, []);

  const dismissUnknownSubmission = useCallback((botId: string) => {
    const pending = unknownByBotRef.current[botId];
    if (!pending) return;
    delete reusableClientMsgIdRef.current[botId];
    setMessagesByBot((prev) => ({
      ...prev,
      [botId]: (prev[botId] ?? []).filter(
        (m) => !(m.localPending && m.clientMsgId === pending.clientMsgId),
      ),
    }));
    setUnknownByBot((prev) => ({ ...prev, [botId]: null }));
  }, []);

  const interruptBot = useCallback(
    async (botId: string) => {
      if (!service) return;
      await service.interruptBot(botId);
      setSendingByBot((prev) => ({ ...prev, [botId]: false }));
      timelineStore.clearForeground(botId);
    },
    [service, timelineStore],
  );

  const uploadAttachment = useCallback(
    async (botId: string, params: UploadAttachmentParams): Promise<boolean> => {
      if (!service) return false;
      const epoch = accountEpochRef.current;
      setSendingByBot((prev) => ({ ...prev, [botId]: true }));
      timelineStore.setActivity(botId, {
        active: true,
        phase: "reading",
        label: tRef.current("bots.stateExtra.readingUpload"),
        at: Date.now(),
      });
      const res = await service.uploadAttachment(botId, params);
      if (epoch !== accountEpochRef.current) return false;
      if (!res.ok) {
        setSendingByBot((prev) => ({ ...prev, [botId]: false }));
        timelineStore.setActivity(botId, null);
        setError(res.error || "上传资料失败");
        return false;
      }
      if (res.data?.message) mergeSingleMessage(botId, res.data.message);
      return true;
    },
    [mergeSingleMessage, service, timelineStore],
  );

  const resolveApproval = useCallback(
    async (
      botId: string,
      approvalId: string,
      decision: "approved" | "rejected",
      note?: string,
      scope: ApprovalScope = "once",
      editedAction?: string,
    ) => {
      if (!service || resolvingApprovalRef.current[approvalId]) return;
      const epoch = accountEpochRef.current;
      resolvingApprovalRef.current[approvalId] = true;
      setResolvingApproval((prev) => ({ ...prev, [approvalId]: true }));
      try {
        const res = await service.resolveApproval(botId, approvalId, {
          decision,
          scope,
          note,
          editedAction,
        });
        if (epoch !== accountEpochRef.current) return;
        if (res.ok && res.data?.approval) {
          updateApprovalInMessages(botId, res.data.approval);
          setBots((prev) =>
            prev.map((b) =>
              b.id === botId && b.pendingApprovalCount > 0
                ? { ...b, pendingApprovalCount: Math.max(0, b.pendingApprovalCount - 1) }
                : b,
            ),
          );
          void refreshBots();
        } else if (res.submissionUnknown) {
          setError("网络中断，尚不确定审批结果是否生效。请刷新消息确认后再决定是否重试。");
        } else if (res.error) {
          setError(res.error);
        }
      } finally {
        delete resolvingApprovalRef.current[approvalId];
        if (epoch === accountEpochRef.current) {
          setResolvingApproval((prev) => ({ ...prev, [approvalId]: false }));
        }
      }
    },
    [refreshBots, service, updateApprovalInMessages],
  );

  const answerPrompt = useCallback(
    async (
      botId: string,
      promptId: string,
      opts: {
        status?: "answered" | "dismissed";
        selectedKey?: string;
        selectedLabel?: string;
        customText?: string;
      },
    ): Promise<boolean> => {
      if (!service) return false;
      const status =
        opts.status ??
        (opts.selectedKey || opts.selectedLabel || opts.customText ? "answered" : "dismissed");
      setAnsweringPrompt((prev) => ({ ...prev, [promptId]: true }));
      const prevMsg = (messagesByBot[botId] ?? []).find((m) => m.prompt?.id === promptId);
      const prevPrompt = prevMsg?.prompt ?? null;
      if (prevPrompt) {
        updatePromptInMessages(botId, {
          ...prevPrompt,
          status,
          selectedKey: opts.selectedKey ?? prevPrompt.selectedKey,
          selectedLabel: opts.selectedLabel ?? prevPrompt.selectedLabel,
          customText: opts.customText ?? prevPrompt.customText,
          answeredAt: Date.now(),
        });
      }
      if (status === "answered") {
        setSendingByBot((prev) => ({ ...prev, [botId]: true }));
        timelineStore.setActivity(botId, {
          active: true,
          phase: "thinking",
          label: tRef.current("bots.stateExtra.thinking"),
          at: Date.now(),
        });
      }
      const res = await service.resolvePrompt(botId, promptId, {
        status,
        selectedKey: opts.selectedKey,
        selectedLabel: opts.selectedLabel,
        customText: opts.customText,
      });
      setAnsweringPrompt((prev) => ({ ...prev, [promptId]: false }));
      if (!res.ok) {
        if (prevPrompt) updatePromptInMessages(botId, prevPrompt);
        if (status === "answered") {
          setSendingByBot((prev) => ({ ...prev, [botId]: false }));
          timelineStore.setActivity(botId, null);
        }
        setError(res.error || "提交选择失败");
        return false;
      }
      if (res.data?.prompt) updatePromptInMessages(botId, res.data.prompt);
      return true;
    },
    [messagesByBot, service, timelineStore, updatePromptInMessages],
  );

  const toggleRoutine = useCallback(
    async (botId: string, routine: BotRoutine) => {
      if (!service) return;
      const res =
        routine.status === "paused"
          ? await service.resumeRoutine(botId, routine.id)
          : await service.pauseRoutine(botId, routine.id);
      if (res.ok && res.data?.routine) {
        const updated = res.data.routine;
        setRoutinesByBot((prev) => ({
          ...prev,
          [botId]: (prev[botId] ?? []).map((r) => (r.id === routine.id ? updated : r)),
        }));
        void refreshBots();
      }
    },
    [refreshBots, service],
  );

  const runRoutineNow = useCallback(
    async (botId: string, routineId: string) => {
      if (!service) return;
      await service.runRoutineNow(botId, routineId);
      void loadRoutines(botId);
    },
    [loadRoutines, service],
  );

  const deleteRoutine = useCallback(
    async (botId: string, routineId: string) => {
      if (!service) return;
      const res = await service.deleteRoutine(botId, routineId);
      if (res.ok) {
        setRoutinesByBot((prev) => ({
          ...prev,
          [botId]: (prev[botId] ?? []).filter((r) => r.id !== routineId),
        }));
        void refreshBots();
      }
    },
    [refreshBots, service],
  );

  const checkWatchNow = useCallback(
    async (
      botId: string,
      watchId: string,
    ): Promise<{ ok: boolean; foundActivity: boolean; message: string }> => {
      if (!service) return { ok: false, foundActivity: false, message: "" };
      const epoch = accountEpochRef.current;
      const startVer = toolOpsVersionRef.current[botId] ?? 0;
      const res = await service.checkBotAsyncWatchNow(botId, watchId);
      if (epoch !== accountEpochRef.current) {
        return { ok: false, foundActivity: false, message: "" };
      }
      if (res.ok && res.data) {
        if (res.data.watch) {
          const updatedWatch = res.data.watch;
          setToolOpsByBot((prev) => {
            const cur = prev[botId] ?? { watches: [], ops: [] };
            const existing = cur.watches.find((w) => w.id === updatedWatch.id);
            const merged = mergeWatchEntry(existing, updatedWatch);
            const nextWatches = [merged, ...cur.watches.filter((w) => w.id !== merged.id)];
            return { ...prev, [botId]: { ...cur, watches: nextWatches } };
          });
        }
        if ((toolOpsVersionRef.current[botId] ?? 0) !== startVer) {
          void loadBotToolOps(botId, false);
        }
        return {
          ok: true,
          foundActivity: Boolean(res.data.foundActivity),
          message: res.data.message || "已检查最新状态",
        };
      }
      return {
        ok: false,
        foundActivity: false,
        message: res.error || "检查失败，请稍后重试",
      };
    },
    [loadBotToolOps, service],
  );

  const stopWatch = useCallback(
    async (
      botId: string,
      watchId: string,
    ): Promise<{ ok: boolean; error?: string; submissionUnknown?: boolean }> => {
      if (!service) return { ok: false, error: "Bot 服务暂不可用" };
      const epoch = accountEpochRef.current;
      bumpToolOpsVersion(botId);
      const res = await service.stopBotAsyncWatch(botId, watchId);
      if (epoch !== accountEpochRef.current) return { ok: false };
      if (res.ok) {
        bumpToolOpsVersion(botId);
        const authoritative = res.data?.watch;
        setToolOpsByBot((prev) => {
          const cur = prev[botId] ?? { watches: [], ops: [] };
          const existing = cur.watches.find((w) => w.id === watchId);
          const nextWatch: BotAsyncWatch | null = authoritative
            ? mergeWatchEntry(existing, authoritative)
            : existing
              ? {
                  ...existing,
                  active: false,
                  lastStatus: "closed",
                  revision: typeof existing.revision === "number" ? existing.revision + 1 : 1,
                  updatedAt: Math.max(existing.updatedAt, Date.now()),
                }
              : null;
          if (!nextWatch) return prev;
          const hasExisting = cur.watches.some((w) => w.id === watchId);
          return {
            ...prev,
            [botId]: {
              ...cur,
              watches: hasExisting
                ? cur.watches.map((w) => (w.id === watchId ? nextWatch : w))
                : [nextWatch, ...cur.watches],
            },
          };
        });
        return { ok: true };
      }
      if (res.submissionUnknown) {
        void loadBotToolOps(botId, false);
        return {
          ok: false,
          submissionUnknown: true,
          error: "网络中断，尚不确定是否已停止，正在刷新最新状态。",
        };
      }
      return {
        ok: false,
        error: res.error || "停止关注失败，请稍后重试",
      };
    },
    [bumpToolOpsVersion, loadBotToolOps, service],
  );

  const forgetMemory = useCallback(
    async (botId: string, memoryId: string) => {
      if (!service) return;
      const res = await service.deleteMemory(botId, memoryId);
      if (res.ok) void loadLibrary(botId);
    },
    [loadLibrary, service],
  );

  const loadArtifact = useCallback(
    async (botId: string, artifactId: string): Promise<BotArtifact | null> => {
      if (!service) return null;
      const res = await service.getArtifact(botId, artifactId);
      return res.ok && res.data?.artifact ? res.data.artifact : null;
    },
    [service],
  );

  const wakeComputer = useCallback(
    async (botId: string) => {
      if (!service) return;
      const res = await service.wakeComputer(botId);
      if (res.ok && res.data?.bot) {
        upsertBot(res.data.bot);
        void loadComputer(botId);
      }
    },
    [loadComputer, service, upsertBot],
  );

  const sleepComputer = useCallback(
    async (botId: string) => {
      if (!service) return;
      const res = await service.sleepComputer(botId);
      if (res.ok && res.data?.bot) {
        upsertBot(res.data.bot);
        void loadComputer(botId);
      }
    },
    [loadComputer, service, upsertBot],
  );

  const startConnectorConnect = useCallback(
    async (
      provider: PlatformConnectorProvider,
    ): Promise<{
      ok: boolean;
      error: string;
      data?: OAuthCLIConnectorState;
      submissionUnknown?: boolean;
    }> => {
      if (!service) return { ok: false, error: "Bot 服务暂不可用" };
      const epoch = accountEpochRef.current;
      const expectedAuthEpoch = hostAuthEpochRef.current;
      const mutVer = bumpConnectorVersion(provider);
      const res = await service.startOAuthConnector(provider, expectedAuthEpoch);
      if (epoch !== accountEpochRef.current) return { ok: false, error: "" };
      if (res.code === "auth_epoch_mismatch") {
        void refreshStatus();
        return { ok: false, error: res.error || "账号状态已变化，请确认当前账号后重试" };
      }
      if (res.ok && res.data) {
        if ((connectorVersionRef.current[provider] ?? 0) === mutVer) {
          bumpConnectorVersion(provider);
          setConnectors((prev) => ({ ...prev, [provider]: res.data! }));
        } else {
          // 变更期间收到并发事件：重新拉取一次当前权威状态，避免乱序覆盖。
          void loadConnector(provider, false);
        }
        return { ok: true, error: "", data: res.data };
      }
      const errMsg = res.submissionUnknown
        ? "网络中断，尚不确定授权请求是否完成，请稍后检查连接状态。"
        : res.error || "发起授权连接失败，请稍后重试";
      if ((connectorVersionRef.current[provider] ?? 0) === mutVer) {
        setConnectors((prev) => ({
          ...prev,
          [provider]: { ...prev[provider], lastError: errMsg },
        }));
      }
      return { ok: false, error: errMsg, submissionUnknown: res.submissionUnknown };
    },
    [bumpConnectorVersion, loadConnector, refreshStatus, service],
  );

  const connectConnectorWithToken = useCallback(
    async (
      provider: PlatformConnectorProvider,
      tokenValue: string,
    ): Promise<{
      ok: boolean;
      error: string;
      data?: OAuthCLIConnectorState;
      submissionUnknown?: boolean;
    }> => {
      if (!service) return { ok: false, error: "Bot 服务暂不可用" };
      const trimmed = tokenValue.trim();
      if (!trimmed) return { ok: false, error: "请先粘贴访问令牌（PAT）" };
      const epoch = accountEpochRef.current;
      const expectedAuthEpoch = hostAuthEpochRef.current;
      const mutVer = bumpConnectorVersion(provider);
      const res = await service.connectOAuthConnectorWithToken(
        provider,
        trimmed,
        expectedAuthEpoch,
      );
      if (epoch !== accountEpochRef.current) return { ok: false, error: "" };
      if (res.code === "auth_epoch_mismatch") {
        void refreshStatus();
        return { ok: false, error: res.error || "账号状态已变化，请确认当前账号后重试" };
      }
      if (res.ok && res.data) {
        if ((connectorVersionRef.current[provider] ?? 0) === mutVer) {
          bumpConnectorVersion(provider);
          setConnectors((prev) => ({ ...prev, [provider]: res.data! }));
        } else {
          void loadConnector(provider, false);
        }
        return { ok: true, error: "", data: res.data };
      }
      // 纵深防御：即使上游或传输错误包含提交的令牌明文，也绝不进入状态或技术详情。
      const rawError = res.error ?? "";
      const safeError =
        trimmed.length >= 4 && rawError.includes(trimmed)
          ? "访问令牌验证失败，请确认令牌有效且具备对应权限"
          : rawError;
      const errMsg = res.submissionUnknown
        ? "网络中断，尚不确定令牌是否已保存，请点击“检查状态”确认后再决定是否重试。"
        : safeError || "令牌验证失败，请确认令牌有效且未过期";
      if ((connectorVersionRef.current[provider] ?? 0) === mutVer) {
        setConnectors((prev) => ({
          ...prev,
          [provider]: { ...prev[provider], lastError: errMsg },
        }));
      }
      return { ok: false, error: errMsg, submissionUnknown: res.submissionUnknown };
    },
    [bumpConnectorVersion, loadConnector, refreshStatus, service],
  );

  const updateConnectorScopes = useCallback(
    async (provider: PlatformConnectorProvider, scopes: string[]): Promise<boolean> => {
      if (!service) return false;
      const epoch = accountEpochRef.current;
      const expectedAuthEpoch = hostAuthEpochRef.current;
      const mutVer = bumpConnectorVersion(provider);
      const res = await service.updateOAuthConnectorScopes(provider, scopes, expectedAuthEpoch);
      if (epoch !== accountEpochRef.current) return false;
      if (res.code === "auth_epoch_mismatch") {
        void refreshStatus();
        return false;
      }
      if (res.ok && res.data) {
        if ((connectorVersionRef.current[provider] ?? 0) === mutVer) {
          bumpConnectorVersion(provider);
          setConnectors((prev) => ({ ...prev, [provider]: res.data! }));
        } else {
          void loadConnector(provider, false);
        }
        return true;
      }
      return false;
    },
    [bumpConnectorVersion, loadConnector, refreshStatus, service],
  );

  const disconnectConnector = useCallback(
    async (
      provider: PlatformConnectorProvider,
    ): Promise<{ ok: boolean; error: string; submissionUnknown?: boolean }> => {
      if (!service) return { ok: false, error: "Bot 服务暂不可用" };
      const epoch = accountEpochRef.current;
      const expectedAuthEpoch = hostAuthEpochRef.current;
      const mutVer = bumpConnectorVersion(provider);
      const res = await service.disconnectOAuthConnector(provider, expectedAuthEpoch);
      if (epoch !== accountEpochRef.current) return { ok: false, error: "" };
      if (res.code === "auth_epoch_mismatch") {
        void refreshStatus();
        return { ok: false, error: res.error || "账号状态已变化，请确认当前账号后重试" };
      }
      if (res.ok) {
        if ((connectorVersionRef.current[provider] ?? 0) === mutVer) {
          bumpConnectorVersion(provider);
          setConnectors((prev) => ({
            ...prev,
            [provider]: res.data ?? {
              ...createDefaultConnectorState(provider, prev[provider]?.authMode),
              available: prev[provider]?.available ?? true,
            },
          }));
        } else {
          void loadConnector(provider, false);
        }
        return { ok: true, error: "" };
      }
      const errMsg = res.submissionUnknown
        ? "网络中断，尚不确定是否已断开连接，请刷新状态确认。"
        : res.error || "断开连接失败，请稍后重试";
      return { ok: false, error: errMsg, submissionUnknown: res.submissionUnknown };
    },
    [bumpConnectorVersion, loadConnector, refreshStatus, service],
  );

  const startAppPairing = useCallback(async () => {
    if (!service) return null;
    const res = await service.startAppPairing();
    if (res.ok && res.data) {
      setAppPairing(res.data);
      return res.data;
    }
    setError(res.error || "生成配对命令失败");
    return null;
  }, [service]);

  const lookupDevicePairing = useCallback(
    async (
      code: string,
    ): Promise<{ ok: boolean; preview?: DevicePairingPreview; error?: string }> => {
      if (!service) return { ok: false, error: "Bot 服务不可用" };
      const res = await service.lookupDevicePairing(code);
      if (res.ok && res.data?.pairing) return { ok: true, preview: res.data.pairing };
      return { ok: false, error: res.error || "配对码无效或已过期" };
    },
    [service],
  );

  const confirmDevicePairing = useCallback(
    async (
      code: string,
      deviceName?: string,
    ): Promise<{ ok: boolean; deviceName?: string; error?: string }> => {
      if (!service) return { ok: false, error: "Bot 服务不可用" };
      const res = await service.confirmDevicePairing(code, deviceName);
      if (res.ok) {
        window.setTimeout(() => void loadUserDevices(), 1500);
        return { ok: true, deviceName: res.data?.pairing?.deviceName };
      }
      return { ok: false, error: res.error || "确认配对失败" };
    },
    [loadUserDevices, service],
  );

  const revokeDevice = useCallback(
    async (deviceId: string) => {
      if (!service) return false;
      const res = await service.revokeDevice(deviceId);
      if (res.ok) {
        removeDeviceLocal(deviceId);
        return true;
      }
      setError(res.error || "解绑电脑失败");
      return false;
    },
    [removeDeviceLocal, service],
  );

  const grantBotDeviceDetailed = useCallback(
    async (
      botId: string,
      deviceId: string,
      sandboxMode: DeviceSandboxMode = "workspace-write",
      defaultProject = "",
    ): Promise<{ ok: boolean; unknown?: boolean; error?: string }> => {
      if (!service) return { ok: false, error: "Bot 服务不可用" };
      const res = await service.grantBotDevice(botId, deviceId, sandboxMode, defaultProject);
      if (res.ok) {
        await loadBotDevices(botId);
        return { ok: true };
      }
      return {
        ok: false,
        unknown: Boolean(res.submissionUnknown),
        error: res.error,
      };
    },
    [loadBotDevices, service],
  );

  const grantBotDevice = useCallback(
    async (
      botId: string,
      deviceId: string,
      sandboxMode: DeviceSandboxMode = "workspace-write",
      defaultProject = "",
    ) => {
      const res = await grantBotDeviceDetailed(botId, deviceId, sandboxMode, defaultProject);
      return res.ok;
    },
    [grantBotDeviceDetailed],
  );

  const revokeBotDevice = useCallback(
    async (botId: string, deviceId: string) => {
      if (!service) return false;
      const res = await service.revokeBotDevice(botId, deviceId);
      if (res.ok) {
        await loadBotDevices(botId);
        return true;
      }
      return false;
    },
    [loadBotDevices, service],
  );

  const stopBotDeviceJob = useCallback(
    async (botId: string, jobId: string) => {
      if (!service) return false;
      const res = await service.stopBotDeviceJob(botId, jobId);
      if (res.ok && res.data?.job) {
        upsertDeviceJob(botId, res.data.job);
        return true;
      }
      return false;
    },
    [service, upsertDeviceJob],
  );

  const reconnectStream = useCallback(async () => {
    if (!service) return;
    await service.reconnectStream();
  }, [service]);

  const quickTemplates = useMemo(() => {
    const knownProviders = new Set(connectorDescriptors.map((d) => d.provider));
    const filteredGateway = gatewayQuickTemplates.filter(
      (tpl) => !tpl.requiresConnector || knownProviders.has(tpl.requiresConnector),
    );
    const seen = new Set(filteredGateway.map((tpl) => tpl.key));
    return [
      ...filteredGateway,
      ...getQuickBotTemplates(tRef.current).filter((tpl) => !seen.has(tpl.key)),
    ];
  }, [connectorDescriptors, gatewayQuickTemplates, locale]);

  const activeWatchesByBot = useMemo(() => {
    const out: Record<string, BotAsyncWatch[]> = {};
    for (const [botId, summary] of Object.entries(toolOpsByBot)) {
      const activeList = (summary.watches ?? []).filter((w) => w.active);
      if (activeList.length > 0) out[botId] = activeList;
    }
    return out;
  }, [toolOpsByBot]);

  const threadsByBot = useMemo(() => {
    const out: Record<string, BotExternalThread[]> = {};
    // 外部协同跟进条从完整监听快照派生：保留活跃单聊/群聊监听，以及网关标为非活跃但仍待用户处理的 replied / escalated 线程。
    for (const [botId, summary] of Object.entries(toolOpsByBot)) {
      const extThreads = (summary.watches ?? [])
        .filter((w) => isExternalThreadWatch(w, connectorDescriptors))
        .map(asyncWatchToExternalThread)
        .filter((t) => t.status !== "closed");
      if (extThreads.length > 0) out[botId] = extThreads;
    }
    return out;
  }, [connectorDescriptors, toolOpsByBot]);

  const selectedBot = useMemo(
    () => bots.find((b) => b.id === selectedBotId) ?? null,
    [bots, selectedBotId],
  );

  const pendingApprovals = useMemo(
    () => collectPendingApprovals(bots, messagesByBot, userApprovals),
    [bots, messagesByBot, userApprovals],
  );

  const totalPendingApprovals = useMemo(
    () => countGlobalPendingApprovals(bots, pendingApprovals),
    [bots, pendingApprovals],
  );

  return {
    available: Boolean(service?.available()),
    gatewayStatus,
    statusReady,
    loadingStatus,
    signedIn,
    user,
    identities,
    activeSessions,
    bots,
    botsReady,
    loadingBots,
    selectedBot,
    selectedBotId,
    activeView,
    setActiveView,
    inspectorOpen,
    setInspectorOpen,
    inspectorTab,
    setInspectorTab,
    openInspector,
    error,
    clearError: () => setError(null),
    notice,
    clearNotice: () => setNotice(null),

    pendingApprovals,
    totalPendingApprovals,
    hydratingApprovals,
    refreshPendingApprovals,

    messagesByBot,
    steeredClientMsgIds,
    timelineStore,
    sendingByBot,
    reconcilingByBot,
    unknownByBot,
    lastConfirmedSubmission,
    routinesByBot,
    toolOpsByBot,
    activeWatchesByBot,
    threadsByBot,
    libraryByBot,
    computerByBot,
    resolvingApproval,
    answeringPrompt,

    connectorDescriptors,
    connectors,
    quickTemplates,
    userDevices,
    userDevicesLoadState,
    botDevicesByBot,
    deviceJobsByBot,
    appPairing,

    refreshStatus,
    configureGateway,
    probeGateway,
    checkUsername,
    login,
    register,
    logout,
    updateProfile,
    reconnectStream,

    refreshBots,
    selectBot,
    syncBotChat,
    createBot,
    updateBot,
    deleteBot,
    sendMessage,
    recoverUnknownSubmission,
    dismissUnknownSubmission,
    interruptBot,
    uploadAttachment,
    resolveApproval,
    answerPrompt,

    loadRoutines,
    toggleRoutine,
    runRoutineNow,
    deleteRoutine,
    loadBotToolOps,
    loadAllBotsToolOps,
    checkWatchNow,
    stopWatch,
    loadLibrary,
    forgetMemory,
    loadArtifact,
    loadComputer,
    wakeComputer,
    sleepComputer,

    loadConnector,
    loadAllConnectors,
    startConnectorConnect,
    connectConnectorWithToken,
    updateConnectorScopes,
    disconnectConnector,
    loadUserDevices,
    startAppPairing,
    lookupDevicePairing,
    confirmDevicePairing,
    revokeDevice,
    loadBotDevices,
    grantBotDevice,
    grantBotDeviceDetailed,
    revokeBotDevice,
    stopBotDeviceJob,
  };
}

export type BotsWorkspaceModel = ReturnType<typeof useBotsWorkspace>;
