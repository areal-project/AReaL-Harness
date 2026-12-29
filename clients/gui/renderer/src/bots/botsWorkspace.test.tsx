import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createIntl, createIntlCache, IntlProvider } from "react-intl";
import { describe, expect, it, vi } from "vite-plus/test";
import { catalogs } from "../i18n/messages.js";
import {
  collectApprovalInboxCategories,
  collectPendingApprovals,
  countGlobalPendingApprovals,
  filterApprovalInboxItems,
  findBotsNeedingApprovalHydration,
  partitionBotRoster,
} from "./botApprovalStore.js";
import { formatUserError } from "./botErrorCopy.js";
import { createBotTimelineStore } from "./botTimelineStore.js";
import {
  formatAssistantWaitHint,
  humanizeBotActivity,
  humanizeErrorMessage,
  humanizeStepLabel,
  setGatewayToolLabels,
  botStatusText,
} from "./botUserCopy.js";
import {
  classifyApprovalCard,
  foldMessageText,
  formatSubmittedCardFields,
  isForegroundCompletionMessage,
  mergeMessageSnapshots,
} from "./botReconcile.js";
import {
  asyncWatchToExternalThread,
  createDefaultConnectorState,
  mergeWatchEntry,
  QUICK_BOT_TEMPLATES,
  validateSafeExternalAuthUrl,
  type BotAsyncWatch,
  type BotItem,
  type BotMessage,
  type BotRoutine,
  type ConnectorDescriptor,
  type SurfaceCard,
} from "./botTypes.js";
import { openInBrowser } from "../host-workbench.js";
import { BotApprovalInbox } from "./BotApprovalInbox.js";
import { BotAuthGate } from "./BotAuthGate.js";
import { BotPromptCardView } from "./BotCards.js";
import { BotComposer } from "./BotComposer.js";
import { CreateBotCeremonyForm } from "./BotDialogs.js";
import { BotMessages } from "./BotMessages.js";
import { BotOAuthConnectorCard } from "./BotOAuthConnectorCard.js";
import { BotProgressStrip } from "./BotProgressStrip.js";
import { BotInspectorPane } from "./BotInspectorPane.js";
import { BotServicesView } from "./BotServicesView.js";
import { BotRoster } from "./BotRoster.js";
import { BotsWorkspace } from "./BotsWorkspace.js";
import type { BotServices } from "../host-bots.js";
import type { BotsWorkspaceModel } from "./useBotsWorkspace.js";
import * as botsWorkspace from "./useBotsWorkspace.js";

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

function sampleConnectorDescriptors(): ConnectorDescriptor[] {
  return [
    {
      provider: "chat-hub",
      authMode: "oauth_device",
      title: "团队消息",
      shortLabel: "团队消息",
      icon: "chat",
      grantLabel: "团队消息（发前审批）",
      supportsExternalThreads: true,
      disconnectedDescription: "关联团队消息账号，支持单聊代发消息与感知回复",
      scopeHeading: "已授权能力 · 发送前均需审批",
      scopeOptions: [
        { key: "dm_send", label: "单聊代发消息", description: "对外发送前强制停下请你拍板。" },
        { key: "dm_read", label: "自动读取单聊回复", description: "静默感知回复并汇报进展。" },
      ],
    },
    {
      provider: "deploy-hub",
      authMode: "oauth_browser",
      title: "发布平台",
      shortLabel: "发布平台",
      icon: "deploy",
      disconnectedDescription: "完成授权后可查询发布单与监听进度",
    },
    {
      provider: "git-host",
      authMode: "pat",
      title: "代码托管",
      shortLabel: "代码托管",
      icon: "code",
      disconnectedDescription: "绑定个人访问令牌后可操作代码仓库",
      tokenPageUrl: "https://git.example.com/settings/tokens",
    },
    {
      provider: "eval-suite",
      authMode: "pat",
      title: "评测平台",
      shortLabel: "评测平台",
      icon: "eval",
      disconnectedDescription: "绑定令牌后可运行评测与任务查询",
    },
  ];
}

