import { expect, open, test, type LayoutTreeNode } from "nsh/test";
import {
  catalogSupportsGoals,
  canInlineEditQueueItem,
  composeFinalMessageText,
  computeModeRestrictions,
  contextUnavailableText,
  createPastedBlockId,
  effortLabel,
  formatTokenCount,
  providerDisplayName,
  queueItemHasAttachments,
  queueItemPreviewText,
  replaceTriggerRange,
} from "../features/chat/composer/uiHelpers";
import { makeComposerCatalog } from "./visual/composerFixtures";
import { triggerAt } from "../features/chat/composer/catalog";

test("composer uiHelpers enforce mode restrictions, trigger replacement and lossless paste merge", () => {
  const restRunning = computeModeRestrictions({ running: true, goalsSupported: true });
  expect(Boolean(restRunning.planDisabledReason)).toBe(true);
  expect(Boolean(restRunning.goalDisabledReason)).toBe(true);

  const restAttachments = computeModeRestrictions({
    hasAttachments: true,
    goalsSupported: true,
  });
  expect(restAttachments.planDisabledReason).toBe(undefined);
  expect(restAttachments.goalDisabledReason?.includes("text only")).toBe(true);

  const restSide = computeModeRestrictions({ isSideConversation: true, goalsSupported: true });
  expect(restSide.planDisabledReason?.includes("side")).toBe(true);
  expect(restSide.goalDisabledReason?.includes("side")).toBe(true);

  const trig = triggerAt("Check @ChatFeat next", 15)!;
  expect(replaceTriggerRange("Check @ChatFeat next", trig, "@ChatFeature.tsx ")).toEqual({
    text: "Check @ChatFeature.tsx  next",
    cursor: 23,
  });

  const merged = composeFinalMessageText(
    "Review this log",
    [{ id: "p1", kind: "pasted-text", text: "raw\nmultiline\nblock" }],
    [
      { key: "file:src/a.ts", kind: "file", id: "src/a.ts", label: "src/a.ts" },
      { key: "skill:sk-1", kind: "skill", id: "sk-1", label: "verify", revision: "rev-2" },
    ],
  );
  expect(merged).toBe(
    "@src/a.ts $verify (skill:sk-1@rev-2)\n\nReview this log\n\nraw\nmultiline\nblock",
  );

  expect(canInlineEditQueueItem({ input: [{ type: "text", text: "ok" }] })).toBe(true);
  expect(canInlineEditQueueItem({ input: [{ type: "text", text: "ok" }], hasAttachments: true })).toBe(false);
  expect(canInlineEditQueueItem({ input: [{ type: "text", text: "ok" }, { type: "image" }] })).toBe(false);
  expect(queueItemHasAttachments({ input: [{ type: "text", text: "ok" }, { type: "image" }] })).toBe(true);
  expect(queueItemPreviewText({ input: [{ type: "localImage" }] })).toBe("Image");
  expect(canInlineEditQueueItem({ input: [{ type: "text", text: "a".repeat(512) }, { type: "text", text: "b".repeat(512) }] })).toBe(true);
  expect(canInlineEditQueueItem({ input: [{ type: "text", text: "a".repeat(512) }, { type: "text", text: "b".repeat(513) }] })).toBe(false);
  expect(canInlineEditQueueItem({ input: [{ type: "text", text: "ok" }], truncated: true })).toBe(false);
  expect(providerDisplayName("openai")).toBe("OpenAI");
  expect(providerDisplayName("anthropic")).toBe("Anthropic");
  expect(createPastedBlockId() === createPastedBlockId()).toBe(false);
  expect(formatTokenCount(84_000)).toBe("84.0k");
  expect(effortLabel("xhigh")).toBe("XHigh");
  expect(contextUnavailableText("instructionBasisChanged").length).toBeGreaterThan(10);
});

