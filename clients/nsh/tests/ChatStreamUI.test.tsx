import { expect, open, test } from "nsh/test";
import {
  changedFileToPatch,
  decodeBase64Chunks,
  encodeBase64Bytes,
  executionGroupHeading,
  previewToDataUrl,
  previewToUtf8Text,
} from "../features/chat/chatFormat";
import { groupTurnExecutionItems } from "../features/chat/projection";
import { Rows } from "../features/chat/rows";
import type { ReadingSnapshot, TimelineItem } from "../features/chat/types";

test("base64 chunk decoder joins padded chunks into exact bytes and UTF-8 text", () => {
  // "Hello" -> "SGVsbG8=" (带单填充), " World!" -> "IFdvcmxkIQ==" (带双填充)
  // 若直接字符串拼接再解码会因中间 '=' 失败；逐片解码则还原完整字节。
  const chunks = ["SGVsbG8=", "IFdvcmxkIQ=="];
  const bytes = decodeBase64Chunks(chunks);
  expect(new TextDecoder().decode(bytes)).toBe("Hello World!");
  expect(
    previewToUtf8Text({ mimeType: "text/plain", totalBytes: bytes.byteLength, chunks }),
  ).toBe("Hello World!");
  const reencoded = encodeBase64Bytes(bytes);
  expect(reencoded).toBe("SGVsbG8gV29ybGQh");
  expect(
    previewToDataUrl({ mimeType: "image/png", totalBytes: bytes.byteLength, chunks }),
  ).toBe("data:image/png;base64,SGVsbG8gV29ybGQh");
});

test("changedFileToPatch builds unified patch safely without path injection", () => {
  const patch = changedFileToPatch({
    path: "a.ts\n+++ b/injected.ts",
    additions: 1,
    deletions: 1,
    status: "changed",
    reference: { turnId: "t1", path: "a.ts" },
    hunks: [
      {
        oldStart: 10,
        oldLines: 2,
        newStart: 10,
        newLines: 2,
        lines: [
          { kind: "context", text: "const x = 1;", oldLine: 10, newLine: 10 },
          { kind: "del", text: "return x;", oldLine: 11, newLine: null },
          { kind: "add", text: "return x + 1;", oldLine: null, newLine: 11 },
        ],
      },
    ],
  });
  expect(patch.startsWith("--- a/file\n+++ b/file\n@@ -10,2 +10,2 @@\n")).toBe(true);
  expect(patch.includes("injected.ts")).toBe(false);
  expect(patch.includes("-return x;\n+return x + 1;\n")).toBe(true);
});

test("Rows groups consecutive tools, preserves reasoning/plan/subagent and keeps 1500-turn fast path reuse", () => {
  const makeTool = (id: string, name: string, args: Record<string, unknown> = {}): TimelineItem => ({
    id,
    type: "dynamicToolCall",
    text: "",
    tool: name,
    status: "completed",
    success: true,
    arguments: args,
  });

  const snap: ReadingSnapshot = {
    threadId: "t-rich",
    freshness: "fresh",
    pendingUnknownCount: 0,
    canSend: true,
    generation: 1,
    turns: [
      {
        id: "turn-1",
        status: "completed",
        durationMs: 1200,
        usage: { inputTokens: 100, outputTokens: 50 },
        items: [
          { id: "u1", type: "userMessage", text: "hi" },
          { id: "r1", type: "reasoning", summary: ["step one"], text: "" },
          makeTool("t1", "fs_read", { path: "a.ts" }),
          makeTool("t2", "fs_write", { path: "b.ts" }),
          makeTool("t3", "plan_update", { steps: [{ title: "s1", status: "completed" }] }),
          makeTool("t4", "agent_spawn", { role: "helper", task: "check" }),
          { id: "a1", type: "agentMessage", text: "done" },
        ],
      },
    ],
  };

  const rows = new Rows(snap);
  expect(rows.rows.map((r) => r.view.kind)).toEqual([
    "userMessage",
    "reasoning",
    "executionGroup",
    "dynamicToolCall",
    "dynamicToolCall",
    "agentMessage",
    "turnFileSummary",
    "turnActivity",
  ]);
  const groupRow = rows.at(2);
  expect(groupRow.view.kind).toBe("executionGroup");
  if (groupRow.view.kind === "executionGroup") {
    expect(executionGroupHeading(groupRow.view.group)).toBe("Edited 1 file · Explored 1 item");
  }
  const same = new Rows(snap, rows);
  expect(same.spliceFrom(rows)).toEqual([rows.length, 0, 0]);
  expect(groupTurnExecutionItems(snap.turns[0].items).length).toBe(5);
});

