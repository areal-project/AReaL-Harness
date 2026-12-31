import { expect, open, test } from "nsh/test";
import { localizedStatus } from "../shared/i18n";
import { retainedEditBadges } from "../features/chat/UserPromptEditPanel";
import { feedbackUnavailableReason } from "../features/chat/UserFeedbackBar";
import { quoteLimitNoticeText } from "../features/chat/SelectionQuoteBar";
import type { TimelineItem } from "../features/chat/types";

test("pure UI helpers extract retained badges, availability messages and quote limit notices", () => {
  const item = {
    id: "u1",
    type: "userMessage",
    text: "hello",
    content: [
      { type: "text", text: "hello" },
      { type: "text", text: "ctx", mcpContent: { uri: "mcp://docs" } },
      { type: "image", url: "file:///a.png", name: "spec.png" },
    ],
  } as unknown as TimelineItem;
  expect(retainedEditBadges(item).map((b) => `${b.kind}:${b.label}`)).toEqual([
    "mcp:MCP #1",
    "attachment:spec.png",
  ]);

  expect(
    feedbackUnavailableReason({
      enabled: true,
      connected: true,
      opted_in: false,
      installation: null,
      account: null,
      destination: null,
    }),
  ).toContain("opt-in");
  expect(
    feedbackUnavailableReason({
      enabled: true,
      connected: true,
      opted_in: true,
      installation: null,
      account: null,
      destination: null,
    }),
  ).toBe(undefined);

  expect(quoteLimitNoticeText("duplicate")).toContain("already quoted");
  expect(quoteLimitNoticeText("single")).toContain("8,000");
  expect(quoteLimitNoticeText("count")).toContain("8 quotes");
  expect(quoteLimitNoticeText("total")).toContain("16,000");
  expect(quoteLimitNoticeText("added")).toBe(undefined);
});

test("inline edit flow preserves draft, locks on UNKNOWN without resending, and reconciles via Check status", async () => {
  const app = await open("./visual/chatAdvancedScenes.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    host: { params: { scene: "probe-edit-unknown" } },
  });

  await app.waitFor("id:chat.edit.trigger.question");
  await app.press("id:chat.edit.trigger.question");
  await app.waitFor("id:chat.edit.panel");
  await app.type("id:chat.edit.input", " updated");
  await app.press("id:chat.edit.submit");

  // 丢响应后进入 UNKNOWN：必须禁止重发并展示 Check status 按钮
  await app.waitFor("id:chat.edit.unknownBanner");
  await app.waitFor("id:chat.edit.checkStatus");
  expect(app.accessibility("id:chat.edit.submit")?.disabled).toBe(true);
  expect(app.accessibility("id:chat.edit.cancel")?.disabled).toBe(true);
  expect(app.texts().some((t) => t.includes("writes=1;"))).toBe(true);

  // 点击 Check status 核对原回执，不得产生第二次写请求
  await app.press("id:chat.edit.checkStatus");
  await app.waitUntil(() => app.texts().some((t) => t.includes("edited=turn-edited-confirmed")));
  expect(app.texts().some((t) => t.includes("writes=1;"))).toBe(true);
  expect(app.count("id:chat.edit.unknownBanner")).toBe(0);
});

test("fork disables inherited turns, displays read-only frozen prefix and performs one-shot handoff", async () => {
  const app = await open("./visual/chatAdvancedScenes.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    host: { params: { scene: "probe-fork-inherited" } },
  });

  await app.waitFor("id:chat.inherited.header");
  await app.waitFor("id:chat.inherited.readonlyBadge");
  await app.waitFor("id:chat.inherited.turn.previous");
  expect(app.texts().some((t) => t.includes("Explore the repo"))).toBe(true);
  // 继承轮次严禁提供分叉入口
  expect(app.count("id:chat.fork.trigger.previous")).toBe(0);

  // 自有完成轮次可分叉并一次性移交
  await app.waitFor("id:chat.fork.trigger.turn");
  await app.press("id:chat.fork.trigger.turn");
  await app.waitUntil(() => app.texts().some((t) => t.includes("handoff:forked-child-thread")));
});