test("Composer active controls: model/effort/fast, empty-models jump, permission menu, Plan approve, ContextMeter unavailable/ready/unlimited, /side & /compact", async () => {
  const app = await open("./ComposerUIProbe.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
  });

  // 1. 模型弹层：按 Provider 分组、搜索过滤、展示不可用原因
  await app.waitFor("id:composer.modelMenu");
  await app.press("id:composer.modelMenu");
  await app.waitFor("id:composer.modelPopover");
  await app.waitFor("id:composer.modelGroup.openai");
  await app.waitFor("id:composer.modelGroup.anthropic");
  expect(app.texts().some((t) => t === "OpenAI")).toBe(true);
  expect(app.texts().some((t) => t === "Anthropic")).toBe(true);
  await app.waitFor("id:composer.modelUnavailable.anthropic.claude-legacy-3");
  const unavailable = app.layout("id:composer.modelOption.anthropic.claude-legacy-3")!;
  const reason = app.layout("id:composer.modelUnavailable.anthropic.claude-legacy-3")!;
  expect(reason.y >= unavailable.y + unavailable.height / 2).toBe(true);
  expect(reason.y + reason.height <= unavailable.y + unavailable.height).toBe(true);
  expect(app.viewStyle("id:composer.modelSearch")?.borderWidths?.some(width => width > 0) ?? false).toBe(false);
  expect(app.viewStyle("id:composer.modelSearch")?.boxShadow?.length ?? 0).toBe(0);
  expect(app.texts().some((t) => t.includes("Quota exceeded"))).toBe(true);
  expect(app.texts().some((t) => t.includes("quota_exceeded"))).toBe(false);
  expect(app.accessibility("id:composer.modelOption.anthropic.claude-legacy-3")?.disabled).toBe(
    true,
  );
  expect(app.count("id:composer.sendShortcutGroup")).toBe(0);

  // 搜索过滤仅剩 anthropic
  await app.type("id:composer.modelSearch", "claude");
  await app.waitUntil(() => app.count("id:composer.modelGroup.openai") === 0);
  await app.waitFor("id:composer.modelGroup.anthropic");
  await app.keyboard.press("escape");

  // 打开独立权限菜单：核对双行说明与 fullAccess 禁用降级，切换至 autoReview
  await app.press("id:composer.permissionMenu");
  await app.waitFor("id:composer.permissionPopover");
  expect(app.accessibility("id:composer.permission.fullAccess")?.disabled).toBe(true);
  await app.waitFor("id:composer.permissionNotice");
  await app.press("id:composer.permission.autoReview");
  await app.waitUntil(() => app.count("id:composer.permissionPopover") === 0);

  // 2. ContextMeter：外层 ready 内 unavailable 展示可读说明（不暴露裸枚举名、不显示 0%），切 ready 展示 42% + 分类明细，切 window=0 展示 Unlimited
  await app.press("id:composer.contextMeter");
  await app.waitFor("id:composer.contextPopover");
  await app.waitFor("id:composer.context.unavailable");
  expect(app.texts().some((t) => t.includes("Context estimate unavailable"))).toBe(true);
  expect(app.texts().some((t) => t.includes("instructionBasisChanged"))).toBe(false);

  await app.press("id:probe.usage.ready");
  await app.waitUntil(() => app.count("id:composer.contextPopover") === 0);
  await app.press("id:composer.contextMeter");
  await app.press("id:composer.contextPopover.refresh");
  await app.waitFor("id:composer.context.ready");
  expect(app.texts().some((t) => t.includes("42%"))).toBe(true);
  expect(app.texts().some((t) => t.includes("Tool Schemas"))).toBe(true);

  await app.press("id:probe.usage.unlimited");
  await app.waitUntil(() => app.count("id:composer.contextPopover") === 0);
  await app.press("id:composer.contextMeter");
  await app.press("id:composer.contextPopover.refresh");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Unlimited")));
  await app.press("id:composer.contextPopover.close");

  // 3. Plan 模式批准条：输入草稿时保留并禁用批准操作，清空后点击 Approve & Execute 退出只读并执行
  await app.waitFor("id:composer.planApproveBar");
  await app.type("id:composer.input", "revise plan");
  await app.waitFor("Clear the draft to approve this plan.");
  expect(app.enabled("id:composer.planApprove")).toBe(false);
  expect(app.enabled("id:composer.planApprove.exit")).toBe(true);
  await app.clear("id:composer.input");
  await app.waitFor("id:composer.planApproveBar");
  await app.press("id:composer.planApprove");
  await app.waitUntil(() => app.count("id:composer.planApproveBar") === 0);

  // 4. `/side` 与 `/compact` 走 Stage A 真实控制器
  await app.type("id:composer.input", "/side explain auth boundary");
  await app.press("id:composer.send");
  await app.waitUntil(() => app.texts().some((t) => t.includes("opened:side:side-thread-42")));

  await app.type("id:composer.input", "/compact");
  await app.press("id:composer.send");
  await app.waitFor("id:composer.infoNotice");

  // 5. 空模型目录 -> 一键跳转 Models 设置页
  await app.press("id:probe.mode.empty");
  await app.waitFor("id:composer.modelMenu");
  await app.press("id:composer.modelMenu");
  await app.waitFor("id:composer.modelCatalog.empty");
  await app.press("id:composer.openModelsSettings");
  await app.waitUntil(() => app.texts().some((t) => t.includes("opened:models-settings")));
});