test("rich chat stream renders tool groups, command details, deferred load, file summary, activity, attachments and jump-to-bottom", async () => {
  const app = await open("./visual/ProdChatRichApp.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
  });

  // 1. 初始已滚至顶部（restoreScrolledUp=true），圆形纯图标 JumpToBottomButton 可见且不显示文本
  await app.waitFor("id:chat.jumpToBottom");
  expect(app.texts().some((t) => t.includes("Jump to bottom"))).toBe(false);
  expect(app.accessibility("id:chat.jumpToBottom")?.name).toBe("Jump to bottom");
  expect(app.texts().some((t) => t.includes("Edited 1 file · Explored 2 items · Ran 1 command"))).toBe(
    true,
  );
  // Plan 与 Subagent 保持独立层级
  await app.waitFor("id:tool.plan.t-plan-1");
  await app.waitFor("id:tool.subagent.t-sub-1");

  // 2. 展开工具组并展开命令工具 -> 验证 stdout/stderr 顺序、exit 0、截断提示及合并 processRecords
  await app.press("id:execution.group.toggle.tools:u-0");
  await app.waitFor("id:execution.group.items.tools:u-0");
  await app.press("id:tool.toggle.t-cmd-1");
  await app.waitFor("id:command.details.t-cmd-1");
  expect(app.texts().some((t) => t.includes("Connecting to isolated Host…"))).toBe(true);
  expect(app.texts().some((t) => t.includes("warn: debug fixture mode"))).toBe(true);
  expect(app.texts().some((t) => t.includes("30 schema validated"))).toBe(true);
  expect(app.texts().some((t) => t.includes("Output was truncated or incomplete."))).toBe(true);
  expect(app.texts().some((t) => t.includes("Process records (2)"))).toBe(true);

  // 3. 展开文件编辑工具 -> 渲染内联 DiffView
  await app.press("id:tool.toggle.t-edit-1");
  await app.waitFor("id:tool.diff.t-edit-1");

  // 4. 用户消息复制反馈与附件预览
  await app.press("id:copy.chat.turn/turn-history-1/u-0");
  await app.waitFor("Copied");
  await app.waitFor("id:attachment.image.open.chat.turn/turn-history-1/u-0.0");

  // 5. 点击 JumpToBottomButton 滚动到底部并隐藏按钮
  await app.press("id:chat.jumpToBottom");
  await app.waitUntil(() => app.count("id:chat.jumpToBottom") === 0);

  // 6. 底部轮次：TurnFileSummaryCard（仅 changed 标签 + 精确行数 +6/-1 + 可展开 DiffView）、延迟工具加载、生成媒体、失败详情展开
  await app.waitFor("id:turn.files.available.turn-history-1");
  expect(app.texts().some((t) => t.includes("2 files changed"))).toBe(true);
  expect(app.texts().some((t) => t.includes("+6"))).toBe(true);
  await app.press("id:turn.file.toggle.turn-history-1.0");
  await app.waitFor("id:turn.file.diff.turn-history-1.0");

  // 延迟工具展开调用 a.body 并加载真实 stdout
  await app.press("id:tool.toggle.t-def-1");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("M features/chat/Transcript.tsx")),
  );

  // 损坏附件显式展示本地化的缺失原因
  await app.press("id:attachment.preview.toggle.chat.turn/turn-deferred-2/u-2.0");
  await app.waitFor("id:attachment.preview.error.chat.turn/turn-deferred-2/u-2.0");
  expect(app.texts().some(t => t.includes("The requested item was not found."))).toBe(true);
  expect(app.texts().some(t => t.includes("NOT_FOUND"))).toBe(false);

  // 生成媒体走 artifact.read
  await app.press("id:attachment.preview.toggle.chat.turn/turn-deferred-2/m-1.0");
  await app.waitUntil(() => app.texts().some((t) => t.includes("image/png")));

  // 失败轮次展开 failure diagnostics
  await app.waitFor("id:turn.failure.turn-failed-3");
  await app.press("id:turn.failure.toggle.turn-failed-3");
  await app.waitFor("id:turn.failure.details.turn-failed-3");
  expect(app.texts().some(t => t.includes("The runtime resource limit was reached."))).toBe(true);
  expect(app.texts().some(t => t.includes("RUNTIME_SCOPE_EXHAUSTED"))).toBe(false);
});

