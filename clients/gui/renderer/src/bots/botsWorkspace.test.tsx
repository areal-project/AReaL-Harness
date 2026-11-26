import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createIntl, createIntlCache, IntlProvider } from "react-intl";
import { describe, expect, it, vi } from "vite-plus/test";
import { catalogs } from "../i18n/messages.js";
import {
  collectPendingApprovals,
  countGlobalPendingApprovals,
  filterApprovalInboxItems,
  findBotsNeedingApprovalHydration,
  partitionBotRoster,
} from "./botApprovalStore.js";
import { createBotTimelineStore } from "./botTimelineStore.js";
import {
  classifyApprovalCard,
  foldMessageText,
  formatSubmittedCardFields,
  isForegroundCompletionMessage,
  mergeMessageSnapshots,
} from "./botReconcile.js";
import {
  resolveDingTalkAuthUrls,
  type BotItem,
  type BotMessage,
  type BotRoutine,
  type SurfaceCard,
} from "./botTypes.js";
import { BotApprovalInbox } from "./BotApprovalInbox.js";
import { BotAuthGate } from "./BotAuthGate.js";
import { BotComposer } from "./BotComposer.js";
import { BotMessages } from "./BotMessages.js";
import { BotProgressStrip } from "./BotProgressStrip.js";
import { BotInspectorPane } from "./BotInspectorPane.js";
import { BotServicesView } from "./BotServicesView.js";
import { BotSidebar } from "./BotSidebar.js";
import { BotsWorkspace } from "./BotsWorkspace.js";
import type { BotServices } from "../host-bots.js";
import type { BotsWorkspaceModel } from "./useBotsWorkspace.js";

const testIntl = createIntl({ locale: "zh-CN", messages: catalogs["zh-CN"] }, createIntlCache());

vi.mock("../settings/applicationPreferences.js", () => ({
  useApplicationPreferences: () => ({ locale: "zh-CN", reducedMotion: false }),
}));

vi.mock("../i18n/IntlProvider.js", () => ({
  useI18n: () => ({
    intl: testIntl,
    locale: "zh-CN",
    t: (id: string, values?: Record<string, string | number>) =>
      testIntl.formatMessage({ id }, values),
  }),
}));

function renderZh(node: ReactNode): string {
  return renderToStaticMarkup(
    createElement(IntlProvider, { locale: "zh-CN", messages: catalogs["zh-CN"] }, node),
  );
}

function sampleBot(overrides: Partial<BotItem> = {}): BotItem {
  return {
    id: "bot_research",
    name: "深度调研助手",
    avatarShape: "cloud",
    avatarColor: "#FF6B1A",
    tagline: "后台调研并产出结构化简报",
    workspace: "bot-research",
    computerState: "ready",
    computerStage: "",
    computerDetail: "",
    arenaProviderState: "ready",
    notificationsEnabled: true,
    keepAlive: true,
    lastPreview: "已完成首轮调研",
    unreadCount: 0,
    activeRoutineCount: 1,
    pendingApprovalCount: 1,
    createdAt: 1700000000000,
    updatedAt: 1700000100000,
    ...overrides,
  };
}