test("Composer busy queue, draft-dependent Stop and Send, @ trigger, pasted-text expand, and cross-remount receipt recovery", async () => {
  const app = await open("./ComposerUIProbe.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
  });

  await app.press("id:probe.mode.busy");
  await app.waitFor("id:composer.queueBar");

  // 运行中空输入只显示停止按钮，有草稿时允许继续排队。
  await app.waitFor("id:composer.interrupt");
  expect(app.count("id:composer.send")).toBe(0);
  await app.type("id:composer.input", "next");
  expect(app.enabled("id:composer.send")).toBe(true);
  expect(app.count("id:composer.interrupt")).toBe(1);
  await app.clear("id:composer.input");
  expect(app.count("id:composer.busyMode")).toBe(0);

  // Shift-Left Anti Box-in-Box Invariant (Option 4A): fused queue tray has no 4-sided box border and zero per-row borders.
  const queueBarBorders = app.viewStyle("id:composer.queueBar")?.borderWidths ?? [0, 0, 0, 0];
  expect(queueBarBorders.filter((w) => w > 0).length).toBeLessThanOrEqual(1);
  expect(queueBarBorders[0] ?? 0).toBe(0);
  expect(queueBarBorders[1] ?? 0).toBe(0);
  expect(queueBarBorders[3] ?? 0).toBe(0);
  for (const qid of ["q-1", "q-2"]) {
    const rowBorders = app.viewStyle(`id:composer.queue.item.${qid}`)?.borderWidths ?? [];
    expect(rowBorders.every((w) => w === 0)).toBe(true);
  }
  expect(app.count("id:composer.queue.divider.q-1")).toBe(0);
  expect(app.count("id:composer.queue.divider.q-2")).toBe(1);

  // 短队列不展示 "Queued (N)" 标题栏与 Pause 按钮；带附件项 q-2 禁止行内编辑；文本项 q-1 可重排/编辑
  expect(app.count("id:composer.queue.pauseToggle")).toBe(0);
  expect(app.count("id:composer.queue.pausedBadge")).toBe(0);
  expect(app.texts().some((t) => t.startsWith("Queued ("))).toBe(false);
  expect(app.accessibility("id:composer.queue.edit.q-2")?.disabled).toBe(true);
  expect(app.accessibility("id:composer.queue.edit.q-1")?.disabled).toBe(false);
  await app.press("id:composer.queue.down.q-1");
  await app.press("id:composer.queue.edit.q-1");
  await app.waitFor("id:composer.queue.editInput.q-1");
  await app.type("id:composer.queue.editInput.q-1", "Updated queued check");
  await app.press("id:composer.queue.editSave.q-1");

  // [R2 P1-2] 粘贴块跨重挂载追加后无 ID 碰撞：展开第 1 块不得误删第 2 块，且正文逐字保留
  await app.press("id:probe.pasteLong");
  await app.waitFor("id:composer.pastedChip.0");
  await app.press("id:probe.remount");
  await app.waitFor("id:composer.pastedChip.0");
  await app.press("id:probe.pasteSecond");
  await app.waitFor("id:composer.pastedChip.1");
  await app.press("id:composer.pastedExpand.0");
  await app.waitUntil(() => (app.value("id:composer.input") ?? "").includes("line6 with plenty"));
  // 第 2 块仍完整留存，未因 ID 碰撞被过滤删除
  await app.waitFor("id:composer.pastedChip.0");
  await app.press("id:composer.pastedExpand.0");
  await app.waitUntil(() => (app.value("id:composer.input") ?? "").includes("second-6 distinct sibling block"));

  // 验证队列操作均通过真实 session.control 派发（含重排与编辑）
  await app.press("id:probe.dumpCalls");
  await app.waitUntil(() => app.texts().some((t) => t.includes("session.control:queueReorder")));
  expect(app.texts().some((t) => t.includes("session.control:queueUpdate"))).toBe(true);

  // `@` 触发候选面板（含 truncated 与 plugin error），选中后在顶部芯片条保留引用
  await app.type("id:composer.input", " @Chat");
  await app.waitFor("id:composer.candidateMenu");
  await app.waitFor("id:composer.candidateMenu.truncated");
  await app.waitFor("id:composer.candidateMenu.errors");
  await app.press("id:composer.candidate.file.clients/nsh/features/chat/ChatFeature.tsx");
  await app.waitFor("id:composer.refChip.file.clients/nsh/features/chat/ChatFeature.tsx");

  // An uncertain row pauses dispatch, including across remounts, while Enter and Send still capture.
  await app.press("id:composer.send");
  await app.waitFor("id:composer.local.unknown");
  expect(app.count("id:composer.submissionLock")).toBe(0);
  await app.waitFor("id:composer.submissionLock");
  expect(app.count("id:composer.send")).toBe(0);
  for (const text of ["3", "4", "5"]) {
    if (text === "4") {
      await app.press("id:probe.remount");
      await app.waitFor("id:composer.submissionLock");
    }
    await app.type("id:composer.input", text);
    expect(app.enabled("id:composer.send")).toBe(true);
    if (text === "4") await app.keyboard.press("enter");
    else await app.press("id:composer.send");
    expect(app.value("id:composer.input") ?? "").toBe("");
    expect(app.count("id:composer.local.waiting")).toBe(Number(text) - 2);
  }
  await app.press("id:probe.dumpCalls");
  expect(app.texts("id:probe.log").join("")).toContain("queued-1");
  expect(app.texts("id:probe.log").join("")).toContain("command.read");
  await app.type("id:composer.input", "keep this edit");
  await app.press("id:probe.receipt");
  await app.press("id:composer.submissionCheck");
  await app.waitUntil(() => app.count("id:composer.submissionLock") === 0);
  await app.waitUntil(() => app.texts("id:probe.log").join("").includes("follow-ups:3,4,5"));
  expect(app.count("id:composer.local.waiting")).toBe(0);
  expect(app.value("id:composer.input")).toBe("keep this edit");

  // 重挂载只显示原提交行，不能把已消费的正文还给编辑器。
  await app.press("id:probe.mode.lateClear");
  await app.waitFor("id:composer.input");
  await app.type("id:composer.input", "queued before remount");
  await app.press("id:composer.send");
  await app.waitFor("id:composer.local.active");
  expect(app.texts().includes("Syncing…")).toBe(false);
  expect(app.texts().some((t) => t.includes("queued before remount"))).toBe(true);
  await app.press("id:probe.remount");
  await app.waitFor("id:composer.local.active");
  expect(app.texts().includes("Syncing…")).toBe(false);
  expect(app.value("id:composer.input") ?? "").toBe("");
  await app.press("id:probe.releaseLateSend");
  await app.waitUntil(() => app.count("id:composer.local.active") === 0);
  await app.waitUntil(() => (app.value("id:composer.input") ?? "") === "");
});

test("unconfirmed Plan Mode keeps the draft and rejection never sends it with write access", async () => {
  const app = await open("./ComposerUIProbe.tsx", {
    platform: "macos", width: 1120, height: 860, host: { params: { rejectConfigureOnRead: true } },
  });
  await app.waitFor("id:composer.modeMenu");
  await app.press("id:composer.modeMenu");
  await app.press("id:composer.mode.planToggle");
  await app.waitUntil(() => app.enabled("id:composer.submissionCheck"));
  await app.type("id:composer.input", "Plan the migration");
  const sendEnabled = app.enabled("id:composer.send");
  await app.keyboard.press("enter");
  const waiting = app.count("id:composer.local.waiting");
  await app.press("id:composer.submissionCheck");
  await app.waitUntil(() => app.count("id:composer.submissionLock") === 0);
  expect(app.texts()).toContain("Rejected");
  await app.press("id:probe.dumpCalls");
  const calls = app.texts("id:probe.log").join("");
  expect(calls).toContain("session.control:configure");
  expect(calls).toContain("command.read");
  expect(calls.includes("sendTurn")).toBe(false);
  expect(calls.includes("session.send")).toBe(false);
  expect(sendEnabled).toBe(false);
  expect(waiting).toBe(0);
  expect(app.value("id:composer.input")).toBe("Plan the migration");
  expect(app.enabled("id:composer.send")).toBe(true);
});