test("fork definite Host rejection surfaces dismissible error without showing unconfirmed banner", async () => {
  const app = await open("./visual/chatAdvancedScenes.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    host: { params: { scene: "probe-fork-rejected" } },
  });

  await app.waitFor("id:chat.fork.trigger.turn");
  await app.press("id:chat.fork.trigger.turn");
  await app.waitFor("id:chat.fork.errorBanner");
  expect(app.count("id:chat.fork.unknownBanner")).toBe(0);
  expect(app.accessibility("id:chat.fork.trigger.turn")?.disabled).toBe(false);
  expect(app.texts().some((t) => t.includes("Could not fork conversation"))).toBe(true);
  expect(app.texts().some((t) => t.includes("Command failed on Host."))).toBe(true);

  await app.press("id:chat.fork.dismissError");
  await app.waitUntil(() => app.count("id:chat.fork.errorBanner") === 0);
  expect(localizedStatus("Could not fork conversation", "zh-CN")).toBe("无法创建会话分支");
  expect(localizedStatus("Fork request was rejected.", "zh-CN")).toBe("分支请求已被拒绝。");
  expect(localizedStatus("COMMAND_FAILED", "zh-CN")).toBe("命令执行失败。");
});

test("fork genuine UNKNOWN error preserves unconfirmed recovery banner without silent replay", async () => {
  const app = await open("./visual/chatAdvancedScenes.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    host: { params: { scene: "probe-fork-unknown" } },
  });

  await app.waitFor("id:chat.fork.trigger.turn");
  await app.press("id:chat.fork.trigger.turn");
  await app.waitFor("id:chat.fork.unknownBanner");
  expect(app.count("id:chat.fork.errorBanner")).toBe(0);
  expect(app.accessibility("id:chat.fork.trigger.turn")?.disabled).toBe(true);
  expect(app.texts().some((t) => t.includes("writes=1;"))).toBe(true);

  await app.press("id:chat.fork.checkStatus");
  await app.waitUntil(() => app.texts().some((t) => t.includes("handoff:forked-child-thread")));
  expect(app.texts().some((t) => t.includes("writes=1;"))).toBe(true);
  expect(app.count("id:chat.fork.unknownBanner")).toBe(0);
});

test("feedback degrades gracefully when not opted in, disables inherited turns, and reconciles UNKNOWN submit without replay", async () => {
  const unavailApp = await open("./visual/chatAdvancedScenes.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    host: { params: { scene: "probe-feedback-unavailable" } },
  });
  await unavailApp.waitFor("id:chat.feedback.unavailable.answer");
  expect(unavailApp.accessibility("id:chat.feedback.up.answer")?.disabled).toBe(true);
  expect(unavailApp.accessibility("id:chat.feedback.down.answer")?.disabled).toBe(true);
  // 继承轮次绝不渲染反馈控件
  expect(unavailApp.count("id:chat.feedback.root.initial")).toBe(0);

  const app = await open("./visual/chatAdvancedScenes.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    host: { params: { scene: "probe-feedback" } },
  });
  await app.waitFor("id:chat.feedback.up.answer");
  await app.waitUntil(() => app.accessibility("id:chat.feedback.up.answer")?.disabled === false);
  await app.press("id:chat.feedback.up.answer");
  await app.waitFor("id:chat.feedback.panel.answer");

  // 切换为点踩并填写理由
  await app.press("id:chat.feedback.down.answer");
  await app.type("id:chat.feedback.reason.answer", "Needs cleaner docs");
  await app.press("id:chat.feedback.submit.answer");

  // 提交丢包后进入 UNKNOWN 核对态，禁止重发
  await app.waitFor("id:chat.feedback.unknownBanner.answer");
  await app.press("id:chat.feedback.checkStatus.answer");
  await app.waitFor("id:chat.feedback.submitted.answer");
  // prepare + submit 共 2 次写，核对不新增写操作
  expect(app.texts().some((t) => t.includes("writes=2;reconciles=1;"))).toBe(true);
});

test("turn navigation rail highlights active turn, jumps on click and usage popover shows metrics without NaN", async () => {
  const app = await open("./visual/chatAdvancedScenes.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    host: { params: { scene: "probe-rail" } },
  });

  await app.waitFor("id:chat.rail");
  await app.waitFor("id:chat.rail.item.previous");
  await app.waitFor("id:chat.rail.item.turn");
  expect(app.accessibility("id:chat.rail.item.turn")?.selected).toBe(true);

  await app.press("id:chat.rail.item.previous");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("jump=previous@chat.turn/previous/initial")),
  );
  expect(app.accessibility("id:chat.rail.item.previous")?.selected).toBe(true);

  // 打开用量弹层并校验无 NaN
  await app.press("id:chat.usage.trigger.turn");
  await app.waitFor("id:chat.usage.popover.turn");
  const allTexts = app.texts();
  expect(allTexts.some((t) => t.includes("60.0 tok/s"))).toBe(true);
  expect(allTexts.some((t) => t.includes("fixture / example"))).toBe(true);
  expect(allTexts.some((t) => t.includes("NaN"))).toBe(false);
});

