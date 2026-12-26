import { expect, open, test } from "nsh/test";

const OUT = ".nsh/visual/item204-s1-capture";

for (const theme of ["light", "dark"] as const) {
  test(`offscreen rich chat stream (${theme})`, async () => {
    const app = await open("./ProdChatRichApp.tsx", {
      width: 1120,
      height: 900,
      colorScheme: theme,
    });

    await app.waitFor("id:execution.group.toggle.tools:u-0");
    await app.press("id:execution.group.toggle.tools:u-0");
    await app.waitFor("id:execution.group.items.tools:u-0");
    await app.press("id:tool.toggle.t-cmd-1");
    await app.waitFor("id:command.details.t-cmd-1");
    await app.press("id:tool.toggle.t-edit-1");
    await app.waitFor("id:tool.diff.t-edit-1");
    await app.press("id:copy.chat.turn/turn-history-1/u-0");
    await app.waitFor("Copied");
    await app.press("id:attachment.preview.toggle.chat.turn/turn-history-1/u-0.0");
    await app.waitUntil(() => app.texts().some((t) => t.includes("image/png")));

    // 真实向上滚动离开底部，触发 JumpToBottomButton 浮现
    await app.scroll("id:chat.list", -800);
    await app.waitFor("id:chat.jumpToBottom");

    // 帧 1：顶部富对话流（用户复制+附件预览、展开工具组、内联 DiffView、命令详情、JumpToBottomButton）
    await app.screenshot(`${OUT}/chat-stream-rich-${theme}.png`);

    // 展开轮次文件汇总 DiffView，滚动至中段完整呈现命令输出、Plan、Subagent 与 TurnFileSummaryCard
    await app.press("id:chat.jumpToBottom");
    await app.waitUntil(() => app.count("id:chat.jumpToBottom") === 0);
    await app.waitFor("id:turn.files.available.turn-history-1");
    await app.press("id:turn.file.toggle.turn-history-1.0");
    await app.waitFor("id:turn.file.diff.turn-history-1.0");
    await app.scroll("id:chat.list", -620);
    await app.waitFor("id:turn.file.diff.turn-history-1.0");

    // 帧 2：中段视图（CommandDetailsView + Plan + Subagent + TurnFileSummaryCard 含内联 DiffView + JumpToBottom）
    await app.screenshot(`${OUT}/chat-stream-files-${theme}.png`);

    // 回到底部，展开延迟历史工具、错误附件态与失败诊断
    await app.press("id:chat.jumpToBottom");
    await app.waitUntil(() => app.count("id:chat.jumpToBottom") === 0);
    await app.press("id:tool.toggle.t-def-1");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("M features/chat/Transcript.tsx")),
    );
    await app.press("id:attachment.preview.toggle.chat.turn/turn-deferred-2/u-2.0");
    await app.waitFor("id:attachment.preview.error.chat.turn/turn-deferred-2/u-2.0");
    await app.press("id:turn.failure.toggle.turn-failed-3");
    await app.waitFor("id:turn.failure.details.turn-failed-3");
    await app.scroll("id:chat.list", 600);

    // 帧 3：底部视图（延迟命令加载、生成媒体、TurnActivityLine 与无截断失败诊断）
    await app.screenshot(`${OUT}/chat-stream-summary-${theme}.png`);
  });

  test(`offscreen decision cards (${theme})`, async () => {
    const app = await open("./ProdDecisionCardsApp.tsx", {
      width: 1120,
      height: 820,
      colorScheme: theme,
    });

    await app.waitFor("id:decision.approval");
    await app.waitFor("id:decision.approval.allowProject");
    await app.waitFor("id:decision.approval.fallback");
    expect(app.texts()).toContain("1 / 2");

    // 帧 3：结构化 ApprovalCard（1/2 队列切换、reviewFallback 面板、四决定按钮、Esc 提示）
    await app.screenshot(`${OUT}/decision-approval-${theme}.png`);

    // 切到队列第 2 项 QuestionCard，选第 1 题选项并步进到第 2 题开启自定义输入
    await app.press("id:decision.queue.next");
    await app.waitFor("id:decision.question");
    await app.press("id:decision.question.option.0");
    await app.press("id:decision.question.next");
    await app.waitFor("id:decision.question.customToggle");
    await app.press("id:decision.question.customToggle");
    await app.waitFor("id:decision.question.customInput");
    await app.type("id:decision.question.customInput", "Proceed with macOS Retina release");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("2 / 2 answered")),
    );
    await app.waitUntil(
      () => app.value("id:decision.question.customInput") === "Proceed with macOS Retina release",
    );

    // 帧 4：结构化 QuestionCard（2/2 队列切换、2/2 多题步进、选项与自定义输入激活）
    await app.screenshot(`${OUT}/decision-question-${theme}.png`);
  });
}