for (const receipt of ["accepted", "rejected"]) {
  test("busy send automatically drains after original receipt is " + receipt, async () => {
    const app = await open("./ComposerUIProbe.tsx", {
      platform: "macos", width: 1120, height: 860, host: { params: { receipt } },
    });
    await app.press("id:probe.mode.busy");
    await app.waitFor("id:composer.interrupt");
    for (const text of ["2", "3", "4", "5"]) {
      await app.type("id:composer.input", text);
      await app.keyboard.press("enter");
      expect(app.value("id:composer.input") ?? "").toBe("");
    }
    expect(app.count("id:composer.local.unknown")).toBe(1);
    expect(app.count("id:composer.local.waiting")).toBe(3);
    await app.type("id:composer.input", "draft 6");
    await app.press("id:probe.receipt");
    await app.waitUntil(() => app.texts("id:probe.log").join("").includes("follow-ups:3,4,5"));
    expect(app.count("id:composer.local.unknown")).toBe(0);
    expect(app.count("id:composer.local.waiting")).toBe(0);
    expect(app.count("id:composer.local.queued")).toBe(receipt === "accepted" ? 4 : 3);
    expect(app.count("id:composer.local.failed")).toBe(receipt === "accepted" ? 0 : 1);
    expect(app.value("id:composer.input")).toBe("draft 6");
    await app.press("id:probe.dumpCalls");
    expect(app.texts("id:probe.log").join("")).toContain("queued-4");
    if (receipt === "rejected") {
      await app.press("text:Remove");
      expect(app.count("id:composer.local.failed")).toBe(0);
    }
  });
}

test("DraftComposer + WorktreeStarter: branch/env choose, UNKNOWN check -> created jump, and worktree cancel/fallback", async () => {
  const app = await open("./ComposerUIProbe.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
  });

  // 1. 创建回执也确认首发，切换时不能把已发送的原稿带入新线程。
  await app.press("id:probe.mode.draftUnknown");
  await app.waitFor("id:draft.composer.view");
  await app.type("id:draft.composer.input", "Launch draft with unknown recovery");
  await app.waitUntil(() => app.accessibility("id:draft.composer.send")?.disabled === false);
  await app.press("id:draft.composer.send");
  await app.waitFor("id:draft.phase.unknown");
  expect(app.accessibility("id:draft.composer.send")?.disabled).toBe(true);

  await app.press("id:draft.checkStatus");
  await app.waitUntil(() =>
    app.texts().some((t) => t === "created:thread-draft-new-1:"),
  );

  // 2. WorktreeStarter：分支搜索、选择分支与 Environment、查看进度、确认取消与 fallback 回原目录
  await app.press("id:probe.mode.draftWorktree");
  await app.press("id:draft.worktreeTrigger");
  await app.waitFor("id:draft.worktreePopover");
  await app.waitFor("id:draft.worktreeBranch.main");
  await app.type("id:draft.worktreeBranchSearch", "release");
  await app.waitFor("id:draft.worktreeBranch.release/0.1");
  await app.press("id:draft.worktreeBranch.release/0.1");
  await app.press("id:draft.worktreeEnv.env-ci");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Worktree · release/0.1")));

  // 追踪进度 -> 取消确认 -> 终态 cancelled -> fallback 回原目录
  await app.press("id:probe.trackWorktree");
  await app.waitUntil(() => app.texts().some((t) => t.includes("wt-state:settingUp")));
  // 探针在弹层外，跟踪操作关闭弹层后重新打开，仍能取消原请求。
  expect(app.count("id:draft.worktreePopover")).toBe(0);
  await app.press("id:draft.worktreeTrigger");
  await app.press("id:draft.worktreeCancel");
  await app.waitFor("id:draft.worktreeCancel.confirm");
  await app.press("id:draft.worktreeCancel.confirm");
  await app.waitFor("id:draft.worktreeFallback");
  await app.press("id:draft.worktreeFallback");
  await app.waitUntil(() => app.count("id:draft.worktreeStatus") === 0);
  await app.press("id:draft.worktreeBranch.release/0.1");
  await app.press("id:draft.worktreeEnv.env-ci");
  await app.press("id:draft.worktreePopover.close");
  await app.type("id:draft.composer.input", "build");
  await app.press("id:draft.composer.send");
  await app.press("id:probe.dumpCalls");
  expect(app.texts().join()).toContain('"ref":"release/0.1"');
  expect(app.texts().join()).toContain('"environmentId":"env-ci"');
});

const openRace = () => open("./ComposerRaceProbe.tsx", { platform: "macos", width: 1120, height: 860 });