test("selection quote bar attaches to composer, reports duplicate limit, and hands off quote to side chat", async () => {
  const app = await open("./visual/chatAdvancedScenes.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    host: { params: { scene: "probe-quote" } },
  });

  await app.waitFor("id:chat.quote.bar");
  await app.press("id:chat.quote.toComposer");
  await app.waitFor("id:chat.quote.references");
  expect(app.texts().some((t) => t.includes("1 quote attached"))).toBe(true);

  // 重复选中同一片段 -> 展示去重提示
  await app.press("id:probe.reselect");
  await app.waitFor("id:chat.quote.bar");
  await app.press("id:chat.quote.toComposer");
  await app.waitFor("id:chat.quote.feedback");
  expect(app.texts().some((t) => t.includes("already quoted"))).toBe(true);

  // 转交旁聊追问
  await app.press("id:chat.quote.toSide");
  await app.waitUntil(() => app.texts().some((t) => t.includes("side=> Run the tests.")));
});

test("model trajectory inspector renders model, thinking, tool call/result and upload status", async () => {
  const app = await open("./visual/chatAdvancedScenes.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
    host: { params: { scene: "probe-trajectory" } },
  });

  await app.waitFor("id:chat.trajectory.inspector");
  await app.waitFor("id:chat.trajectory.steps");
  await app.waitFor("id:chat.trajectory.step.tool:call");
  await app.waitFor("id:chat.trajectory.step.tool:result");
  await app.waitFor("id:chat.trajectory.record.rec-upload-1");
  const texts = app.texts();
  expect(texts.some((t) => t.includes("Checking the setup instructions."))).toBe(true);
  expect(texts.some((t) => t.includes("read_file"))).toBe(true);
  expect(texts.some((t) => t.includes("uploaded"))).toBe(true);
  expect(texts.some((t) => t.includes("NaN"))).toBe(false);
});

for (const theme of ["light", "dark"] as const) {
  for (const scene of [
    "chat-advanced-edit-fork",
    "chat-advanced-usage-feedback-rail",
    "chat-advanced-trajectory-quote",
  ] as const) {
    test(`visual scene ${scene} renders cleanly (${theme})`, async () => {
      const app = await open("./visual/chatAdvancedScenes.tsx", {
        platform: "macos",
        width: 1120,
        height: 860,
        colorScheme: theme,
        host: { params: { scene } },
      });
      await app.waitFor(`id:scene.${scene}`);
      expect(app.texts().some((t) => t.includes("NaN"))).toBe(false);
    });
  }
}

test("rail uses live locale for continuation labels while keeping user prompts verbatim", async () => {
  const app = await open("./ContinuationRailProbe.tsx", { platform: "macos", width: 400, height: 600, clock: {} });
  await app.waitFor("id:chat.rail.item.resume");
  const name = (id: string) => app.accessibility("id:chat.rail.item." + id)?.name;
  expect(name("resume")).toBe("Turn 2: Continue turn 1 · Read the guide");
  expect(name("missing")).toBe("Turn 3: Continue execution");
  expect(name("goal")).toBe("Turn 4: Automatic goal continuation");
  expect(name("user")).toBe("Turn 5: 继续第 8 轮");
  for (const id of ["resume", "missing", "goal"]) {
    expect(/\p{Script=Han}/u.test(name(id)!)).toBe(false);
    await app.hover("id:chat.rail.item." + id);
    await app.clock!.runFor(600);
    expect(app.texts()).toContain(name(id)!);
  }
  await app.press("id:zh");
  expect(app.texts()).toContain("继续第 1 轮 · Read the guide");
  expect(app.texts()).toContain("目标自动继续");
  expect(app.texts()).toContain("继续执行");
  expect(app.texts()).toContain("继续第 8 轮");
});