test("structured decision cards support 1/2 queue switching, 4 approval actions, reviewFallback and multi-question drafts", async () => {
  const app = await open("./visual/ProdDecisionCardsApp.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
  });

  // 1. 初始加载 ApprovalCard + 1/2 队列切换条 + reviewFallback + 4 决定按钮
  await app.waitFor("id:decision.approval");
  await app.waitFor("id:decision.queue.indicator");
  expect(app.texts()).toContain("1 / 2");
  await app.waitFor("id:decision.approval.fallback");
  await app.waitFor("id:decision.approval.allowOnce");
  await app.waitFor("id:decision.approval.allowSession");
  await app.waitFor("id:decision.approval.allowProject");
  await app.waitFor("id:decision.approval.deny");
  expect(
    app.texts().some((t) => t.includes("$ pnpm --dir clients/nsh test:wire --isolated")),
  ).toBe(true);
  expect(app.texts()).toContain("Terminal approval");

  // 2. 切到队列第 2 项 QuestionCard，填写两题并验证切换队列保留草稿
  await app.press("id:decision.queue.next");
  await app.waitFor("id:decision.question");
  expect(app.texts()).toContain("2 / 2");
  // 第 1 题 allowCustomText=false，不显示自定义开关
  expect(app.count("id:decision.question.customToggle")).toBe(0);
  await app.press("id:decision.question.option.0");
  await app.press("id:decision.question.next");
  // 第 2 题 allowCustomText=true，切入自定义输入
  await app.waitFor("id:decision.question.customToggle");
  await app.press("id:decision.question.customToggle");
  await app.waitFor("id:decision.question.customInput");
  await app.type("id:decision.question.customInput", "Ship after Retina QA");
  await app.waitUntil(
    () => app.value("id:decision.question.customInput") === "Ship after Retina QA",
  );

  // 切回 1/2 再切回 2/2，草稿完好保留
  await app.press("id:decision.queue.prev");
  await app.waitFor("id:decision.approval");
  await app.press("id:decision.queue.next");
  await app.waitFor("id:decision.question");
  expect(app.texts().some((t) => t.includes("2 / 2 answered"))).toBe(true);

  // 3. 提交原卡片对象 -> 进入 accepted 状态
  await app.press("id:decision.question.submit");
  await app.waitFor("id:decision.accepted");
});