test("[R3 P1-1a] delayed receiver retains draft until persisted and retries original upload bytes", async () => {
  const app = await openRace();
  const logged = (part: string) => app.texts().some((t) => t.includes(part));
  await app.press("id:draft");
  await app.type("id:draft.composer.input", "keep me");
  await app.press("id:file");
  await app.press("id:draft.composer.send");
  await app.waitFor("id:draft.openCreated");
  await app.press("id:draft.openCreated");
  await app.press("id:phase");
  expect(logged("phase-created")).toBe(true);
  await app.waitUntil(() => logged("writing"));
  await app.press("id:release");
  await app.waitUntil(() => logged("original-bytes"));
  expect(logged("saved")).toBe(true);
  await app.waitFor("id:composer.attachment.1");
  expect(app.accessibility("id:composer.attachment.remove.0")?.name).toBe("Remove first.png");
  expect(app.accessibility("id:composer.attachment.remove.1")?.name).toBe("Remove mockup.png");
  expect(app.texts("id:composer.chipStrip").join("")).toBe("");
  expect(app.value("id:composer.input")).toBe("keep me");
  await app.press("id:phase");
  expect(logged("phase-editing")).toBe(true);
});

test("[R3 P1-1b] remount before first receipt claims once and next creation remains blank", async () => {
  const app = await openRace();
  const logged = (part: string) => app.texts().some((t) => t.includes(part));
  await app.press("id:draft");
  await app.type("id:draft.composer.input", "first");
  await app.press("id:draft.composer.send");
  await app.waitUntil(() => logged("sending"));
  await app.press("id:remount");
  await app.waitUntil(() => logged("mount-creating"));
  await app.type("id:draft.composer.input", "next draft");
  await app.press("id:release");
  await app.waitUntil(() => logged("handoff-1"));
  expect(logged("preserved-next draft")).toBe(true);
  await app.press("id:remount");
  expect(logged("handoff-2")).toBe(false);
  expect(app.value("id:draft.composer.input") ?? "").toBe("");
  await app.press("id:phase");
  expect(logged("phase-editing")).toBe(true);
});

for (const edit of [false, true]) {
  test(`[R3 P1-4] accepted while openThread is blocked, later edit = ${edit}`, async () => {
    const app = await openRace();
    const logged = (part: string) => app.texts().some((t) => t.includes(part));
    await app.press("id:chat");
    await app.waitFor("id:composer.interrupt");
    await app.type("id:composer.input", "old queue");
    await app.press("id:composer.send");
    await app.waitUntil(() => logged("queue-send"));
    await app.press("id:remount");
    await app.waitUntil(() => logged("opening"));
    expect(app.value("id:composer.input") ?? "").toBe("");
    if (edit) await app.type("id:composer.input", " newer");
    await app.press("id:release");
    await app.waitUntil(() => logged("accepted"));
    await app.press("id:open");
    await app.waitFor("id:composer.interrupt");
    expect(app.value("id:composer.input") ?? "").toBe(edit ? " newer" : "");
    if (!edit) {
      expect(app.count("id:composer.send")).toBe(0);
      await app.keyboard.press("enter");
      expect(app.texts().join("|").split("queue-send").length).toBe(2);
    }
  });
}

test("[R3 P2-3] unchanged queue save preserves two 512-byte segments including edge whitespace", async () => {
  const app = await openRace();
  await app.press("id:queue");
  await app.press("id:composer.queue.edit.q");
  await app.press("id:composer.queue.editSave.q");
  expect(app.texts().includes("exact")).toBe(true);
});

const openChatSettings = () => open("./ChatSettingsProbe.tsx", { platform: "macos", width: 1120, height: 860 });

for (const dropped of [false, true]) {
  test(`Ask in side chat preserves unrelated main draft and files after ${dropped ? "recovery" : "acceptance"}`, async () => {
    const app = await openChatSettings();
    await app.press("id:seed");
    const check = () => {
      expect(app.value("id:composer.input")).toBe("main draft");
      expect(app.count("id:composer.attachment.0")).toBe(1);
      expect(app.count("id:composer.upload.0")).toBe(1);
    };
    await app.waitFor("id:composer.upload.0");
    check();
    if (dropped) await app.press("id:drop");
    await app.press("id:select");
    await app.press("id:chat.quote.toSide");
    if (dropped) await app.press("id:composer.sideRecover");
    await app.waitFor("side-opened");
    check();
    await app.press("id:reopen");
    await app.waitFor("id:composer.upload.0");
    check();
  });
}

test("steer burst pins the first admission and never redirects to an idle fallback", async () => {
  const app = await openChatSettings();
  await app.waitFor("id:composer.input");
  for (const text of ["first", "second", "third"]) {
    await app.type("id:composer.input", text);
    await app.keyboard.press(text === "first" ? "enter" : "mod+enter");
    expect(app.value("id:composer.input") ?? "").toBe("");
  }
  expect(app.count("id:composer.local.waiting")).toBe(2);
  await app.press("id:release.first");
  await app.waitFor("steered-turn-sent-1");
  await app.press("id:release.steer");
  await app.waitFor("queued-fallback");
  await app.type("id:composer.input", "fourth");
  await app.keyboard.press("mod+enter");
  await app.waitFor("steered-fallback");
});

test("General Cmd+Enter updates mounted chat and survives reopening", async () => {
  const app = await openChatSettings();
  await app.waitFor("id:composer.input");
  await app.press("id:general");
  await app.press("id:settings.general.sendModifier");
  await app.press("id:general");
  for (const sent of [0, 1]) {
    if (sent) await app.press("id:reopen");
    await app.type("id:composer.input", "draft");
    await app.waitUntil(() => app.enabled("id:composer.send"));
    await app.keyboard.press("enter");
    expect(app.texts()).toContain("sends-" + sent);
    expect(app.value("id:composer.input")).toBe("draft\n");
    await app.keyboard.press("mod+enter");
    await app.waitFor("sends-" + (sent + 1));
    await app.waitUntil(() => app.value("id:composer.input") === "");
  }
  expect(app.storage()["areal:nsh:composer:sendShortcut"]).toBe("modifier");
});