function stubModel(overrides: Partial<BotsWorkspaceModel> = {}): BotsWorkspaceModel {
  const defaultDescriptors = sampleConnectorDescriptors();
  const defaultConnectors = {
    "chat-hub": {
      provider: "chat-hub",
      authMode: "oauth_device" as const,
      available: true,
      status: "connected" as const,
      accountName: "Alice",
      orgName: "Example Org",
      scopes: ["dm_send", "dm_read"],
    },
    "deploy-hub": createDefaultConnectorState("deploy-hub", "oauth_browser"),
    "git-host": createDefaultConnectorState("git-host", "pat"),
    "eval-suite": createDefaultConnectorState("eval-suite", "pat"),
  };
  return {
    available: true,
    gatewayStatus: {
      gatewayUrl: "https://pa.example.com",
      gatewayUrlSource: "saved",
      hasApiToken: false,
      signedIn: true,
      user: {
        id: "u_1",
        username: "alice",
        displayName: "Alice",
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
      username: "alice",
      displayName: "Alice",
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
    steeredClientMsgIds: new Set<string>(),
    timelineStore: createBotTimelineStore(),
    sendingByBot: {},
    reconcilingByBot: {},
    unknownByBot: {},
    lastConfirmedSubmission: null,
    routinesByBot: {},
    toolOpsByBot: {},
    activeWatchesByBot: {},
    threadsByBot: {},
    libraryByBot: {},
    computerByBot: {},
    resolvingApproval: {},
    answeringPrompt: {},
    connectorDescriptors: defaultDescriptors,
    connectors: defaultConnectors,
    quickTemplates: [...QUICK_BOT_TEMPLATES],
    userDevices: [],
    userDevicesLoadState: "ready" as const,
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
    loadBotToolOps: vi.fn(async () => null),
    loadAllBotsToolOps: vi.fn(async () => {}),
    checkWatchNow: vi.fn(async () => ({ ok: true, foundActivity: false, message: "" })),
    stopWatch: vi.fn(async () => ({ ok: true })),
    loadLibrary: vi.fn(async () => {}),
    forgetMemory: vi.fn(async () => {}),
    loadArtifact: vi.fn(async () => null),
    loadComputer: vi.fn(async () => {}),
    wakeComputer: vi.fn(async () => {}),
    sleepComputer: vi.fn(async () => {}),
    loadConnector: vi.fn(async () => null),
    loadAllConnectors: vi.fn(async () => {}),
    startConnectorConnect: vi.fn(async () => ({ ok: true, error: "" })),
    connectConnectorWithToken: vi.fn(async () => ({ ok: true, error: "" })),
    updateConnectorScopes: vi.fn(async () => true),
    disconnectConnector: vi.fn(async () => ({ ok: true, error: "" })),
    loadUserDevices: vi.fn(async () => true),
    startAppPairing: vi.fn(async () => null),
    lookupDevicePairing: vi.fn(async () => ({ ok: false })),
    confirmDevicePairing: vi.fn(async () => ({ ok: false })),
    revokeDevice: vi.fn(async () => true),
    loadBotDevices: vi.fn(async () => []),
    grantBotDevice: vi.fn(async () => true),
    grantBotDeviceDetailed: vi.fn(async () => ({ ok: true })),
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
          actionTitle: "发消息给张三",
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
          actionTitle: "发消息给张三",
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

  it("classifies server-driven approval cards and folds unclosed code fences safely", () => {
    const meta = classifyApprovalCard({
      id: "a1",
      botId: "b1",
      actionTitle: "发送消息给张三",
      actionDetail: "确认进度（参考上下文：上次说周三给反馈）",
      proposedAction: "你好张三，请问最新进展如何？",
      editableDraft: true,
      impact: "单聊消息",
      status: "pending",
      createdAt: 100,
      presentation: {
        provider: "chat-hub",
        providerLabel: "团队消息",
        tone: "info",
        icon: "send",
        tagLabel: "消息外发确认",
        sectionLabel: "待发送内容",
        summaryFields: [{ label: "接收人", value: "张三", highlight: true }],
      },
    });
    expect(meta.kind).toBe("connector");
    expect(meta.providerKey).toBe("chat-hub");
    expect(meta.summaryFields).toHaveLength(1);
    expect(meta.contextText).toBe("上次说周三给反馈");

    const deployMeta = classifyApprovalCard({
      id: "a2",
      botId: "b1",
      actionTitle: "触发生产发布",
      actionDetail: "发布主站服务",
      impact: "生产环境变更",
      status: "pending",
      createdAt: 101,
      presentation: {
        provider: "deploy-hub",
        providerLabel: "发布平台",
        riskLevel: "high",
        tone: "danger",
        icon: "shield",
        tagLabel: "高危发布确认",
        warnings: ["即将影响生产环境流量，请确认灰度已完成。"],
        summaryFields: [
          { label: "应用", value: "areal-web", highlight: true },
          { label: "环境", value: "PROD" },
        ],
      },
    });
    expect(deployMeta.kind).toBe("danger");
    expect(deployMeta.isHighRisk).toBe(true);
    expect(deployMeta.providerKey).toBe("deploy-hub");
    expect(deployMeta.warnings).toHaveLength(1);

    const fallbackDevice = classifyApprovalCard({
      id: "a3",
      botId: "b1",
      actionTitle: "你的电脑：运行构建脚本",
      actionDetail: "pnpm build",
      impact: "设备：MacBook · 项目：AReaL",
      status: "pending",
      createdAt: 102,
    });
    expect(fallbackDevice.kind).toBe("device");
    expect(fallbackDevice.providerKey).toBe("device");

    const longCode = `\`\`\`ts\n${Array.from({ length: 40 }, (_, i) => `const line${i} = ${i};`).join("\n")}\n\`\`\``;
    const folded = foldMessageText(longCode, 300, 8);
    expect(folded.folded).toBe(true);
    expect((folded.preview.match(/^```/gm) ?? []).length % 2).toBe(0);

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
          actionTitle: "发送单聊消息给王五",
          actionDetail: "确认需求评审时间",
          proposedAction: "王五你好，方便确认一下评审时间吗？",
          editableDraft: true,
          impact: "向同事发送一条单聊消息",
          status: "pending",
          createdAt: 1700000001000,
          presentation: {
            provider: "chat-hub",
            providerLabel: "团队消息",
            tone: "info",
            icon: "send",
            tagLabel: "消息外发确认",
            sectionLabel: "待发送内容",
            summaryFields: [{ label: "接收人", value: "王五", highlight: true }],
            warnings: ["发送后消息将带有 AI 代发标识。"],
          },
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

    expect(html).toContain("消息外发确认");
    expect(html).toContain('data-testid="approval-warnings-apr_1"');
    expect(html).toContain('data-testid="approval-fields-apr_1"');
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
        onCloseThread: vi.fn(async () => ({ ok: true })),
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
    expect(servicesHtml).toContain("团队消息");
    expect(servicesHtml).toContain("代码托管");
    expect(servicesHtml).toContain("评测平台");
    expect(servicesHtml).toContain("发布平台");
    expect(servicesHtml).toContain("个人电脑");
    expect(servicesHtml).toContain("配对新电脑");
    expect(servicesHtml).toContain('data-testid="bot-connector-chat-hub-menu-btn"');
    expect(servicesHtml).toContain('data-testid="bot-connector-git-host-connect-btn"');
    expect(servicesHtml).toContain('data-testid="bot-connector-eval-suite-connect-btn"');
    expect(servicesHtml).toContain('data-testid="bot-connector-deploy-hub-connect-btn"');

    // 当网关未下发任何连接器（例如公网/未授权用户）时，平台服务区块完全隐藏，不泄露任何平台卡片。
    const emptyServicesHtml = renderZh(
      createElement(BotServicesView, {
        model: stubModel({ connectorDescriptors: [], connectors: {} }),
        onSelectBot: vi.fn(),
      }),
    );
    expect(emptyServicesHtml).not.toContain('data-testid="bot-platform-connectors-group"');
    expect(emptyServicesHtml).toContain("个人电脑");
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
      name: "团队协同管家",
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
        actionTitle: "发送单聊消息给林骁",
        actionDetail: "确认发版窗口",
        proposedAction: "林骁你好，今晚能合主干吗？",
        editableDraft: true,
        impact: "发送一条单聊消息",
        status: "pending",
        createdAt: 1700000005000,
        presentation: {
          provider: "chat-hub",
          providerLabel: "团队消息",
          tone: "info",
          icon: "send",
          tagLabel: "消息外发确认",
        },
      },
    };
    expect(findBotsNeedingApprovalHydration([activeBot, standbyBot], {})).toEqual(["bot_dt"]);
    const items = collectPendingApprovals([activeBot, standbyBot], { bot_dt: [msgWithApproval] });
    expect(items).toHaveLength(1);
    expect(items[0]?.providerKey).toBe("chat-hub");
    expect(collectApprovalInboxCategories(items)).toEqual([
      { key: "chat-hub", label: "团队消息", count: 1 },
    ]);
    expect(countGlobalPendingApprovals([activeBot, standbyBot], items)).toBe(1);
    expect(filterApprovalInboxItems(items, "chat-hub")).toHaveLength(1);
    expect(filterApprovalInboxItems(items, "deploy-hub")).toHaveLength(0);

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
    expect(inboxHtml).toContain("团队协同管家");
    expect(inboxHtml).toContain("查看原对话");

    const quietSidebarHtml = renderZh(
      createElement(BotRoster, {
        signedIn: true,
        user: stubModel().user,
        gatewayStatus: stubModel().gatewayStatus,
        connectorDescriptors: stubModel().connectorDescriptors,
        connectors: stubModel().connectors,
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
    expect(quietSidebarHtml).toContain("运行中");
    expect(quietSidebarHtml).toContain("空闲");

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
          actionTitle: "发送单聊消息给王五",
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
    expect(chatHtml).not.toMatch(/<span(?=[^>]*data-slot="hover-actions")[^>]*data-layout-role=/);
    expect(chatHtml).toContain("areal-activity-row");
    expect(chatHtml).toContain('data-testid="bot-streaming-draft"');
    expect(chatHtml).toContain("正在推送流式回复…");

    const boundariesHtml = renderZh(
      createElement(BotInspectorPane, {
        bot: sampleBot(),
        model: stubModel(),
        tab: "overview",
        onTabChange: vi.fn(),
        onOpenServices: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(boundariesHtml).toContain("settings-group-card");
    expect(boundariesHtml).toContain("settings-field-row");
    expect(boundariesHtml).toContain("单聊代发消息");
    expect(boundariesHtml).toContain("代码托管");
    expect(boundariesHtml).toContain("评测平台");
    expect(boundariesHtml).toContain("发布平台");
    expect(boundariesHtml).toContain("管理连接服务");

    // 无连接器声明时，检查器边界区不渲染任何外部连接器行
    const emptyBoundariesHtml = renderZh(
      createElement(BotInspectorPane, {
        bot: sampleBot(),
        model: stubModel({ connectorDescriptors: [], connectors: {} }),
        tab: "overview",
        onTabChange: vi.fn(),
        onOpenServices: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(emptyBoundariesHtml).not.toContain("单聊代发消息");
    expect(emptyBoundariesHtml).not.toContain("代码托管");
  });

  it("uses the native back control on the embedded auth gate only", () => {
    const mock = vi.spyOn(botsWorkspace, "useBotsWorkspace");
    try {
      mock.mockReturnValue(stubModel({ signedIn: false, statusReady: true, gatewayStatus: null }));
      for (const embedded of [true, false]) {
        const html = renderZh(
          createElement(BotsWorkspace, {
            service: undefined,
            active: true,
            drafts: new Map(),
            chrome: createElement("span", null, "workspace-navigation"),
            onOpenSourceWatch: embedded ? vi.fn() : undefined,
          }),
        );
        expect(html).toContain("bot-auth-gate");
        expect(html.includes("workspace-navigation")).toBe(!embedded);
        expect(html.includes("bot-header workspace-header")).toBe(!embedded);
      }
    } finally {
      mock.mockRestore();
    }
  });

  it("keeps one workspace header with the bot switcher, pending approvals, and a way back from each detail page", () => {
    const mock = vi.spyOn(botsWorkspace, "useBotsWorkspace");
    try {
      for (const activeView of ["chat", "services", "inbox", "account"] as const) {
        mock.mockReturnValue(
          stubModel({ activeView, totalPendingApprovals: 2, inspectorOpen: false }),
        );
        const html = renderZh(
          createElement(BotsWorkspace, {
            service: undefined,
            active: true,
            drafts: new Map(),
            chrome: createElement("span", null, "workspace-navigation"),
          }),
        );
        expect(html.match(/workspace-navigation/g)).toHaveLength(1);
        expect(html).not.toContain('id="areal-sidebar"');
        expect(html).toContain('data-testid="bot-roster-trigger"');
        expect(html.includes('data-testid="bot-back-chat"')).toBe(activeView !== "chat");
        expect(html.includes('data-testid="bot-header-inbox"')).toBe(activeView !== "inbox");
      }
    } finally {
      mock.mockRestore();
    }
  });

  it("suppresses auth and empty-list flicker before initial status and bot list resolve", () => {
    const baseSidebarProps = {
      signedIn: false,
      user: null,
      gatewayStatus: null,
      connectorDescriptors: [],
      connectors: {},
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
      createElement(BotRoster, { ...baseSidebarProps, statusReady: false, botsReady: false }),
    );
    expect(pendingStatusSidebar).not.toContain("bot-list-empty-hint");
    expect(pendingStatusSidebar).not.toContain("bot-list-empty-title");

    const pendingBotsSidebar = renderZh(
      createElement(BotRoster, {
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
        chrome: createElement("span", null, "workspace-navigation"),
        active: true,
        drafts: new Map(),
      }),
    );
    expect(initialWorkspace).toContain('aria-busy="true"');
    expect(initialWorkspace).toContain("workspace-navigation");
    expect(initialWorkspace).not.toContain('id="areal-sidebar"');
    expect(initialWorkspace).not.toContain("bot-roster-panel");
    expect(initialWorkspace).not.toContain("bot-auth-card");
    expect(initialWorkspace).not.toContain("bot-empty-templates-card");

    const hiddenWorkspace = renderZh(
      createElement(BotsWorkspace, {
        service: pendingService,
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

  it("renders unified Bot switcher roster, tactile M1 mascot moods, Remix service stack, footer steps/memory pills, pill prompt options, and settled receipt", () => {
    const activeBot = sampleBot({ id: "bot_active", name: "消息小助手", pendingApprovalCount: 1 });
    const standbyBot = sampleBot({
      id: "bot_standby",
      name: "研报雷达",
      computerState: "idle",
      pendingApprovalCount: 0,
      activeRoutineCount: 0,
    });
    const sidebarHtml = renderZh(
      createElement(BotRoster, {
        signedIn: true,
        user: stubModel().user,
        gatewayStatus: stubModel().gatewayStatus,
        connectorDescriptors: stubModel().connectorDescriptors,
        connectors: stubModel().connectors,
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
    expect(sidebarHtml).not.toContain('data-testid="bot-pinned-grid"');
    expect(sidebarHtml).toContain('data-testid="bot-roster-group-active"');
    expect(sidebarHtml).toContain('data-testid="bot-roster-group-standby"');
    expect(sidebarHtml).toContain('data-mascot-mood="pending"');
    expect(sidebarHtml).toContain('data-mascot-mood="sleep"');
    expect(sidebarHtml).toContain("bot-service-micro-stack");
    expect(sidebarHtml).toContain("bot-sidebar-account-gear");
    expect(sidebarHtml).toContain("bot-list scrollbar-on-hover");

    expect(sidebarHtml).toContain('aria-label="连接服务 · 已连接 1 项服务"');
    expect(sidebarHtml).toContain('data-testid="bot-account-nav-btn"');
    expect(sidebarHtml).toContain('data-testid="bot-create-trigger"');
    expect(sidebarHtml).not.toContain('id="areal-sidebar"');

    // 校验新增的英文单复数与状态文案目录完整可用
    const enIntl = createIntl({ locale: "en", messages: catalogs.en }, createIntlCache());
    expect(enIntl.formatMessage({ id: "bots.header.watchingCount" }, { count: 1 })).toBe(
      "Watching 1 item",
    );
    expect(enIntl.formatMessage({ id: "bots.header.watchingCount" }, { count: 2 })).toBe(
      "Watching 2 items",
    );
    expect(enIntl.formatMessage({ id: "bots.header.capConnected" })).toBe("Connected");
    expect(enIntl.formatMessage({ id: "bots.header.capDeviceOnline" })).toBe("Online");
    expect(enIntl.formatMessage({ id: "bots.header.capDeviceOffline" })).toBe("Offline");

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
    expect(chatHtml).toContain("bot-prompt-host");
    expect(chatHtml).toContain('data-interaction="question"');
    expect(chatHtml).not.toContain("is-pill-row");
    expect(chatHtml).toContain("bot-prompt-settled is-answered");
    expect(chatHtml).toContain("查看原问题");
  });

  it("renders BotPromptCardView on DecisionCard with equal-weight vertical options, deduplicated custom entry, and grounded footer actions", () => {
    const withCustomOption = renderZh(
      createElement(BotPromptCardView, {
        prompt: {
          id: "prm_long_zh",
          botId: "bot_active",
          question: "你想先从哪件事开始？",
          options: [
            { key: "research", label: "现在先帮我做一次快速调研或推荐" },
            { key: "prefs", label: "先聊聊我的偏好和关注重点" },
            { key: "routine", label: "帮我设定一个定期持续跟进任务" },
            { key: "other", label: "我有其他具体想法" },
          ],
          allowCustom: true,
          dismissible: true,
          status: "pending",
          createdAt: 1700000001000,
        },
        answering: false,
        onAnswer: vi.fn(),
      }),
    );

    expect(withCustomOption).toContain('data-interaction="question"');
    expect(withCustomOption).toContain("bot-prompt-option-index");
    expect(withCustomOption).not.toContain("is-pill-row");
    // 选项均保持平权 surface 态，不把第 1 项涂成主按钮实心填充
    expect(withCustomOption).not.toContain('data-variant="default"');
    // 末项已是「我有其他具体想法」，底栏不再重复出现「填写其他回复…」
    expect(withCustomOption).not.toContain("填写其他回复");
    expect(withCustomOption).toContain("decision-card-footer");
    expect(withCustomOption).toContain("暂不回答");

    const withoutCustomOption = renderZh(
      createElement(BotPromptCardView, {
        prompt: {
          id: "prm_footer_custom",
          botId: "bot_active",
          question: "希望每天几点汇总？",
          options: [
            { key: "morning", label: "早上 9:00", hint: "汇总昨夜未读进展" },
            { key: "evening", label: "晚上 18:00" },
          ],
          allowCustom: true,
          dismissible: true,
          status: "pending",
          createdAt: 1700000002000,
        },
        answering: false,
        onAnswer: vi.fn(),
      }),
    );

    // 选项中无自定义项时，「填写其他回复…」与「暂不回答」并排落在统一 footer 中，不裸挂卡片正文
    const footerStart = withoutCustomOption.indexOf("decision-card-footer");
    expect(footerStart).toBeGreaterThan(-1);
    expect(withoutCustomOption.indexOf("填写其他回复")).toBeGreaterThan(footerStart);
    expect(withoutCustomOption.indexOf("暂不回答")).toBeGreaterThan(footerStart);
  });

  it("humanizes technical activity/steps/errors with gateway toolLabels, formats three-part errors, and renders multi-platform watches", () => {
    setGatewayToolLabels({
      deploy_status: "查看发布进度",
      git_create_pr: "处理代码仓库",
    });
    try {
      expect(humanizeBotActivity("正在调用网关工具 deploy_status")).toBe("正在查看发布进度…");
      expect(humanizeBotActivity("连接云端沙箱 sandboxd")).toBe("正在准备中…");
      expect(humanizeStepLabel("调用网关工具 git_create_pr")).toBe("处理代码仓库");
    } finally {
      setGatewayToolLabels(null);
    }
    expect(humanizeErrorMessage("context deadline exceeded", 3)).toContain("已完成 3 步操作");
    expect(humanizeErrorMessage("HTTP 429 TPM rate limit")).toContain("短暂限流");
    expect(formatAssistantWaitHint(8)).toBe("");
    expect(formatAssistantWaitHint(25)).toContain("已进行 25 秒");
    expect(formatAssistantWaitHint(75)).toContain("1 分 15 秒");

    expect(
      JSON.stringify(formatUserError("HTTP 503 Authorization: Bearer private-value")),
    ).not.toContain("private-value");
    const errCopy = formatUserError("HTTP 503 Bad Gateway");
    expect(errCopy.summary).toBe("服务端暂时繁忙");
    expect(errCopy.guidance).toContain("数据安全");
    expect(errCopy.detail).toBe("HTTP 503 Bad Gateway");

    const deployWatch: BotAsyncWatch = {
      id: "w_dp_1",
      botId: "bot_research",
      ownerUserId: "u_1",
      provider: "deploy-hub",
      watchKind: "deploy_release",
      externalRefId: "RDPY-20261127",
      targetSummary: "areal-web 灰度发布",
      lastStatus: "WAIT_GRAY_CONFIRM",
      active: true,
      startedAt: 1000,
      updatedAt: 2000,
      expiresAt: 9999999999999,
    };
    const chatWatch: BotAsyncWatch = {
      id: "w_ch_1",
      botId: "bot_research",
      ownerUserId: "u_1",
      provider: "chat-hub",
      watchKind: "group_watch",
      externalRefId: "cid_123",
      targetSummary: "发版群",
      lastStatus: "watching",
      active: true,
      startedAt: 1000,
      updatedAt: 2000,
      expiresAt: 9999999999999,
    };
    const projected = asyncWatchToExternalThread(chatWatch);
    expect(projected.status).toBe("watching");
    expect(projected.channel).toBe("external_group_watch");

    const stripHtml = renderZh(
      createElement(BotProgressStrip, {
        routines: [],
        threads: [projected],
        watches: [chatWatch, deployWatch],
        connectorDescriptors: sampleConnectorDescriptors(),
        onCheckThread: vi.fn(async () => ({ ok: true, foundReply: false, message: "" })),
        onCloseThread: vi.fn(async () => ({ ok: true })),
        onCheckWatch: vi.fn(async () => ({ ok: true, foundActivity: false, message: "" })),
        onStopWatch: vi.fn(async () => ({ ok: true })),
        onDraftFollowUp: vi.fn(),
        onOpenRoutinesTab: vi.fn(),
      }),
    );
    expect(stripHtml).toContain("发布平台监听中");
    expect(stripHtml).toContain("areal-web 灰度发布");
    expect(botStatusText((id) => catalogs["zh-CN"][id], deployWatch.lastStatus!)).toBe("等待确认");
    expect(botStatusText((id) => catalogs.en[id], "UNSUPPORTED_NEW_STAGE")).toBe(
      "Status unconfirmed",
    );
    expect(stripHtml).not.toContain("WAIT_GRAY_CONFIRM");

    const errorMsgHtml = renderZh(
      createElement(BotMessages, {
        bot: sampleBot(),
        messages: [
          {
            id: "m_err",
            botId: "bot_research",
            role: "assistant",
            kind: "error",
            content: "context deadline exceeded",
            steps: [{ label: "调用网关工具 git_push", status: "done" }],
            createdAt: 1700000000000,
          },
        ],
        activity: { active: true, phase: "working", label: "连接云端沙箱 sandboxd" },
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
    expect(errorMsgHtml).toContain("已完成 1 步操作");
    expect(errorMsgHtml).not.toContain("context deadline exceeded");
    expect(errorMsgHtml).toContain("正在准备中…");
    expect(errorMsgHtml).not.toContain("sandboxd");
  });

  it("enforces strict external auth URL validation, watch revision merging, and replied/escalated external follow-ups", async () => {
    expect(validateSafeExternalAuthUrl("https://auth.example.com/oauth2?x=1")).toBe(
      "https://auth.example.com/oauth2?x=1",
    );
    expect(validateSafeExternalAuthUrl("http://localhost:8080/cb")).toBe(
      "http://localhost:8080/cb",
    );
    expect(validateSafeExternalAuthUrl("http://127.0.0.1:3000/cb")).toBe(
      "http://127.0.0.1:3000/cb",
    );
    expect(validateSafeExternalAuthUrl("http://[::1]:8080/cb")).toBe("http://[::1]:8080/cb");
    expect(validateSafeExternalAuthUrl("http://localhost.evil.com/auth")).toBeNull();
    expect(validateSafeExternalAuthUrl("http://127.0.0.1.attacker.test/auth")).toBeNull();
    expect(validateSafeExternalAuthUrl("https://user:pass@example.com/auth")).toBeNull();
    expect(validateSafeExternalAuthUrl("custom-scheme://app/link?url=x")).toBeNull();
    await expect(openInBrowser("http://localhost.evil.com/auth")).rejects.toThrow("HTTPS");

    // 非法授权链接不得提供打开或复制入口，且应展示安全提示
    const unsafeModel = stubModel({
      connectors: {
        ...stubModel().connectors,
        "deploy-hub": {
          provider: "deploy-hub",
          authMode: "oauth_browser",
          available: true,
          status: "pending_auth",
          pendingAuth: {
            verificationUrl: "http://localhost.evil.com/steal",
            startedAt: 1,
            expiresAt: 9999999999999,
          },
        },
      },
    });
    const unsafeCardHtml = renderZh(
      createElement(BotOAuthConnectorCard, {
        model: unsafeModel,
        provider: "deploy-hub",
        authMode: "oauth_browser",
        testIdPrefix: "bot-connector-deploy-hub",
        title: "发布平台",
        iconKind: "deploy",
        disconnectedDescription: "desc",
        disconnectTitle: "disconnect",
        disconnectDescription: "desc",
        disconnectConfirmLabel: "confirm",
        onSelectBot: vi.fn(),
      }),
    );
    expect(unsafeCardHtml).not.toContain('data-testid="bot-connector-deploy-hub-open-url-btn"');
    expect(unsafeCardHtml).not.toContain('data-testid="bot-connector-deploy-hub-copy-url-btn"');
    expect(unsafeCardHtml).toContain("不符合 HTTPS 安全策略");

    // Watch revision 合并：已停止的高版本记录不被旧轮询响应复活
    const stoppedWatch: BotAsyncWatch = {
      id: "w_race",
      botId: "bot_research",
      ownerUserId: "u_1",
      provider: "deploy-hub",
      watchKind: "deploy_release",
      externalRefId: "dp-100",
      lastStatus: "closed",
      active: false,
      revision: 3,
      startedAt: 100,
      updatedAt: 300,
      expiresAt: 9999999999999,
    };
    const staleActiveWatch: BotAsyncWatch = {
      ...stoppedWatch,
      lastStatus: "RUNNING",
      active: true,
      revision: 2,
      updatedAt: 250,
    };
    const merged = mergeWatchEntry(stoppedWatch, staleActiveWatch);
    expect(merged.active).toBe(false);
    expect(merged.revision).toBe(3);

    // 外部单聊 replied / escalated 即使网关标为 active=false 仍保留跟进动作，而关闭的群监控不保留
    const repliedDm: BotAsyncWatch = {
      id: "w_dm_replied",
      botId: "bot_research",
      ownerUserId: "u_1",
      provider: "chat-hub",
      watchKind: "dm_reply",
      externalRefId: "peer_1",
      targetSummary: "同步上线时间",
      metaJson: JSON.stringify({ peerName: "王明", replySummary: "确认今晚 8 点发布" }),
      lastStatus: "replied",
      active: false,
      startedAt: 100,
      updatedAt: 400,
      expiresAt: 9999999999999,
    };
    const escalatedDm: BotAsyncWatch = {
      id: "w_dm_escalated",
      botId: "bot_research",
      ownerUserId: "u_1",
      provider: "chat-hub",
      watchKind: "dm_reply",
      externalRefId: "peer_2",
      targetSummary: "催办审批",
      metaJson: JSON.stringify({ peerName: "李华", purpose: "催办上线审批" }),
      lastStatus: "escalated",
      active: false,
      startedAt: 100,
      updatedAt: 350,
      expiresAt: 9999999999999,
    };
    const closedGroup: BotAsyncWatch = {
      id: "w_grp_closed",
      botId: "bot_research",
      ownerUserId: "u_1",
      provider: "chat-hub",
      watchKind: "group_watch",
      externalRefId: "grp_1",
      lastStatus: "stopped",
      active: false,
      startedAt: 100,
      updatedAt: 360,
      expiresAt: 9999999999999,
    };
    const repliedThread = asyncWatchToExternalThread(repliedDm);
    const escalatedThread = asyncWatchToExternalThread(escalatedDm);
    const closedGroupThread = asyncWatchToExternalThread(closedGroup);
    expect(repliedThread.status).toBe("replied");
    expect(escalatedThread.status).toBe("escalated");
    expect(closedGroupThread.status).toBe("closed");

    const stripHtml = renderZh(
      createElement(BotProgressStrip, {
        routines: [],
        threads: [repliedThread, escalatedThread, closedGroupThread],
        watches: [],
        onCheckThread: vi.fn(async () => ({ ok: true, foundReply: false, message: "" })),
        onCloseThread: vi.fn(async () => ({ ok: true })),
        onDraftFollowUp: vi.fn(),
        onOpenRoutinesTab: vi.fn(),
      }),
    );
    expect(stripHtml).toContain("等 李华 回复");
  });

  it("renders workbench parity: quiet inbound toast, live steer tag, diff tinting, 3-tier 14-bot roster, 4 resilience states, and 10-second onboarding", () => {
    // 1. A1 quietMode: 静默监听零占位，仅外部同事新回信时轻浮 1 行
    const quietRoutine: BotRoutine = {
      id: "rt_quiet",
      botId: "bot_research",
      title: "0.1.24 灰度巡检",
      goal: "每 30m 巡检",
      kind: "recurring",
      scheduleLabel: "每 30m",
      intervalSec: 1800,
      status: "active",
      nextRunAt: Date.now() + 600_000,
      lastRunAt: Date.now() - 600_000,
      lastSummary: "平稳",
      runCount: 2,
      createdAt: 1,
      updatedAt: 2,
    };
    const zeroStripHtml = renderZh(
      createElement(BotProgressStrip, {
        quietMode: true,
        routines: [quietRoutine],
        threads: [],
        watches: [],
        onCheckThread: vi.fn(async () => ({ ok: true, foundReply: false, message: "" })),
        onCloseThread: vi.fn(async () => ({ ok: true })),
        onDraftFollowUp: vi.fn(),
        onOpenRoutinesTab: vi.fn(),
      }),
    );
    expect(zeroStripHtml).toBe("");

    const toastStripHtml = renderZh(
      createElement(BotProgressStrip, {
        quietMode: true,
        routines: [quietRoutine],
        threads: [
          {
            id: "th_replied",
            botId: "bot_research",
            channel: "external_dm",
            peerName: "林晓",
            purpose: "确认合并时间",
            status: "replied",
            replySummary: "今晚 7 点前可合主干",
            sentAt: 100,
            updatedAt: 200,
          },
        ],
        watches: [],
        onCheckThread: vi.fn(async () => ({ ok: true, foundReply: false, message: "" })),
        onCloseThread: vi.fn(async () => ({ ok: true })),
        onDraftFollowUp: vi.fn(),
        onOpenRoutinesTab: vi.fn(),
      }),
    );
    expect(toastStripHtml).toContain('data-testid="bot-inbound-toast"');
    expect(toastStripHtml).toContain("林晓 有新回复");
    expect(toastStripHtml).toContain("带入追问");

    // 2. A1/A2/B2: 实时插话眉标 + 流式光标 + 折叠渐隐 + Diff 增删着色 + 1 行审批结算 + WS 断线与服务过期恢复卡
    const longReport = Array.from({ length: 28 }, (_, i) => `第 ${i + 1} 行：回归指标详情`).join(
      "\n",
    );
    const dynamicHtml = renderZh(
      createElement(BotMessages, {
        bot: sampleBot(),
        messages: [
          {
            id: "m_steer",
            botId: "bot_research",
            role: "user",
            kind: "chat",
            content: "只看过去 15 分钟 5xx 报错",
            createdAt: 1700000001000,
          },
          {
            id: "m_settled_apr",
            botId: "bot_research",
            role: "assistant",
            kind: "approval",
            content: "",
            createdAt: 1700000002000,
            approval: {
              id: "apr_done_1",
              botId: "bot_research",
              actionTitle: "发给林晓 · 单聊消息",
              actionDetail: "",
              impact: "",
              status: "approved",
              createdAt: 1700000002000,
            },
          },
          {
            id: "m_diff_card",
            botId: "bot_research",
            role: "assistant",
            kind: "card",
            content: "",
            createdAt: 1700000003000,
            card: {
              version: "1",
              cardId: "diff_1",
              title: "PR #482",
              blocks: [
                {
                  type: "code_diff",
                  title: "replay_guard.go",
                  diff: "@@ -84,1 +84,1 @@\n- oldLine\n+ newLine",
                },
                {
                  type: "checklist",
                  checks: [{ id: "c1", label: "单元测试", status: "done" }],
                },
              ],
            },
          },
          {
            id: "m_fold",
            botId: "bot_research",
            role: "assistant",
            kind: "chat",
            content: longReport,
            createdAt: 1700000004000,
          },
        ],
        streaming: {
          messageId: "m_stream",
          text: "正在分析缓存命中率",
          steps: [{ label: "拉取指标", status: "running" }],
        },
        unknownSubmission: null,
        reconciling: false,
        resolvingApproval: {},
        answeringPrompt: {},
        streamDisconnected: true,
        expiredService: { provider: "chat-hub", label: "团队消息" },
        steeredMsgIds: new Set(["m_steer"]),
        onReconnectStream: vi.fn(),
        onReauthExpiredService: vi.fn(),
        onDismissExpiredService: vi.fn(),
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
    expect(dynamicHtml).toContain("实时插话纠偏");
    expect(dynamicHtml).toContain("bot-approval-settled-line");
    expect(dynamicHtml).toContain("bot-diff-line is-add");
    expect(dynamicHtml).toContain("bot-diff-line is-del");
    expect(dynamicHtml).toContain("bot-fold-fade");
    expect(dynamicHtml).toContain("bot-stream-cursor");
    expect(dynamicHtml).toContain('data-testid="bot-ws-disconnected-notice"');
    expect(dynamicHtml).toContain('data-testid="bot-expired-service-notice"');
    expect(dynamicHtml).toContain("重新授权团队消息");

    // 3. B2 waking 居中唤醒态（不阻塞输入）
    const wakingHtml = renderZh(
      createElement(BotMessages, {
        bot: sampleBot({ computerState: "waking" }),
        messages: [],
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
    expect(wakingHtml).toContain('data-testid="bot-waking-stage"');
    expect(wakingHtml).toContain("正在唤醒专属云端电脑");

    // 4. B1 14-Bot 扩容：3 级轻分组（需要审批 / 运行中 / 空闲）+ 自动常显搜索框
    const manyBots = [
      sampleBot({ id: "b1", name: "协同管家", pendingApprovalCount: 1, activeRoutineCount: 0 }),
      sampleBot({ id: "b2", name: "发布值班", pendingApprovalCount: 0, computerState: "working" }),
      ...Array.from({ length: 6 }, (_, i) =>
        sampleBot({
          id: `b_idle_${i}`,
          name: `待命助手 ${i}`,
          computerState: "idle",
          pendingApprovalCount: 0,
          activeRoutineCount: 0,
        }),
      ),
    ];
    const scaledSidebarHtml = renderZh(
      createElement(BotRoster, {
        signedIn: true,
        user: stubModel().user,
        gatewayStatus: stubModel().gatewayStatus,
        connectorDescriptors: stubModel().connectorDescriptors,
        connectors: stubModel().connectors,
        bots: manyBots,
        pendingApprovalTotal: 1,
        selectedBotId: "b1",
        activeView: "chat",
        onSelectBot: vi.fn(),
        onOpenInbox: vi.fn(),
        onCreate: vi.fn(),
        onOpenServices: vi.fn(),
        onOpenAccount: vi.fn(),
        onReconnectStream: vi.fn(),
      }),
    );
    expect(scaledSidebarHtml).toContain('data-testid="bot-sidebar-search"');
    expect(scaledSidebarHtml).toContain('data-testid="bot-roster-group-pending"');
    expect(scaledSidebarHtml).toContain('data-testid="bot-roster-group-active"');
    expect(scaledSidebarHtml).toContain('data-testid="bot-roster-group-standby"');
    // 名称下只展示 Bot 简介，避免把聊天内容带进列表。
    expect(scaledSidebarHtml).toContain("后台调研并产出结构化简报");
    expect(scaledSidebarHtml).not.toContain("bot-list-item-preview");
    expect(scaledSidebarHtml).not.toContain("已完成首轮调研");
    // 待你拍板、分组标题与 Bot 列表行统一位于同一滚动列表内并使用等宽右对齐计数，保证右侧数字严格成垂线。
    expect(scaledSidebarHtml.indexOf("bot-list scrollbar-on-hover")).toBeLessThan(
      scaledSidebarHtml.indexOf('data-testid="bot-inbox-nav-btn"'),
    );
    expect(scaledSidebarHtml).toContain("bot-sidebar-count is-warning");
    expect(scaledSidebarHtml).toContain('data-testid="bot-row-approval-count-b1"');

    // 5. B1 电脑 Tab 常驻保活开关 + 极轻下划线 Tab
    const computerInspectorHtml = renderZh(
      createElement(BotInspectorPane, {
        bot: sampleBot({ keepAlive: true }),
        model: stubModel(),
        tab: "computer",
        onTabChange: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(computerInspectorHtml).toContain('data-variant="line"');
    expect(computerInspectorHtml).toContain('data-testid="bot-computer-keepalive-switch"');

    // 6. C1 10 秒新建 Bot 上岗仪式：一屏展示模板胶囊与本机电脑授权胶囊
    const createDialogHtml = renderZh(
      createElement(CreateBotCeremonyForm, {
        initialCount: 1,
        connectorDescriptors: stubModel().connectorDescriptors,
        connectors: stubModel().connectors,
        userDevices: [
          {
            id: "dev_mbp",
            userId: "u_1",
            name: "MacBook Pro",
            hostname: "mbp.local",
            os: "darwin",
            arch: "arm64",
            maxSandboxMode: "workspace-write",
            allowedDirs: ["/workspace"],
            projects: [],
            online: true,
            lastSeenAt: 2,
            createdAt: 1,
            updatedAt: 2,
          },
        ],
        onCancel: vi.fn(),
        onCreate: vi.fn(async () => sampleBot()),
      }),
    );
    expect(createDialogHtml).toContain("开始共事");
    expect(createDialogHtml).toContain("暂不创建");
    expect(createDialogHtml).toContain("bot-ceremony-identity-card");
    expect(createDialogHtml).toContain("bot-ceremony-tpl-grid");
    expect(createDialogHtml).toContain("团队消息（发前审批）");
    expect(createDialogHtml).toContain('data-testid="create-bot-device-grant-dev_mbp"');

    // 无连接器声明且无设备时，不渲染平台授权徽标
    const emptyCreateHtml = renderZh(
      createElement(CreateBotCeremonyForm, {
        initialCount: 0,
        connectorDescriptors: [],
        connectors: {},
        userDevices: [],
        onCreate: vi.fn(async () => sampleBot()),
      }),
    );
    expect(emptyCreateHtml).not.toContain("bot-ceremony-grant-badge");
  });

  it("renders Codex review regressions: device loading/error, partial grant retry/verify, and inspector watches", () => {
    // 1. 新建弹窗设备加载态、失败重试态、部分授权失败/未知态（禁止静默关闭）
    const loadingDevicesHtml = renderZh(
      createElement(CreateBotCeremonyForm, {
        initialCount: 0,
        connectors: stubModel().connectors,
        userDevices: [],
        devicesLoadState: "loading",
        onCreate: vi.fn(async () => sampleBot()),
      }),
    );
    expect(loadingDevicesHtml).toContain('data-testid="create-bot-devices-loading"');

    const errorDevicesHtml = renderZh(
      createElement(CreateBotCeremonyForm, {
        initialCount: 0,
        connectors: stubModel().connectors,
        userDevices: [],
        devicesLoadState: "error",
        onReloadDevices: vi.fn(),
        onCreate: vi.fn(async () => sampleBot()),
      }),
    );
    expect(errorDevicesHtml).toContain('data-testid="create-bot-devices-error"');
    expect(errorDevicesHtml).toContain('data-testid="create-bot-devices-retry"');

    const grantStepHtml = renderZh(
      createElement(CreateBotCeremonyForm, {
        initialCount: 0,
        grantStep: {
          bot: { id: "bot_new", name: "值班助手" },
          results: [
            { deviceId: "dev_ok", deviceName: "Mac Studio", status: "granted" },
            {
              deviceId: "dev_fail",
              deviceName: "MacBook Pro",
              status: "failed",
              error: "设备已离线",
            },
            { deviceId: "dev_unk", deviceName: "Linux 节点", status: "unknown" },
          ],
          busyDeviceId: null,
          verifying: false,
          onRetryDevice: vi.fn(),
          onVerifyAll: vi.fn(),
          onEnterChat: vi.fn(),
        },
        onCreate: vi.fn(async () => sampleBot()),
      }),
    );
    expect(grantStepHtml).toContain('data-testid="create-bot-grant-results"');
    expect(grantStepHtml).toContain('data-testid="create-bot-grant-retry-dev_fail"');
    expect(grantStepHtml).toContain('data-testid="create-bot-grant-verify-dev_unk"');
    expect(grantStepHtml).toContain('data-testid="create-bot-grant-enter-chat"');

    // 2. 右侧检查器“任务”页展示正在监听的外部协同与平台监听，支持聚焦高亮、检查、拟回复与停止
    const watchModel = stubModel({
      threadsByBot: {
        bot_research: [
          {
            id: "w_ch_1",
            botId: "bot_research",
            channel: "external_dm",
            peerName: "林晓",
            status: "replied",
            purpose: "同步发布窗口",
            replySummary: "明天下午三点可以发",
            sentAt: 1000,
            updatedAt: 2000,
          },
        ],
      },
      activeWatchesByBot: {
        bot_research: [
          {
            id: "w_dp_1",
            botId: "bot_research",
            ownerUserId: "u_1",
            provider: "deploy-hub",
            watchKind: "release_status",
            externalRefId: "REL-882",
            targetSummary: "发布单 #882",
            lastStatus: "灰度 30% 观察中",
            active: true,
            revision: 1,
            startedAt: 1000,
            updatedAt: 2000,
            expiresAt: 9999999999999,
          },
        ],
      },
    });
    const routinesHtml = renderZh(
      createElement(BotInspectorPane, {
        bot: sampleBot(),
        model: watchModel,
        tab: "routines",
        focusWatchId: "w_dp_1",
        onTabChange: vi.fn(),
        onDraftFollowUp: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(routinesHtml).toContain('data-testid="inspector-watches-section"');
    expect(routinesHtml).toContain('data-testid="inspector-watch-w_ch_1"');
    expect(routinesHtml).toContain('data-testid="inspector-watch-draft-w_ch_1"');
    expect(routinesHtml).toContain('data-testid="inspector-watch-stop-w_ch_1"');
    expect(routinesHtml).toContain('data-testid="inspector-watch-w_dp_1"');
    expect(routinesHtml).toContain("bot-inspector-card is-focused");
    expect(routinesHtml).toContain('data-testid="inspector-watch-check-w_dp_1"');
    expect(routinesHtml).toContain('data-testid="inspector-watch-stop-w_dp_1"');
  });
});