test("decision card locks UNKNOWN submissions with Refresh-only command.read and hides remember buttons when disallowed", async () => {
  const app = await open("./ChatStreamEdgeProbe.tsx", {
    platform: "macos",
    width: 980,
    height: 760,
  });

  // rememberAllowed=false：仅渲染 allowOnce 与 deny，禁止渲染 allowSession / allowProject
  await app.waitFor("id:decision.approval");
  await app.waitFor("id:decision.approval.allowOnce");
  await app.waitFor("id:decision.approval.deny");
  expect(app.count("id:decision.approval.allowSession")).toBe(0);
  expect(app.count("id:decision.approval.allowProject")).toBe(0);

  // 提交触发 UNKNOWN -> 锁死全部提交按钮，仅展示 Refresh 按钮
  await app.press("id:decision.approval.allowOnce");
  await app.waitFor("id:decision.unknown");
  await app.waitFor("id:decision.refresh");
  expect(app.count("id:decision.approval.allowOnce")).toBe(0);
  expect(app.count("id:decision.approval.deny")).toBe(0);

  // 点击 Refresh 仅查原 commandId 的 command.read -> 核对为 accepted
  await app.press("id:decision.refresh");
  await app.waitFor("id:decision.accepted");
});

test("unavailable file summary displays explicit notice and deferred tool error displays a localized reason and message", async () => {
  const app = await open("./ChatStreamUnavailableProbe.tsx", {
    platform: "macos",
    width: 980,
    height: 760,
  });

  // TurnFileSummary unavailable 显式展示 notice
  await app.waitFor("id:turn.files.unavailable.turn-history-1");
  expect(
    app.texts().some((t) => t.includes("Git baseline snapshot expired for this historical turn.")),
  ).toBe(true);

  // detailsOmitted 失败展示目标变化及错误详情
  await app.press("id:tool.toggle.t-def-1");
  await app.waitFor("id:tool.error.t-def-1");
  expect(app.texts().some(t => t.includes("The selection changed. Refresh and try again."))).toBe(true);
  expect(app.texts().some(t => t.includes("TARGET_CHANGED"))).toBe(false);
  expect(app.texts().some((t) => t.includes("History snapshot rotated"))).toBe(true);
});