test("Unconfirmed creation can be explicitly dismissed without replaying the draft", async () => {
  const app = await open("./ComposerUIProbe.tsx", { platform: "macos", width: 1120, height: 860 });
  await app.press("id:probe.mode.draftUnknown");
  await app.waitFor("id:draft.composer.view");
  await app.type("id:draft.composer.input", "keep my draft");
  await app.waitUntil(() => app.accessibility("id:draft.composer.send")?.disabled === false);
  await app.press("id:draft.composer.send");
  await app.waitFor("id:draft.phase.unknown");
  await app.press("id:probe.remount");
  await app.waitFor("id:draft.phase.unknown");
  expect(app.count("id:draft.dismissCreate")).toBe(1);
  await app.press("id:draft.dismissCreate");
  await app.waitUntil(() => app.accessibility("id:draft.composer.send")?.disabled === false);
  expect(app.value("id:draft.composer.input")).toBe("keep my draft");
});

test("A draft without available models explains why Send is blocked", async () => {
  const app = await open("./ComposerUIProbe.tsx", { platform: "macos", width: 1120, height: 860 });
  await app.press("id:probe.mode.draftOffline");
  await app.waitFor("id:draft.composer.view");
  await app.type("id:draft.composer.input", "must stay here");
  await app.press("id:composer.modelMenu");
  await app.waitFor("id:composer.retryCatalog");
  const card = app.layout("id:draft.composer.card")!;
  const panel = app.layout("id:composer.modelPopover")!;
  expect(panel.y + panel.height).toBeLessThanOrEqual(card.y);
  expect(Math.abs(card.y - panel.y - panel.height - 8)).toBeLessThanOrEqual(1);
  expect(Math.abs(card.x + card.width - panel.x - panel.width)).toBeLessThanOrEqual(1);
  await app.press("id:composer.retryCatalog");
  await app.waitFor("id:composer.retryCatalog");
  await app.press("id:composer.openModelsSettings");
  await app.waitFor("text:opened:models-settings");
  expect(app.accessibility("id:draft.composer.send")?.disabled).toBe(true);
  expect(app.count("id:draft.sendBlock")).toBe(0);
});

test("Persisted catalogs leave Goal availability undecided until activation", () => {
  const catalog = makeComposerCatalog({ goals: false });
  expect(catalogSupportsGoals(catalog)).toBe(false);
  expect(catalogSupportsGoals({ ...catalog, features: undefined })).toBe(undefined);
});

for (const action of ["goal", "plan", "approve", "permission", "quote"]) {
  test("Cold persisted composer activates before " + action, async () => {
    const app = await open("./ComposerUIProbe.tsx", { platform: "macos", width: 1120, height: 900 });
    await app.press("id:probe.archive.catalog");
    if (action === "approve") await app.press("id:probe.archive.plan");
    await app.press("id:probe.mode.persisted");
    await app.waitFor("id:composer.modelMenu");
    expect(app.texts().includes("activated")).toBe(false);
    if (action === "permission") {
      await app.press("id:composer.permissionMenu");
      await app.press("id:composer.permission.autoReview");
    } else if (action === "approve") {
      await app.waitFor("id:composer.planApprove");
      await app.press("id:composer.planApprove");
    } else {
      if (action === "quote") {
        await app.press("id:probe.archive.quote");
        await app.press("id:chat.quote.toComposer");
        await app.waitFor("id:chat.quote.references");
      } else {
        await app.press("id:composer.modeMenu");
        const item = "id:composer.mode." + action + "Toggle";
        expect(app.accessibility(item)?.disabled).toBe(false);
        await app.press(item);
      }
      if (action !== "plan") {
        await app.type("id:composer.input", "message");
        await app.press("id:composer.send");
      }
    }
    const expected = action === "goal" ? "goalCreate" : action === "quote" ? "quoted"
      : action === "approve" ? "configure | sent" : "configure";
    await app.waitUntil(() => app.texts().includes("activated | " + expected));
  });
}

test("Explicit catalog retry activates a persisted project and binds the live owner", async () => {
  const app = await open("./ComposerUIProbe.tsx", { platform: "macos", width: 1120, height: 860 });
  await app.press("id:probe.mode.persisted");
  await app.waitFor("id:composer.modelMenu");
  await app.press("id:composer.modelMenu");
  await app.waitFor("id:composer.modelCatalog.error");
  expect(app.texts().includes("Catalog changed")).toBe(false);
  await app.press("text:Retry");
  await app.waitFor("id:composer.modelGroup.openai");
  expect(app.count("id:composer.modelCatalog.error")).toBe(0);
});

test("A rotating project keeps typed draft text and submits only to the latest service", async () => {
  const app = await open("./DraftGenerationProbe.tsx", { platform: "macos", width: 1000, height: 900 });
  await app.type("id:draft.composer.input", "retain");
  await app.waitUntil(() => app.accessibility("id:draft.composer.send")?.disabled === false);
  const initial = app.texts().find(t => t.startsWith("read:"))!.slice(5);
  await app.press("id:rotate");
  await app.waitUntil(() => app.texts().includes("read:" + initial + "-next"));
  expect(app.value("id:draft.composer.input")).toBe("retain");
  await app.press("id:draft.composer.send");
  await app.waitFor("id:draft.phase.unknown");
  expect(app.texts()).toContain("sent:" + initial + "-next");
  await app.press("id:rotate");
  expect(app.texts()).toContain("read:" + initial + "-next");
  expect(app.accessibility("id:draft.composer.send")?.disabled).toBe(true);
  await app.press("id:draft.dismissCreate");
  await app.waitUntil(() => app.texts().includes("read:" + initial + "-next-next"));
  expect(app.texts()).toContain("sent:" + initial + "-next");
  expect(app.value("id:draft.composer.input")).toBe("retain");
  expect(app.accessibility("id:draft.composer.send")?.disabled).toBe(false);
});