function stubModel(overrides: Partial<BotsWorkspaceModel> = {}): BotsWorkspaceModel {
  return {
    available: true,
    gatewayStatus: {
      gatewayUrl: "https://pa.example.com",
      gatewayUrlSource: "saved",
      hasApiToken: false,
      signedIn: true,
      user: {
        id: "u_1",
        username: "zc",
        displayName: "程毅",
        avatarColor: "#FF6B1A",
        status: "active",
      },
      streamState: { phase: "connected", error: "" },
    },
    loadingStatus: false,
    statusReady: true,
    signedIn: true,
    user: {
      id: "u_1",
      username: "zc",
      displayName: "程毅",
      avatarColor: "#FF6B1A",
      status: "active",
    },
    identities: [],
    activeSessions: 2,
    bots: [sampleBot()],
    botsReady: true,
    loadingBots: false,
    selectedBot: sampleBot(),
    selectedBotId: "bot_research",
    activeView: "chat",
    setActiveView: vi.fn(),
    inspectorOpen: true,
    setInspectorOpen: vi.fn(),
    inspectorTab: "overview",
    setInspectorTab: vi.fn(),
    openInspector: vi.fn(),
    error: null,
    clearError: vi.fn(),
    notice: null,
    clearNotice: vi.fn(),
    pendingApprovals: [],
    totalPendingApprovals: 0,
    hydratingApprovals: false,
    refreshPendingApprovals: vi.fn(async () => {}),
    messagesByBot: {},
    timelineStore: createBotTimelineStore(),
    sendingByBot: {},
    reconcilingByBot: {},
    unknownByBot: {},
    lastConfirmedSubmission: null,
    routinesByBot: {},
    threadsByBot: {},
    libraryByBot: {},
    computerByBot: {},
    resolvingApproval: {},
    answeringPrompt: {},
    dingTalkConnector: {
      provider: "dingtalk",
      available: true,
      status: "connected",
      accountName: "程毅",
      orgName: "蚂蚁集团",
      scopes: ["dm_send", "dm_read"],
    },
    userDingTalkThreads: [],
    userDevices: [],
    botDevicesByBot: {},
    deviceJobsByBot: {},
    appPairing: null,
    refreshStatus: vi.fn(async () => {}),
    configureGateway: vi.fn(async () => true),
    probeGateway: vi.fn(async () => null),
    checkUsername: vi.fn(async () => null),
    login: vi.fn(async () => ({ ok: true, status: 200 })),
    register: vi.fn(async () => ({ ok: true, status: 201 })),
    logout: vi.fn(async () => {}),
    updateProfile: vi.fn(async () => true),
    reconnectStream: vi.fn(async () => {}),
    refreshBots: vi.fn(async () => {}),
    selectBot: vi.fn(),
    syncBotChat: vi.fn(async () => {}),
    createBot: vi.fn(async () => sampleBot()),
    updateBot: vi.fn(async () => sampleBot()),
    deleteBot: vi.fn(async () => true),
    sendMessage: vi.fn(async () => "sent" as const),
    recoverUnknownSubmission: vi.fn(() => null),
    dismissUnknownSubmission: vi.fn(),
    interruptBot: vi.fn(async () => {}),
    uploadAttachment: vi.fn(async () => true),
    resolveApproval: vi.fn(async () => {}),
    answerPrompt: vi.fn(async () => true),
    loadRoutines: vi.fn(async () => {}),
    toggleRoutine: vi.fn(async () => {}),
    runRoutineNow: vi.fn(async () => {}),
    deleteRoutine: vi.fn(async () => {}),
    checkExternalThreadNow: vi.fn(async () => ({ ok: true, foundReply: false, message: "" })),
    closeExternalThread: vi.fn(async () => true),
    loadLibrary: vi.fn(async () => {}),
    forgetMemory: vi.fn(async () => {}),
    loadArtifact: vi.fn(async () => null),
    loadComputer: vi.fn(async () => {}),
    wakeComputer: vi.fn(async () => {}),
    sleepComputer: vi.fn(async () => {}),
    loadDingTalkConnector: vi.fn(async () => null),
    loadUserDingTalkThreads: vi.fn(async () => {}),
    startDingTalkConnect: vi.fn(async () => null),
    updateDingTalkScopes: vi.fn(async () => true),
    disconnectDingTalk: vi.fn(async () => true),
    loadUserDevices: vi.fn(async () => {}),
    startAppPairing: vi.fn(async () => null),
    lookupDevicePairing: vi.fn(async () => ({ ok: false })),
    confirmDevicePairing: vi.fn(async () => ({ ok: false })),
    revokeDevice: vi.fn(async () => true),
    loadBotDevices: vi.fn(async () => {}),
    grantBotDevice: vi.fn(async () => true),
    revokeBotDevice: vi.fn(async () => true),
    stopBotDeviceJob: vi.fn(async () => true),
    ...overrides,
  };
}