test("R1 fixes: cross-remount UNKNOWN lock + refresh error, merged deferred command, running process, prototype IDs, group find, deferred messages and browser approval details", async () => {
  const app = await open("./ChatStreamR1Probe.tsx", {
    platform: "macos",
    width: 1100,
    height: 840,
  });

  // [P2-4] 浏览器审批直接展示 URL、origin、目标与填写值
  await app.waitFor("id:decision.approval.browserPreview");
  expect(app.texts().some((t) => t.includes("https://portal.example.test/login"))).toBe(true);
  expect(app.texts().some((t) => t.includes("textbox Email [ref-42]"))).toBe(true);
  expect(app.texts().some((t) => t.includes("Fill: qa@example.com"))).toBe(true);

  // [P1-3] 运行中进程（completed + success=true + commandStatus=running）显示 Running 而非 Done
  await app.waitFor("id:tool.card.cmd-still-running");
  expect(app.texts().some((t) => t === "Running")).toBe(true);

  // [P2-2] 非工具延期消息展示可加载占位与 4 MiB 超限提示，点击后加载完整正文
  await app.waitFor("id:deferred.card.chat.turn/turn-r1/u-def-1");
  await app.waitFor("id:deferred.card.chat.turn/turn-r1/a-def-over");
  expect(app.texts().some((t) => t.includes("exceeds the 4 MiB inline load limit"))).toBe(true);
  await app.press("id:deferred.load.chat.turn/turn-r1/u-def-1");
  await app.waitFor("id:deferred.loaded.chat.turn/turn-r1/u-def-1");
  expect(app.texts().some((t) => t.includes("Loaded full archived user message body"))).toBe(true);

  // [P1-2] 历史延期合并命令不回流独立 read_process，展开后按序补读两个成员并合并完整 stdout/stderr 与 exit 7
  expect(app.count("id:tool.card.cmd-def-read")).toBe(0);
  await app.press("id:tool.toggle.cmd-def-start");
  await app.waitFor("id:command.details.cmd-def-start");
  await app.waitUntil(() => app.texts().some((t) => t.includes("chunk-two-err")));
  expect(app.texts().some((t) => t.includes("chunk-one"))).toBe(true);
  expect(app.texts().some((t) => t.includes("exit 7"))).toBe(true);
  expect(app.texts().some((t) => t.includes("Process records (2)"))).toBe(true);

  // [P2-1] 同组 3 条命中按 hit.startUtf16 依次定位并自动触发 Diff 与延期正文加载
  await app.press("id:probe.openFind");
  await app.waitFor("id:chat.find");
  await app.type("id:chat.find", "needle-unique-target");
  await app.waitFor("id:execution.group.items.tools:a-def-over");
  await app.waitUntil(() => app.texts().some((t) => t.includes("ok-grp-1")));
  // 首条命中不得提前打开第二/第三条
  expect(app.count("id:tool.diff.grp-t2")).toBe(0);
  expect(app.count("id:command.details.grp-t3")).toBe(0);
  // Next -> 精准命中第 2 条 fs_write，自动触发 review.read 加载单工具 Diff（无需收起再展开）
  await app.press("id:probe.findNext");
  await app.waitFor("id:tool.diff.grp-t2");
  expect(app.count("id:command.details.grp-t3")).toBe(0);
  // Next -> 精准命中第 3 条延期命令，自动触发 session.history 加载完整输出
  await app.press("id:probe.findNext");
  await app.waitFor("id:command.details.grp-t3");
  await app.waitUntil(() => app.texts().some((t) => t.includes("grp3-auto-body-output")));

  // [P1-3] 运行中进程逐步推进：running -> 合并无结果在途 read_process（仍 Running）-> 最终退出（静默成功，展开可见 exit 0）
  await app.press("id:probe.nextProcPhase");
  await app.waitFor("id:tool.card.cmd-still-running");
  expect(app.count("id:tool.card.cmd-live-read")).toBe(0);
  expect(app.texts().some((t) => t === "Running")).toBe(true);
  await app.press("id:probe.nextProcPhase");
  await app.waitFor("id:tool.card.cmd-still-running");
  await app.waitUntil(() => !app.texts().some((t) => t === "Running"));
  await app.press("id:tool.toggle.cmd-still-running");
  await app.waitFor("id:command.details.cmd-still-running");
  expect(app.texts().some((t) => t.includes("exit 0"))).toBe(true);

  // [P1-4] 切换到原型链题 ID 问答卡（constructor / toString / __proto__），正常作答与提交不崩溃
  await app.press("id:decision.queue.next");
  await app.waitFor("id:decision.question");
  await app.press("id:decision.question.option.0");
  await app.press("id:decision.question.next");
  await app.waitFor("id:decision.question.customToggle");
  await app.press("id:decision.question.customToggle");
  await app.waitFor("id:decision.question.customInput");
  await app.type("id:decision.question.customInput", "proto-safe-note");
  await app.press("id:decision.question.next");
  await app.press("id:decision.question.option.0");
  await app.waitUntil(() => app.texts().some((t) => t.includes("3 / 3 answered")));
  await app.press("id:decision.question.submit");
  await app.waitFor("id:decision.accepted");

  // [P1-1 + P2-3] 切回审批卡触发 UNKNOWN 锁 -> 重挂载 ChatFeature 自动恢复锁并先查 command.read ->
  // 首次 command.read 失败时保留锁且显式展示 RECEIPT_TIMEOUT -> 手动 Refresh 确认 accepted
  await app.press("id:decision.queue.prev");
  await app.waitFor("id:decision.approval.allowOnce");
  await app.press("id:decision.approval.allowOnce");
  await app.waitFor("id:decision.unknown");
  await app.press("id:probe.remount");
  await app.waitFor("id:decision.unknown.refreshError");
  expect(app.texts().some(t => t.includes("Checking the receipt timed out."))).toBe(true);
  expect(app.texts().some(t => t.includes("RECEIPT_TIMEOUT"))).toBe(false);
  expect(app.count("id:decision.approval.allowOnce")).toBe(0);
  await app.press("id:decision.refresh");
  await app.waitFor("id:decision.accepted");
});