test("Feedback retry wraps within a narrow turn footer", async () => {
  const app = await open("./DraftGenerationProbe.tsx", { platform: "macos", width: 1000, height: 900 });
  await app.waitFor("id:chat.feedback.retryAvailability.narrow");
  const bounds = app.layout("id:feedback.bounds")!;
  for (const key of ["root", "unavailable", "retryAvailability"]) {
    const box = app.layout("id:chat.feedback." + key + ".narrow")!;
    expect(box.width > 0 && box.x + box.width <= bounds.x + bounds.width + 1).toBe(true);
  }
});

test("composer panels follow their anchors and completion keyboard commands stay inside the editor", async () => {
  const app = await open("./ComposerUIProbe.tsx", { platform: "macos", width: 1120, height: 860 });
  await app.waitFor("id:composer.planApprove.exit");
  await app.press("id:composer.planApprove.exit");
  const assertAbove = (panel: string) => {
    const bounds = app.layout("id:composer." + panel)!;
    const flatten = (nodes: LayoutTreeNode[]): LayoutTreeNode[] =>
      nodes.flatMap(node => [node, ...flatten(node.children)]);
    const tree = flatten(app.layoutTree());
    const card = tree.find(node => node.testID === "composer.card")!.frame;
    const input = tree.find(node => node.testID === "composer.input")!;
    expect(input.clipped).toBe(false);
    if (panel === "contextPopover") {
      const ring = app.layout("id:composer.contextMeter")!;
      expect(bounds.height > 0 && bounds.y + bounds.height <= ring.y).toBe(true);
      expect(Math.abs(bounds.x + bounds.width - (ring.x + ring.width))).toBeLessThanOrEqual(12);
    } else {
      expect(bounds.y + bounds.height <= input.frame.y).toBe(true);
      expect(bounds.height > 0 && bounds.y + bounds.height <= card.y).toBe(true);
    }
    expect(app.count("id:chat.jumpToBottom")).toBe(0);
  };
  for (const name of ["mode", "model", "permission", "effort", "context"]) {
    const height = app.layout("id:chat.list")!.height;
    await app.press(name === "context" ? "id:composer.contextMeter" : "id:composer." + name + "Menu");
    await app.waitFor("id:composer." + name + "Popover");
    expect(app.layout("id:chat.list")!.height).toBe(height);
    assertAbove(name + "Popover");
    await app.keyboard.press("escape");
  }
  const input = "id:composer.input";
  await app.type(input, "试试 /");
  await app.waitFor("id:composer.candidate.command.btw");
  assertAbove("candidateMenu");
  await app.keyboard.press("down");
  await app.keyboard.press("up");
  await app.keyboard.press("down");
  await app.keyboard.press("tab");
  expect(app.value(input)).toBe("试试 /btw ");
  await app.type(input, "$ver");
  await app.waitFor("id:composer.candidate.skill.skill-verify");
  await app.keyboard.press("enter");
  await app.waitFor("id:composer.refChip.skill.skill-verify");
  await app.type(input, " @Chat");
  await app.waitFor("id:composer.candidate.file.clients/nsh/features/chat/ChatFeature.tsx");
  assertAbove("candidateMenu");
  await app.keyboard.press("escape");
  expect(app.count("id:composer.candidateMenu")).toBe(0);
  expect(app.value(input)?.endsWith("@Chat")).toBe(true);
});

test("the unified add menu opens workspace references and inserts side chat at the caret", async () => {
  const app = await open("./ComposerUIProbe.tsx", { platform: "macos", width: 1120, height: 860 });
  await app.waitFor("id:composer.planApprove.exit");
  await app.press("id:composer.planApprove.exit");
  await app.press("id:composer.modeMenu");
  await app.waitFor("id:composer.mode.upload");
  await app.press("id:composer.mode.files");
  await app.waitFor("id:composer.candidateMenu");
  expect(app.value("id:composer.input")).toBe("@");
  await app.keyboard.press("escape");
  await app.clear("id:composer.input");
  await app.press("id:composer.modeMenu");
  await app.press("id:composer.mode.side");
  expect(app.value("id:composer.input")).toBe("/side ");
});

test("native image paste adds an attachment without reading the system clipboard", async () => {
  const app = await open("./ComposerUIProbe.tsx", { platform: "macos", width: 1120, height: 860 });
  await app.waitFor("id:composer.planApprove.exit");
  await app.press("id:composer.planApprove.exit");
  await app.paste("id:composer.input", { files: [new URL("./paste-test.png", import.meta.url).href] });
  await app.waitFor("id:composer.attachment.0");
  expect(app.value("id:composer.input")).toBe("");
});

test("Persisted model picks rebind to a live session and preserve the draft without a retry", async () => {
  const app = await open("./ComposerUIProbe.tsx", { platform: "macos", width: 1120, height: 860 });
  await app.press("id:probe.archive.catalog");
  await app.press("id:probe.mode.persisted");
  await app.waitFor("id:composer.modelMenu");
  await app.type("id:composer.input", "keep this draft");
  await app.press("id:composer.modelMenu");
  await app.waitFor("id:composer.modelGroup.openai");
  expect(app.accessibility("id:composer.modelOption.openai.gpt-5.4")?.disabled).toBe(false);
  expect(app.count("id:composer.retryCatalog")).toBe(0);
  await app.press("id:composer.modelOption.openai.gpt-5.4-mini");
  await app.waitUntil(() => app.accessibility("id:composer.modelMenu")?.name.includes("Mini") === true);
  expect(app.value("id:composer.input")).toBe("keep this draft");
});