describe("botReconcile & helpers", () => {
  it("preserves resolved approvals and localPending messages when merging older HTTP snapshots", () => {
    const existing: BotMessage[] = [
      {
        id: "m1",
        botId: "b1",
        role: "assistant",
        kind: "approval",
        content: "",
        createdAt: 100,
        approval: {
          id: "a1",
          botId: "b1",
          actionTitle: "发钉钉消息给张三",
          actionDetail: "催一下审批",
          impact: "发送单聊",
          status: "approved",
          createdAt: 100,
        },
      },
      {
        id: "gui-local",
        botId: "b1",
        role: "user",
        kind: "chat",
        content: "继续跟进",
        clientMsgId: "gui-local",
        createdAt: 200,
        localPending: true,
      },
    ];
    const incoming: BotMessage[] = [
      {
        id: "m1",
        botId: "b1",
        role: "assistant",
        kind: "approval",
        content: "",
        createdAt: 100,
        approval: {
          id: "a1",
          botId: "b1",
          actionTitle: "发钉钉消息给张三",
          actionDetail: "催一下审批",
          impact: "发送单聊",
          status: "pending",
          createdAt: 100,
        },
      },
    ];

    const merged = mergeMessageSnapshots(existing, incoming);
    expect(merged).toHaveLength(2);
    expect(merged[0]?.approval?.status).toBe("approved");
    expect(merged[1]?.localPending).toBe(true);
  });

  it("classifies DingTalk approval cards, folds unclosed code fences safely, and builds DingTalk deep links", () => {
    const meta = classifyApprovalCard({
      id: "a1",
      botId: "b1",
      actionTitle: "发送钉钉消息给张三",
      actionDetail: "确认进度（参考上下文：上次说周三给反馈）",
      proposedAction: "你好张三，请问最新进展如何？",
      editableDraft: true,
      impact: "单聊消息",
      status: "pending",
      createdAt: 100,
    });
    expect(meta.kind).toBe("dingtalk");
    expect(meta.contextText).toBe("上次说周三给反馈");

    const longCode = `\`\`\`ts\n${Array.from({ length: 40 }, (_, i) => `const line${i} = ${i};`).join("\n")}\n\`\`\``;
    const folded = foldMessageText(longCode, 300, 8);
    expect(folded.folded).toBe(true);
    expect((folded.preview.match(/^```/gm) ?? []).length % 2).toBe(0);

    const urls = resolveDingTalkAuthUrls(
      "https://login.dingtalk.com/oauth2/device/verify.htm",
      "ABCD-1234",
    );
    expect(urls.webUrl).toContain("user_code=ABCD-1234");
    expect(urls.appUrl).toContain("dingtalk://dingtalkclient/page/link");

    expect(
      isForegroundCompletionMessage({
        id: "bg",
        botId: "b1",
        role: "assistant",
        kind: "bg_report",
        content: "进展",
        createdAt: 10,
      }),
    ).toBe(false);

    const card: SurfaceCard = {
      version: "1",
      cardId: "c1",
      title: "补充项目信息",
      blocks: [
        {
          type: "editable_fields",
          fields: [{ key: "owner", label: "负责人", value: "张三" }],
        },
      ],
    };
    const formatted = formatSubmittedCardFields(
      card,
      { id: "act1", label: "提交", kind: "submit_fields" },
      { owner: "李四" },
    );
    expect(formatted).toContain("负责人：李四");
  });
});

describe("Gateway Bot UI surfaces", () => {
  it("renders BotAuthGate with gateway notice when gateway URL is unconfigured", () => {
    const html = renderZh(
      createElement(BotAuthGate, {
        model: stubModel({
          signedIn: false,
          user: null,
          gatewayStatus: {
            gatewayUrl: "",
            gatewayUrlSource: "unconfigured",
            hasApiToken: false,
            signedIn: false,
            user: null,
            streamState: { phase: "disconnected", error: "" },
          },
        }),
        onOpenGatewayConfig: vi.fn(),
      }),
    );
    expect(html).toContain("请先配置 Bot 服务地址");
    expect(html).toContain("登录");
    expect(html).toContain("注册新账号");
  });

  it("renders BotMessages with ApprovalCard, PromptCard, SurfaceCard, and unknown notice", () => {
    const messages: BotMessage[] = [
      {
        id: "m_approval",
        botId: "bot_research",
        role: "assistant",
        kind: "approval",
        content: "",
        createdAt: 1700000001000,
        approval: {
          id: "apr_1",
          botId: "bot_research",
          routineId: "rt_1",
          actionTitle: "发送钉钉单聊给王五",
          actionDetail: "确认需求评审时间",
          proposedAction: "王五你好，方便确认一下评审时间吗？",
          editableDraft: true,
          impact: "向同事发送一条钉钉消息",
          status: "pending",
          createdAt: 1700000001000,
        },
      },
      {
        id: "m_prompt",
        botId: "bot_research",
        role: "assistant",
        kind: "prompt",
        content: "",
        createdAt: 1700000002000,
        prompt: {
          id: "prm_1",
          botId: "bot_research",
          question: "希望每天几点汇总？",
          options: [
            { key: "morning", label: "早上 9:00" },
            { key: "evening", label: "晚上 18:00" },
          ],
          status: "pending",
          createdAt: 1700000002000,
        },
      },
      {
        id: "m_card",
        botId: "bot_research",
        role: "assistant",
        kind: "card",
        content: "",
        createdAt: 1700000003000,
        card: {
          version: "1",
          cardId: "card_1",
          title: "调研结论概览",
          blocks: [
            { type: "summary", text: "核心对比已完成" },
            { type: "key_values", items: [{ label: "样本数", value: "12" }] },
          ],
          actions: [{ id: "ok", label: "归档报告", kind: "reply" }],
        },
      },
    ];

    const html = renderZh(
      createElement(BotMessages, {
        bot: sampleBot(),
        messages,
        streaming: null,
        activity: { active: true, phase: "thinking", label: "正在整理要点…" },
        unknownSubmission: {
          clientMsgId: "gui-1",
          commandId: "11111111-1111-4111-8111-111111111111",
          content: "hello",
          notice: "网络中断，尚不确定消息是否送达。",
          verifiedAbsent: true,
        },
        reconciling: false,
        resolvingApproval: {},
        answeringPrompt: {},
        onStarterPrompt: vi.fn(),
        onRefreshMessages: vi.fn(),
        onRecoverUnknown: vi.fn(),
        onDismissUnknown: vi.fn(),
        onQuote: vi.fn(),
        onSendReply: vi.fn(async () => "sent" as const),
        onOpenExternal: vi.fn(),
        onResolveApproval: vi.fn(),
        onAnswerPrompt: vi.fn(),
        onOpenInspectorTab: vi.fn(),
      }),
    );

    expect(html).toContain("钉钉外发确认");
    expect(html).toContain("修改草稿");
    expect(html).toContain("批准且本专项免再问");
    expect(html).toContain("希望每天几点汇总？");
    expect(html).toContain("调研结论概览");
    expect(html).toContain("正在整理要点…");
    expect(html).toContain("刷新最新消息");
  });

  it("renders BotProgressStrip, BotInspectorPane, and BotServicesView", () => {
    const routine: BotRoutine = {
      id: "rt_1",
      botId: "bot_research",
      title: "3D 建模专项",
      goal: "完成白桦树资产验收",
      kind: "followup_at",
      scheduleLabel: "每 30 分钟",
      intervalSec: 1800,
      status: "active",
      todoItems: [
        { id: "t1", title: "收集参考图", status: "done" },
        { id: "t2", title: "等待美术验收", status: "in_progress" },
      ],
      nextRunAt: Date.now() + 600_000,
      lastRunAt: Date.now() - 600_000,
      lastSummary: "已提交初版产物",
      runCount: 2,
      createdAt: 1,
      updatedAt: 2,
    };

    const stripHtml = renderZh(
      createElement(BotProgressStrip, {
        routines: [routine],
        threads: [],
        onCheckThread: vi.fn(async () => ({ ok: true, foundReply: false, message: "" })),
        onCloseThread: vi.fn(async () => true),
        onDraftFollowUp: vi.fn(),
        onOpenRoutinesTab: vi.fn(),
      }),
    );
    expect(stripHtml).toContain("1/2 已完成");
    expect(stripHtml).toContain("等待美术验收");

    const inspectorHtml = renderZh(
      createElement(BotInspectorPane, {
        bot: sampleBot(),
        model: stubModel({ routinesByBot: { bot_research: [routine] } }),
        tab: "routines",
        onTabChange: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(inspectorHtml).toContain("3D 建模专项");
    expect(inspectorHtml).toContain("稍后跟进");

    const servicesHtml = renderZh(
      createElement(BotServicesView, {
        model: stubModel(),
        onSelectBot: vi.fn(),
      }),
    );
    expect(servicesHtml).toContain("钉钉");
    expect(servicesHtml).toContain("个人电脑");
    expect(servicesHtml).toContain("配对新电脑");
  });

  it("shows stop only when busy with empty draft, and switches back to send as soon as user types", () => {
    const idleStopHtml = renderZh(
      createElement(BotComposer, {
        botName: "深度调研助手",
        draft: "",
        onDraftChange: vi.fn(),
        chips: [],
        onChipsChange: vi.fn(),
        busy: true,
        grantedDevices: [],
        onSend: vi.fn(async () => "sent" as const),
        onInterrupt: vi.fn(),
        onUploadAttachment: vi.fn(async () => true),
      }),
    );
    expect(idleStopHtml).toContain('data-testid="bot-stop-button"');
    expect(idleStopHtml).not.toContain('data-testid="bot-send-button"');

    const steerSendHtml = renderZh(
      createElement(BotComposer, {
        botName: "深度调研助手",
        draft: "改成先对比方案 B",
        onDraftChange: vi.fn(),
        chips: [],
        onChipsChange: vi.fn(),
        busy: true,
        busyLabel: "正在整理竞品对比",
        grantedDevices: [],
        onSend: vi.fn(async () => "sent" as const),
        onInterrupt: vi.fn(),
        onUploadAttachment: vi.fn(async () => true),
      }),
    );
    expect(steerSendHtml).toContain('data-testid="bot-send-button"');
    expect(steerSendHtml).not.toContain('data-testid="bot-stop-button"');
    expect(steerSendHtml).toContain('data-testid="bot-live-steer-bar"');
    expect(steerSendHtml).toContain("实时纠偏模式");
  });

  it("partitions bot roster into on-duty vs standby, aggregates pending approvals, and hides brain files", () => {
    const activeBot = sampleBot({
      id: "bot_dt",
      name: "蚂蚁钉工作管家",
      computerState: "working",
      pendingApprovalCount: 1,
      activeRoutineCount: 1,
    });
    const standbyBot = sampleBot({
      id: "bot_digest",
      name: "每日情报整理",
      computerState: "idle",
      pendingApprovalCount: 0,
      activeRoutineCount: 0,
    });
    const roster = partitionBotRoster([standbyBot, activeBot]);
    expect(roster.active.map((b) => b.id)).toEqual(["bot_dt"]);
    expect(roster.standby.map((b) => b.id)).toEqual(["bot_digest"]);

    const msgWithApproval: BotMessage = {
      id: "m_apr",
      botId: "bot_dt",
      role: "assistant",
      kind: "approval",
      content: "",
      createdAt: 1700000005000,
      approval: {
        id: "apr_dt_1",
        botId: "bot_dt",
        actionTitle: "发送钉钉单聊给林骁",
        actionDetail: "确认发版窗口",
        proposedAction: "林骁你好，今晚能合主干吗？",
        editableDraft: true,
        impact: "发送一条钉钉单聊",
        status: "pending",
        createdAt: 1700000005000,
      },
    };
    expect(findBotsNeedingApprovalHydration([activeBot, standbyBot], {})).toEqual(["bot_dt"]);
    const items = collectPendingApprovals([activeBot, standbyBot], { bot_dt: [msgWithApproval] });
    expect(items).toHaveLength(1);
    expect(items[0]?.category).toBe("dingtalk");
    expect(countGlobalPendingApprovals([activeBot, standbyBot], items)).toBe(1);
    expect(filterApprovalInboxItems(items, "dingtalk")).toHaveLength(1);
    expect(filterApprovalInboxItems(items, "device")).toHaveLength(0);

    const inboxHtml = renderZh(
      createElement(BotApprovalInbox, {
        items,
        totalPending: 1,
        hydrating: false,
        resolvingApproval: {},
        hasAnyBot: true,
        onRefresh: vi.fn(),
        onSelectBot: vi.fn(),
        onBackToChat: vi.fn(),
        onResolveApproval: vi.fn(),
      }),
    );
    expect(inboxHtml).toContain("待你拍板");
    expect(inboxHtml).toContain("蚂蚁钉工作管家");
    expect(inboxHtml).toContain("查看原对话");

    const quietSidebarHtml = renderZh(
      createElement(BotSidebar, {
        rail: null,
        width: 268,
        onWidthChange: vi.fn(),
        signedIn: true,
        user: stubModel().user,
        gatewayStatus: stubModel().gatewayStatus,
        dingTalk: stubModel().dingTalkConnector,
        bots: [activeBot, standbyBot],
        pendingApprovalTotal: 0,
        selectedBotId: "bot_dt",
        activeView: "chat",
        onSelectBot: vi.fn(),
        onOpenInbox: vi.fn(),
        onCreate: vi.fn(),
        onOpenServices: vi.fn(),
        onOpenAccount: vi.fn(),
        onReconnectStream: vi.fn(),
      }),
    );
    expect(quietSidebarHtml).toContain("待拍板已清空");
    expect(quietSidebarHtml).toContain("值班运行中");
    expect(quietSidebarHtml).toContain("静默待命");

    const libraryInspectorHtml = renderZh(
      createElement(BotInspectorPane, {
        bot: activeBot,
        model: stubModel({
          libraryByBot: {
            bot_dt: { memories: [], artifacts: [], agentsMd: "# hidden", soulMd: "# hidden" },
          },
        }),
        tab: "library",
        onTabChange: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(libraryInspectorHtml).toContain("记忆 (0)");
    expect(libraryInspectorHtml).toContain("产物 (0)");
    expect(libraryInspectorHtml).not.toContain("大脑文件");
    expect(libraryInspectorHtml).not.toContain("SOUL.md");
    expect(libraryInspectorHtml).not.toContain("AGENTS.md");
  });

  it("isolates streaming/activity updates per bot in botTimelineStore and merges authoritative approvals", () => {
    const store = createBotTimelineStore();
    const botAListener = vi.fn();
    const botBListener = vi.fn();
    const unsubA = store.subscribe("bot_a", botAListener);
    const unsubB = store.subscribe("bot_b", botBListener);

    store.appendDelta("bot_a", "m_stream_1", "你好");
    store.appendDelta("bot_a", "m_stream_1", "世界");
    store.setSteps("bot_a", "m_stream_1", [{ label: "读取文档", status: "done" }]);
    store.setActivity("bot_a", { active: true, phase: "thinking", label: "整理结论中…" });

    expect(botAListener).toHaveBeenCalledTimes(4);
    expect(botBListener).not.toHaveBeenCalled();
    expect(store.getSnapshot("bot_a").streaming?.text).toBe("你好世界");
    expect(store.getSnapshot("bot_a").streaming?.steps).toHaveLength(1);
    expect(store.getSnapshot("bot_a").activity?.label).toBe("整理结论中…");
    expect(store.getSnapshot("bot_b").streaming).toBeNull();

    store.clearForeground("bot_a");
    expect(store.getSnapshot("bot_a").streaming).toBeNull();
    expect(store.getSnapshot("bot_a").activity).toBeNull();
    unsubA();
    unsubB();

    const botA = sampleBot({ id: "bot_a", name: "调研助手", pendingApprovalCount: 1 });
    const botB = sampleBot({ id: "bot_b", name: "运维助手", pendingApprovalCount: 1 });
    const merged = collectPendingApprovals(
      [botA, botB],
      {
        bot_a: [
          {
            id: "m_resolved",
            botId: "bot_a",
            role: "assistant",
            kind: "approval",
            content: "",
            createdAt: 100,
            approval: {
              id: "apr_done",
              botId: "bot_a",
              actionTitle: "已处理审批",
              actionDetail: "",
              impact: "",
              status: "approved",
              createdAt: 100,
            },
          },
        ],
      },
      [
        {
          id: "apr_done",
          botId: "bot_a",
          actionTitle: "已处理审批",
          actionDetail: "",
          impact: "",
          status: "pending",
          createdAt: 100,
        },
        {
          id: "apr_auth",
          botId: "bot_b",
          actionTitle: "在本机执行诊断命令",
          actionDetail: "检查日志",
          impact: "只读命令",
          status: "pending",
          createdAt: 200,
        },
      ],
    );
    expect(merged.map((i) => i.approval.id)).toEqual(["apr_auth"]);
    expect(merged[0]?.botName).toBe("运维助手");
  });

  it("converges BotMessages onto DecisionCard, ActivityRow, HoverActions and BotInspectorPane onto SettingsGroupCard/SettingsRow", () => {
    const timelineStore = createBotTimelineStore();
    timelineStore.appendDelta("bot_research", "m_live_1", "实时输出片段");
    timelineStore.setSteps("bot_research", "m_live_1", [{ label: "检索最新资料", status: "done" }]);
    timelineStore.setActivity("bot_research", {
      active: true,
      phase: "thinking",
      label: "正在推送流式回复…",
    });

    const messages: BotMessage[] = [
      {
        id: "m_assistant",
        botId: "bot_research",
        role: "assistant",
        kind: "chat",
        content: "已完成第一轮整理。",
        createdAt: 1700000000000,
        steps: [{ label: "读取上下文", status: "done" }],
      },
      {
        id: "m_pending_approval",
        botId: "bot_research",
        role: "assistant",
        kind: "approval",
        content: "",
        createdAt: 1700000001000,
        approval: {
          id: "apr_dc_1",
          botId: "bot_research",
          actionTitle: "发送钉钉单聊给王五",
          actionDetail: "确认评审时间",
          proposedAction: "王五你好，下午三点方便评审吗？",
          editableDraft: true,
          impact: "单聊外发",
          status: "pending",
          createdAt: 1700000001000,
        },
      },
    ];

    const chatHtml = renderZh(
      createElement(BotMessages, {
        bot: sampleBot(),
        messages,
        timelineStore,
        unknownSubmission: null,
        reconciling: false,
        resolvingApproval: {},
        answeringPrompt: {},
        onStarterPrompt: vi.fn(),
        onRefreshMessages: vi.fn(),
        onRecoverUnknown: vi.fn(),
        onDismissUnknown: vi.fn(),
        onQuote: vi.fn(),
        onSendReply: vi.fn(async () => "sent" as const),
        onOpenExternal: vi.fn(),
        onResolveApproval: vi.fn(),
        onAnswerPrompt: vi.fn(),
        onOpenInspectorTab: vi.fn(),
      }),
    );
    expect(chatHtml).toContain("decision-card");
    expect(chatHtml).toContain('data-slot="hover-actions"');
    expect(chatHtml).toContain("areal-activity-row");
    expect(chatHtml).toContain('data-testid="bot-streaming-draft"');
    expect(chatHtml).toContain("正在推送流式回复…");

    const boundariesHtml = renderZh(
      createElement(BotInspectorPane, {
        bot: sampleBot(),
        model: stubModel(),
        tab: "overview",
        onTabChange: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(boundariesHtml).toContain("settings-group-card");
    expect(boundariesHtml).toContain("settings-field-row");
    expect(boundariesHtml).toContain("钉钉单聊代发");
  });

  it("suppresses auth and empty-list flicker before initial status and bot list resolve", () => {
    const baseSidebarProps = {
      rail: createElement("div"),
      width: 260,
      onWidthChange: vi.fn(),
      signedIn: false,
      user: null,
      gatewayStatus: null,
      dingTalk: {
        provider: "dingtalk" as const,
        available: false,
        status: "disconnected" as const,
        scopes: [],
        pendingAuth: null,
      },
      bots: [],
      pendingApprovalTotal: 0,
      selectedBotId: null,
      activeView: "chat" as const,
      onSelectBot: vi.fn(),
      onOpenInbox: vi.fn(),
      onCreate: vi.fn(),
      onOpenServices: vi.fn(),
      onOpenAccount: vi.fn(),
      onReconnectStream: vi.fn(),
    };

    const pendingStatusSidebar = renderZh(
      createElement(BotSidebar, { ...baseSidebarProps, statusReady: false, botsReady: false }),
    );
    expect(pendingStatusSidebar).not.toContain("bot-list-empty-hint");
    expect(pendingStatusSidebar).not.toContain("bot-list-empty-title");

    const pendingBotsSidebar = renderZh(
      createElement(BotSidebar, {
        ...baseSidebarProps,
        signedIn: true,
        statusReady: true,
        botsReady: false,
      }),
    );
    expect(pendingBotsSidebar).not.toContain("bot-list-empty-title");

    const pendingService = {
      available: () => true,
      status: vi.fn(() => new Promise(() => {})),
      onEvent: vi.fn(() => () => {}),
    } as unknown as BotServices;

    const initialWorkspace = renderZh(
      createElement(BotsWorkspace, {
        service: pendingService,
        rail: createElement("div"),
        sidebarWidth: 260,
        onSidebarWidthChange: vi.fn(),
        active: true,
        drafts: new Map(),
      }),
    );
    expect(initialWorkspace).toContain('aria-busy="true"');
    expect(initialWorkspace).not.toContain("bot-auth-card");
    expect(initialWorkspace).not.toContain("bot-empty-templates-card");

    const hiddenWorkspace = renderZh(
      createElement(BotsWorkspace, {
        service: pendingService,
        rail: createElement("div"),
        sidebarWidth: 260,
        onSidebarWidthChange: vi.fn(),
        active: false,
        drafts: new Map(),
      }),
    );
    expect(hiddenWorkspace).toContain('data-testid="bots-workspace" hidden=""');
  });

  it("renders Dots-style assistant bubbles with inline expand only (no fullscreen modal) and two-row composer", () => {
    const longContent = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行：进展汇报详情`).join(
      "\n",
    );
    const html = renderZh(
      createElement(BotMessages, {
        bot: sampleBot(),
        messages: [
          {
            id: "m_long",
            botId: "bot_research",
            role: "assistant",
            kind: "chat",
            content: longContent,
            createdAt: 1700000000000,
          },
        ],
        unknownSubmission: null,
        reconciling: false,
        resolvingApproval: {},
        answeringPrompt: {},
        onStarterPrompt: vi.fn(),
        onRefreshMessages: vi.fn(),
        onRecoverUnknown: vi.fn(),
        onDismissUnknown: vi.fn(),
        onQuote: vi.fn(),
        onSendReply: vi.fn(async () => "sent" as const),
        onOpenExternal: vi.fn(),
        onResolveApproval: vi.fn(),
        onAnswerPrompt: vi.fn(),
        onOpenInspectorTab: vi.fn(),
      }),
    );
    expect(html).toContain("bot-assistant-bubble");
    expect(html).toContain('data-testid="bot-fold-toggle-m_long"');
    expect(html).not.toContain("bot-fullscreen-reader");
    expect(html).not.toContain("全屏阅读");

    const composerHtml = renderZh(
      createElement(BotComposer, {
        botName: "深研助手",
        draft: "",
        onDraftChange: vi.fn(),
        chips: [],
        onChipsChange: vi.fn(),
        busy: true,
        busyLabel: "正在思考并处理中…",
        grantedDevices: [],
        onSend: vi.fn(async () => "sent" as const),
        onInterrupt: vi.fn(),
        onUploadAttachment: vi.fn(async () => true),
      }),
    );
    expect(composerHtml).toContain("bot-composer-editor");
    expect(composerHtml).toContain("bot-composer-toolbar");
    expect(composerHtml).toContain('rows="2"');
  });

  it("renders pinned 3-col active bot grid, footer compact steps/memory pills, pill prompt options, and settled receipt", () => {
    const activeBot = sampleBot({ id: "bot_active", name: "消息小助手", pendingApprovalCount: 1 });
    const standbyBot = sampleBot({
      id: "bot_standby",
      name: "研报雷达",
      computerState: "idle",
      pendingApprovalCount: 0,
      activeRoutineCount: 0,
    });
    const sidebarHtml = renderZh(
      createElement(BotSidebar, {
        rail: null,
        width: 268,
        onWidthChange: vi.fn(),
        signedIn: true,
        user: stubModel().user,
        gatewayStatus: stubModel().gatewayStatus,
        dingTalk: stubModel().dingTalkConnector,
        bots: [activeBot, standbyBot],
        pendingApprovalTotal: 1,
        selectedBotId: "bot_active",
        activeView: "chat",
        onSelectBot: vi.fn(),
        onOpenInbox: vi.fn(),
        onCreate: vi.fn(),
        onOpenServices: vi.fn(),
        onOpenAccount: vi.fn(),
        onReconnectStream: vi.fn(),
      }),
    );
    expect(sidebarHtml).toContain('data-testid="bot-pinned-grid"');
    expect(sidebarHtml).toContain("bot-list scrollbar-on-hover");

    const chatHtml = renderZh(
      createElement(BotMessages, {
        bot: activeBot,
        messages: [
          {
            id: "m_done",
            botId: "bot_active",
            role: "assistant",
            kind: "chat",
            content: "已按选择收口，不再二次催促。",
            createdAt: 1700000000000,
            steps: [
              { label: "关闭自动轮询", status: "done" },
              { label: "写入记忆", status: "done" },
            ],
            receipts: [{ kind: "memory", label: "已记住：睦昕单聊由你接手" }],
          },
          {
            id: "m_prompt_pending",
            botId: "bot_active",
            role: "assistant",
            kind: "prompt",
            content: "",
            createdAt: 1700000001000,
            prompt: {
              id: "prm_pill",
              botId: "bot_active",
              question: "暂未收到回复，下一步怎么推进？",
              options: [
                { key: "self", label: "我自己去沟通" },
                { key: "nudge", label: "礼貌提醒一次" },
              ],
              status: "pending",
              createdAt: 1700000001000,
            },
          },
          {
            id: "m_prompt_settled",
            botId: "bot_active",
            role: "assistant",
            kind: "prompt",
            content: "",
            createdAt: 1700000002000,
            prompt: {
              id: "prm_done",
              botId: "bot_active",
              question: "旧问句文本",
              options: [{ key: "self", label: "我自己去沟通" }],
              status: "answered",
              selectedKey: "self",
              selectedLabel: "我自己去沟通",
              createdAt: 1700000002000,
            },
          },
        ],
        unknownSubmission: null,
        reconciling: false,
        resolvingApproval: {},
        answeringPrompt: {},
        onStarterPrompt: vi.fn(),
        onRefreshMessages: vi.fn(),
        onRecoverUnknown: vi.fn(),
        onDismissUnknown: vi.fn(),
        onQuote: vi.fn(),
        onSendReply: vi.fn(async () => "sent" as const),
        onOpenExternal: vi.fn(),
        onResolveApproval: vi.fn(),
        onAnswerPrompt: vi.fn(),
        onOpenInspectorTab: vi.fn(),
      }),
    );

    // 步骤收底在正文气泡之后，不再挂在正文上方
    expect(chatHtml.indexOf("bot-assistant-bubble")).toBeLessThan(
      chatHtml.indexOf("bot-msg-meta-footer"),
    );
    expect(chatHtml).toContain("2 步过程");
    expect(chatHtml).toContain("bot-memory-pill-wrap");
    expect(chatHtml).toContain("bot-messages-composer-fade");
    expect(chatHtml).toContain("bot-prompt-options is-pill-row");
    expect(chatHtml).toContain("bot-prompt-settled is-answered");
    expect(chatHtml).toContain("查看原问题");
  });
});