test("reading to either edge keeps active rail, footer clearance and jump action consistent", async () => {
  const app = await open("./visual/ProdChatApp.tsx", { platform: "macos", width: 1240, height: 610, host: { params: { rail: true } } });
  const selected = (n: number) => app.accessibility("id:chat.rail.item.turn-" + n)?.selected === true;
  await app.waitFor("id:chat.rail.item.turn-2");
  await app.scroll("id:chat.list", -1200);
  await app.waitUntil(() => selected(1));
  await app.waitFor("id:chat.jumpToBottom");
  await app.scroll("id:chat.list", 1200);
  await app.waitUntil(() => selected(2) && app.count("id:chat.jumpToBottom") === 0);
  const last = app.layout("id:chat.turn/turn-2/a2")!;
  const card = app.layout("id:composer.card")!;
  expect(card.y - last.y - last.height >= 24).toBe(true);
  await app.press("id:chat.rail.item.turn-1");
  await app.waitUntil(() => selected(1));
  await app.press("id:chat.rail.item.turn-2");
  await app.waitUntil(() => selected(2) && app.count("id:chat.jumpToBottom") === 0);
});

test("question shortcuts select, collapse, resume and submit without consuming custom digits", async () => {
  const app = await open("./visual/ProdDecisionCardsApp.tsx", { platform: "macos", width: 960, height: 720 });
  await app.waitFor("id:decision.approval");
  await app.press("id:decision.queue.next");
  await app.waitFor("id:decision.question.options");
  const option = (index: number) => "id:decision.question.option." + index;
  expect(app.layout(option(1))!.y > app.layout(option(0))!.y).toBe(true);
  expect(app.layout("id:decision.question.body")!.height <= 240).toBe(true);
  await app.keyboard.press("3");
  expect(app.accessibility(option(2))?.selected).toBe(true);
  await app.keyboard.press("down");
  expect(app.accessibility(option(0))?.selected).toBe(true);
  await app.keyboard.press("up");
  expect(app.accessibility(option(2))?.selected).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("id:decision.question.expand");
  expect(app.count(option(2))).toBe(0);
  expect(app.count("id:decision.queue")).toBe(0);
  expect(app.texts()).toContain("Question waiting · 2 pending · Expand");
  await app.type("id:composer.input", "draft 1");
  await app.press("id:decision.question.expand");
  await app.keyboard.press("enter");
  const input = "id:decision.question.customInput";
  await app.waitFor(input);
  await app.type(input, "note 2");
  await app.keyboard.press("1");
  expect(app.value(input)).toBe("note 21");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:decision.accepted");
  expect(app.value("id:composer.input")).toBe("draft 1");
});

test("composer popover suspends question selection and submission shortcuts", async () => {
  const app = await open("./visual/ProdDecisionCardsApp.tsx", { platform: "macos", width: 960, height: 720 });
  await app.waitFor("id:decision.approval");
  await app.press("id:decision.queue.next");
  await app.waitFor("id:decision.question.options");
  await app.press("id:decision.question.option.0");
  await app.press("id:decision.question.next");
  await app.waitFor("id:decision.question.submit");
  const chosen = "id:decision.question.option.1";
  await app.press(chosen);
  await app.press("id:composer.permissionMenu");
  for (const key of ["1", "down", "enter"]) {
    await app.waitFor("id:composer.permissionPopover");
    await app.keyboard.press(key);
    expect(app.accessibility(chosen)?.selected).toBe(true);
    expect(app.count("id:decision.accepted")).toBe(0);
  }
});