test("slash menu hover and keyboard share one selected command and separate skills", async () => {
  const app = await open("./ComposerUIProbe.tsx", { platform: "macos", width: 1120, height: 860 });
  await app.waitFor("id:composer.planApprove.exit");
  await app.press("id:composer.planApprove.exit");
  await app.type("id:composer.input", "/");
  const selected = () => ["side", "btw"].map(id => app.accessibility("id:composer.candidate.command." + id)?.selected);
  await app.waitFor("id:composer.candidate.command.btw");
  await app.hover("id:composer.candidate.command.btw");
  expect(selected()).toEqual([false, true]);
  await app.keyboard.press("up");
  expect(selected()).toEqual([true, false]);
  expect(app.texts().join(" ")).toContain("Alias for /side");
  await app.waitFor("id:composer.candidate.skillsHeading");
});

test("a burst clears immediately and failed rows can retry or be removed", async () => {
  const app = await openRace();
  await app.press("id:chat");
  await app.waitFor("id:composer.interrupt");
  for (const text of ["one", "retry me"]) {
    await app.type("id:composer.input", text);
    expect(app.enabled("id:composer.send")).toBe(true);
    await app.press("id:composer.send");
    expect(app.value("id:composer.input") ?? "").toBe("");
  }
  expect(app.count("id:composer.local.waiting")).toBe(1);
  expect(app.texts().includes("Syncing…")).toBe(false);
  expect(app.texts().some((t) => t.includes("retry me"))).toBe(true);
  await app.press("id:release");
  await app.waitFor("id:composer.local.failed");
  expect(app.count("id:composer.local.queued")).toBe(1);
  expect(app.texts()).toContain("Failed");
  expect(app.texts()).toContain("refused");
  await app.press("text:Retry");
  await app.waitFor("id:composer.local.active");
  expect(app.texts().includes("Syncing…")).toBe(false);
  expect(app.texts().includes("refused")).toBe(false);
  await app.press("id:release");
  await app.waitUntil(() => app.count("id:composer.local.queued") === 2);
  await app.type("id:composer.input", "remove me");
  await app.press("id:composer.send");
  await app.waitFor("id:composer.local.failed");
  await app.press("text:Remove");
  expect(app.count("id:composer.local.failed")).toBe(0);
});

test("explicit Retry uses the new model revision after a failed send", async () => {
  const app = await openRace();
  await app.press("id:chat");
  await app.waitFor("id:composer.interrupt");
  await app.type("id:composer.input", "retry me");
  await app.press("id:composer.send");
  await app.waitFor("id:composer.local.failed");
  await app.press("id:composer.modelMenu");
  await app.waitFor("id:composer.modelOption.openai.gpt-5.4-mini");
  await app.press("id:composer.modelOption.openai.gpt-5.4-mini");
  await app.waitUntil(() => app.accessibility("id:composer.modelMenu")?.name.includes("Mini") === true);
  const sends = () => app.texts().join("|").split("queue-send").length - 1;
  expect(sends()).toBe(1);
  await app.press("text:Retry");
  await app.waitUntil(() => sends() === 2);
  await app.press("id:release");
  await app.waitFor("id:composer.local.queued");
  expect(app.count("id:composer.local.failed")).toBe(0);
});

test("paused queue offers Send now without a running turn", async () => {
  const app = await openRace();
  await app.press("id:queue");
  await app.waitFor("id:composer.queue.item.q");
  expect(app.count("id:composer.queue.steer.q")).toBe(1);
  await app.press("id:composer.queue.steer.q");
  expect(app.texts().includes("sendNow:q")).toBe(true);
});

test("idle context ring aligns tightly with Send button and anchors popover above ring", async () => {
  const app = await open("./ComposerUIProbe.tsx", { platform: "macos", width: 1120, height: 860 });
  await app.waitFor("id:composer.contextMeter");
  await app.press("id:probe.usage.ready");
  await app.press("id:composer.contextMeter");
  await app.waitFor("id:composer.contextPopover");
  await app.press("id:composer.contextPopover.refresh");
  await app.waitFor("id:composer.context.ready");

  expect(app.count("id:composer.interrupt")).toBe(0);
  const ring = app.layout("id:composer.contextMeter")!;
  const ringCanvas = app.layout("id:composer.contextRing")!;
  const send = app.layout("id:composer.send")!;
  const popover = app.layout("id:composer.contextPopover")!;

  const gap = send.x - (ring.x + ring.width);
  expect(gap).toBeGreaterThanOrEqual(5);
  expect(gap).toBeLessThanOrEqual(7);

  const ringCenterY = ring.y + ring.height / 2;
  const ringCanvasCenterY = ringCanvas.y + ringCanvas.height / 2;
  const sendCenterY = send.y + send.height / 2;
  expect(Math.abs(ringCenterY - sendCenterY)).toBeLessThanOrEqual(1);
  expect(Math.abs(ringCanvasCenterY - sendCenterY)).toBeLessThanOrEqual(1);

  expect(popover.y + popover.height).toBeLessThanOrEqual(ring.y);
  expect(popover.y + popover.height).toBeLessThanOrEqual(app.layout("id:composer.card")!.y);
  expect(Math.abs(popover.x + popover.width - (ring.x + ring.width))).toBeLessThanOrEqual(12);
  expect(app.texts().some((t) => t.includes("42%"))).toBe(true);
  expect(app.count("id:composer.contextPopover.compact")).toBe(1);
});
