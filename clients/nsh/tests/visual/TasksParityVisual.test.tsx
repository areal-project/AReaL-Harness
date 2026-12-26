import { expect, open, test } from "nsh/test";

const OUT = ".nsh/visual/item204-s4-capture";

for (const theme of ["light", "dark"] as const) {
  test(`offscreen Slice 4 Tasks main list, editor & detail overview/conversation (${theme})`, async () => {
    const app = await open("./ProdTasksListApp.tsx", {
      width: 1180,
      height: 1080,
      colorScheme: theme,
    });

    await app.waitFor("id:native.tasks.root");
    await app.waitFor("id:tasks.search");
    await app.waitFor("id:tasks.projectPaused.proj-docs");
    await app.waitFor("id:tasks.group.enabled");
    await app.waitFor("id:tasks.group.paused");
    await app.waitFor("id:tasks.group.finished");
    await app.waitFor("id:tasks.showMore.proj-core");
    await app.waitFor("id:tasks.row.task-weekly-audit");

    // 视图 (a)：Tasks 主列表（搜索栏、项目调度已暂停恢复横幅、Enabled/Paused/Finished 三组、Show more）
    await app.screenshot(`${OUT}/tasks-list-${theme}.png`);

    // 打开 Weekly 任务详情（Overview & Runs 标签）
    await app.press("id:tasks.row.task-weekly-audit.details");
    await app.waitFor("id:tasks.detail.sheet");
    await app.waitFor("id:tasks.detail.stopRun");
    await app.waitFor("id:tasks.run.run-weekly-3");
    await app.waitFor("id:tasks.run.usage.run-weekly-3");
    await app.waitFor("id:tasks.run.participants.run-weekly-3");
    await app.waitFor("id:tasks.question.q-weekly-1");
    await app.waitFor("id:tasks.detail.runs.more");

    // 视图 (d)：TaskDetailSheet Overview（运行历史 + Stop/Resume + GoalUsageSummary + RunParticipants + 内联 ChannelQuestionForm）
    expect(app.texts().some((t) => t.includes("18,420") || t.includes("18420"))).toBe(true);
    // 确认无原始英文 reason 枚举泄露
    expect(app.texts().some((t) => t === "approvalExpired")).toBe(false);
    await app.screenshot(`${OUT}/tasks-detail-overview-${theme}.png`);

    // 校验展开 GoalUsage 详情明细
    await app.press("id:tasks.run.usageToggle.run-weekly-3");
    await app.waitFor("id:tasks.run.usageDetails.run-weekly-3");

    // 视图 (e)：TaskDetailSheet Conversation（嵌入式实时对话流 + 置顶摘要栏 + Load earlier）
    await app.press("id:tasks.detail.tab.conversation");
    await app.waitFor("id:tasks.conversation.panel");
    await app.waitFor("id:tasks.conversation.pinnedSummary");
    await app.waitFor("id:tasks.conversation.loadEarlier");
    await app.waitFor("id:tasks.conversation.timeline");
    await app.screenshot(`${OUT}/tasks-detail-conversation-${theme}.png`);

    // 视图 (c)：升级后的 TaskEditorDialog（显式模型/推理强度 + Weekly Mon-Sun + 时区/Misfire + 未来触发预览与 DST 告警）
    await app.press("id:tasks.detail.edit");
    await app.waitFor("id:tasks.editor.dialog");
    await app.waitFor("id:tasks.editor.modelSection");
    await app.waitFor("id:tasks.editor.effort.high");
    await app.waitFor("id:tasks.editor.weekdays");
    await app.waitFor("id:tasks.editor.preview");
    await app.waitFor("id:tasks.editor.previewWarnings");
    await app.screenshot(`${OUT}/tasks-editor-${theme}.png`);
  });

  test(`offscreen Slice 4 Tasks empty templates & TaskDraft proposal (${theme})`, async () => {
    const emptyApp = await open("./ProdTasksEmptyApp.tsx", {
      width: 1180,
      height: 980,
      colorScheme: theme,
    });
    await emptyApp.waitFor("id:tasks.empty");
    await emptyApp.waitFor("id:tasks.templates");
    await emptyApp.waitFor("id:tasks.template.0");
    await emptyApp.waitFor("id:tasks.template.5");

    // 视图 (b1)：空态 6 个内置自动化模板卡片
    await emptyApp.screenshot(`${OUT}/tasks-templates-${theme}.png`);

    const draftApp = await open("./ProdTasksDraftApp.tsx", {
      width: 1180,
      height: 1020,
      colorScheme: theme,
    });
    await draftApp.waitFor("id:tasks.draft.panel");
    await draftApp.waitFor("id:tasks.draft.messages");
    await draftApp.waitFor("id:tasks.draft.proposal");
    await draftApp.waitFor("id:tasks.draft.preview");
    await draftApp.waitFor("id:tasks.draft.confirm");

    // 视图 (b2)：TaskDraft 对话式定时任务创建 + 结构化 proposal 预览 + Confirm
    await draftApp.screenshot(`${OUT}/tasks-draft-${theme}.png`);
  });
}