test("real localHostTransport fork rejection envelope renders specific bilingual reasons through ForkErrorNotice", async () => {
  const app = await open("./ForkRejectionProbe.tsx", {
    platform: "macos",
    width: 900,
    height: 640,
  });
  await app.waitFor("id:probe.ready");
  await app.waitFor("id:chat.fork.trigger.turn");

  const cases = [
    {
      reason: "MODEL_CONTEXT_INCOMPATIBLE",
      en: "The selected model's context window is too small for this conversation.",
      zh: "当前模型的上下文窗口不足，无法承载此会话。",
    },
    {
      reason: "ANCHOR_NOT_FOUND",
      en: "The selected turn could not be found. Refresh and try again.",
      zh: "未找到所选轮次，请刷新后重试。",
    },
    {
      reason: "THREAD_ARCHIVED",
      en: "This conversation is archived and cannot be modified.",
      zh: "当前会话已归档，无法继续操作。",
    },
  ] as const;

  for (const item of cases) {
    await app.press("id:probe.locale.en");
    await app.press(`id:probe.reason.${item.reason}`);
    await app.press("id:chat.fork.trigger.turn");
    await app.waitFor("id:chat.fork.errorBanner");
    expect(app.count("id:chat.fork.unknownBanner")).toBe(0);
    expect(app.accessibility("id:chat.fork.trigger.turn")?.disabled).toBe(false);

    const enTexts = app.texts();
    expect(enTexts.some((t) => t.includes("Could not fork conversation"))).toBe(true);
    expect(enTexts.some((t) => t.includes(item.en))).toBe(true);
    expect(enTexts.some((t) => t.includes("Could not complete this operation."))).toBe(false);
    expect(enTexts.some((t) => t === item.reason)).toBe(false);

    await app.press("id:probe.locale.zh");
    await app.waitUntil(() => app.texts().some((t) => t.includes(item.zh)));
    const zhTexts = app.texts();
    expect(zhTexts.some((t) => t.includes("无法创建会话分支"))).toBe(true);
    expect(zhTexts.some((t) => t.includes(item.zh))).toBe(true);
    expect(zhTexts.some((t) => t.includes("未能完成此操作。"))).toBe(false);

    await app.press("id:chat.fork.dismissError");
    await app.waitUntil(() => app.count("id:chat.fork.errorBanner") === 0);
  }
});

test("all public Host workbench rejection reasons localize specifically in en and zh-CN while unknown codes keep generic fallback", () => {
  const publicReasons = [
    "THREAD_ARCHIVED",
    "MODEL_CONTEXT_INCOMPATIBLE",
    "MODEL_MODALITY_INCOMPATIBLE",
    "SOURCE_KIND_UNSUPPORTED",
    "ANCHOR_NOT_FOUND",
    "TURN_NOT_TERMINAL",
    "HISTORY_UNRESOLVED",
    "HISTORY_INTEGRITY",
    "PROFILE_NOT_SUPPORTED",
    "WORKSPACE_READ_UNAVAILABLE",
    "STALE_SELECTION",
    "SELECTION_TOO_LARGE",
    "SIDE_POLICY_VIOLATION",
    "MODEL_REASONING_EFFORT_UNSUPPORTED",
    "INPUT_LIMIT_EXCEEDED",
    "EXECUTION_CONFIGURATION_UNAVAILABLE",
    "CREDENTIAL_UNAVAILABLE",
    "MODEL_CREDENTIAL_UNAVAILABLE",
    "UNSUPPORTED_PROFILE",
    "TOOL_HOST_UNAVAILABLE",
    "SERVICE_BUSY",
    "PERMISSION_DENIED",
  ] as const;

  for (const code of publicReasons) {
    const en = localizedStatus(code, "en");
    const zh = localizedStatus(code, "zh-CN");
    expect(en).not.toBe("Could not complete this operation.");
    expect(en).not.toBe(code);
    expect(zh).not.toBe("未能完成此操作。");
    expect(zh).not.toBe(code);
    expect(/[\u4e00-\u9fff]/.test(zh)).toBe(true);
  }

  expect(localizedStatus("UNRECOGNIZED_FUTURE_CODE", "en")).toBe("Could not complete this operation.");
  expect(localizedStatus("UNRECOGNIZED_FUTURE_CODE", "zh-CN")).toBe("未能完成此操作。");
});

test("selection quote docks between transcript and composer and clears on deselect", async () => {
  const app = await open("./visual/SwarmApp.tsx", {
    platform: "macos", width: 1140, height: 1050, storage: { scene: "stream" },
  });
  const answer = "text:The test architecture includes unit and integration tests for each project.";
  await app.waitFor(answer);
  const top = app.layout("id:chat.list")!.y;
  await app.wheel("id:chat.list", { y: -120 });
  expect(app.count("id:chat.jumpToBottom")).toBe(0);
  await app.drag(answer, { x: -110 });
  await app.waitFor("id:chat.quote.bar");
  const bar = app.layout("id:chat.quote.bar")!, list = app.layout("id:chat.list")!;
  expect(list.y).toBe(top);
  expect(bar.height > 0 && bar.height <= 48).toBe(true);
  expect(bar.y >= list.y + list.height - 1).toBe(true);
  expect(bar.y + bar.height <= app.layout("id:composer.card")!.y + 1).toBe(true);
  await app.drag(answer, { x: 0 });
  expect(app.count("id:chat.quote.bar")).toBe(0);
});
