import manifest from "../nsh.json";
import { expect, open, test } from "nsh/test";
import {
  canFitSidebarWithInspector,
  computeEffectiveSidebarWidth,
} from "../app-shell/AppShell";
import { installActions, shellActions } from "../app-shell/actions";
import { WindowFocusGuard } from "../shared/focusGuard";
import { NotificationDispatcher, notificationThreadKey } from "../app-shell/notifications";
import { CopyFeedbackController, copyToClipboard, type CopyFeedbackState } from "../features/chat/copy";
import {
  ANCHOR_DRIFT_BUDGET_PX,
  ReadingFollowController,
  captureReadingAnchor,
  measureAnchorDrift,
  plainTextOfDocument,
  resolveAnchorOffsetPt,
} from "../features/chat/readingAnchor";
import { Rows } from "../features/chat/rows";
import type { ReadingSnapshot } from "../features/chat/types";
import { openExternalUrl } from "../shared/urls";
import {
  BREAKPOINTS,
  MACOS_TRAFFIC_LIGHT_SAFE_INSET,
  transcriptHorizontalPadding,
  workspaceHeaderPaddingLeft,
} from "../ui-kit/design";

test("block+character reading anchor keeps top block stable when lower code wraps or tail streams", () => {
  const baseText =
    "### Heading\n\nShort intro paragraph.\n\n```ts\nconst veryLongLine = alpha + beta + gamma + delta + epsilon + zeta + eta + theta;\n```\n\nFinal summary paragraph.";
  const snapshot: ReadingSnapshot = {
    threadId: "t1",
    freshness: "fresh",
    pendingUnknownCount: 0,
    canSend: true,
    generation: 1,
    turns: [
      {
        id: "turn-1",
        status: "completed",
        items: [{ id: "item-1", type: "agentMessage", text: baseText }],
      },
    ],
  };
  const row = new Rows(snapshot).at(0);
  const doc = row.document();
  const codeBlock = doc.blocks.find((b) => b.type === "codeBlock");
  expect(codeBlock?.type === "codeBlock").toBe(true);

  // 1. 锚点落在首段（block 0/1）；仅下方单行代码块因窄窗软换行增高时，上方首段目标偏移不得被错误下移！
  const topAnchor = captureReadingAnchor({
    firstVisibleKey: row.key,
    offsetPt: 12,
    atEnd: false,
    doc,
    plainText: plainTextOfDocument(doc),
    rowWidthPt: 760,
    rowHeightPt: 180,
    dpr: 2,
  });
  expect(topAnchor.blockIndex).toBe(0);
  expect(topAnchor.metrics).toEqual({ logicalPt: 12, physicalPx: 24, dpr: 2 });
  // 窄窗使下方代码块换行增高 38pt，但 block 0 未换行 -> 目标偏移严格保持 12pt（0px 漂移）。
  expect(resolveAnchorOffsetPt(topAnchor, doc, plainTextOfDocument(doc), 218, 520)).toBe(12);

  // 2. 尾部流式追加新段落增长行高时，正在阅读的上方段落偏移同样保持精确不变。
  const streamedSnapshot: ReadingSnapshot = {
    ...snapshot,
    turns: [
      {
        id: "turn-1",
        status: "inProgress",
        items: [
          {
            id: "item-1",
            type: "agentMessage",
            text: baseText + "\n\nAppended streaming block 1.\n\nAppended streaming block 2.",
          },
        ],
      },
    ],
  };
  const streamedRow = new Rows(streamedSnapshot).at(0);
  expect(
    resolveAnchorOffsetPt(
      topAnchor,
      streamedRow.document(),
      plainTextOfDocument(streamedRow.document()),
      320,
      760,
    ),
  ).toBe(12);

  // 3. 若目标块位于长段落下方，且上方长段落在窄窗换行变高，则按块前缀增量补偿下移。
  const longUpperText =
    "A ".repeat(80) + "\n\nTarget paragraph below long wrapped block.";
  const upperRow = new Rows({
    ...snapshot,
    turns: [{ id: "turn-2", status: "completed", items: [{ id: "i", type: "agentMessage", text: longUpperText }] }],
  }).at(0);
  const upperDoc = upperRow.document();
  const belowAnchor = captureReadingAnchor({
    firstVisibleKey: upperRow.key,
    offsetPt: 60,
    atEnd: false,
    doc: upperDoc,
    plainText: plainTextOfDocument(upperDoc),
    rowWidthPt: 760,
    rowHeightPt: 120,
    dpr: 2,
  });
  expect(belowAnchor.blockIndex).toBe(1);
  const narrowedTarget = resolveAnchorOffsetPt(
    belowAnchor,
    upperDoc,
    plainTextOfDocument(upperDoc),
    200,
    360,
  );
  expect(narrowedTarget).toBeGreaterThan(60);

  // 4. R2 P1-2 精确反例：宽 640pt、DPR 2、单代码块 60 行单字 "x"、偏移 579pt（行高 1200pt），
  // 尾部追加 60 行各 11 个 ASCII 字符（行高 2340pt）-> 上半部完全未动，偏移必须严格保持 579pt（0px 漂移，而非 164.34pt）。
  const sixtyShortLines = Array.from({ length: 60 }, () => "x").join("\n");
  const sixtyLongLines = Array.from({ length: 60 }, () => "abcdefghijk").join("\n");
  const baseCodeRow = new Rows({
    ...snapshot,
    turns: [
      {
        id: "turn-code",
        status: "inProgress",
        items: [{ id: "c", type: "agentMessage", text: "```ts\n" + sixtyShortLines + "\n```" }],
      },
    ],
  }).at(0);
  const codeDocBefore = baseCodeRow.document();
  const codeAnchor = captureReadingAnchor({
    firstVisibleKey: baseCodeRow.key,
    offsetPt: 579,
    atEnd: false,
    doc: codeDocBefore,
    plainText: plainTextOfDocument(codeDocBefore),
    rowWidthPt: 640,
    rowHeightPt: 1200,
    dpr: 2,
  });
  const grownCodeRow = new Rows({
    ...snapshot,
    turns: [
      {
        id: "turn-code",
        status: "inProgress",
        items: [
          {
            id: "c",
            type: "agentMessage",
            text: "```ts\n" + sixtyShortLines + "\n" + sixtyLongLines + "\n```",
          },
        ],
      },
    ],
  }).at(0);
  const codeDocAfter = grownCodeRow.document();
  const tailTarget = resolveAnchorOffsetPt(
    codeAnchor,
    codeDocAfter,
    plainTextOfDocument(codeDocAfter),
    2340,
    640,
  );
  expect(tailTarget).toBe(579);
  expect(measureAnchorDrift(579, tailTarget, 2).withinBudget).toBe(true);
  expect(measureAnchorDrift(579, tailTarget, 2).driftPx).toBe(0);

  const okDrift = measureAnchorDrift(64, 65.5, 2);
  expect(okDrift.driftPt).toBe(1.5);
  expect(okDrift.driftPx).toBe(3);
  expect(okDrift.withinBudget).toBe(true);

  const badDrift = measureAnchorDrift(64, 66.5, 2);
  expect(badDrift.driftPt).toBe(2.5);
  expect(badDrift.driftPx).toBe(5);
  expect(badDrift.withinBudget).toBe(false);
  expect(ANCHOR_DRIFT_BUDGET_PX).toBe(4);
});

test("bottom-stick yields immediately on interleaved user drag during async measurement and restore", async () => {
  const follow = new ReadingFollowController();
  expect(follow.shouldAutoFollow()).toBe(true);

  // 模拟 P1-3 交错场景：采样开始前锁定代次 -> 两次异步测量之间用户开始拖动 -> restore 必须立即中止，绝不回滚。
  const startInteraction = follow.interactionGeneration();
  let scrolledBack = false;
  const asyncMeasureAndRestore = async () => {
    await Promise.resolve();
    // 第一次测量与第二次测量之间发生用户拖拽。
    follow.onUserDragStart();
    await Promise.resolve();
    if (follow.interactionGeneration() !== startInteraction) return "aborted";
    scrolledBack = true;
    return "restored";
  };
  expect(await asyncMeasureAndRestore()).toBe("aborted");
  expect(scrolledBack).toBe(false);
  expect(follow.shouldAutoFollow()).toBe(false);

  // 恢复期间非程序滚动绝不误归类为程序滚动：向上手滚立即递增代次。
  follow.onScroll({ contentHeight: 2000, offsetY: 1200, viewportHeight: 600, isProgrammatic: false });
  const beforeUp = follow.interactionGeneration();
  follow.onScroll({ contentHeight: 2000, offsetY: 1120, viewportHeight: 600, isProgrammatic: false });
  expect(follow.interactionGeneration()).toBe(beforeUp + 1);
  expect(follow.shouldAutoFollow()).toBe(false);

  // 模拟 R2 P1-3 精确反例：旧位置 579pt -> 用户拖到 469pt -> 异步测量未返回时同一行追加 1 字符，
  // 绝不能重用拖动前的旧锚（579pt）并调用 scrollToIndex({ index: 0, viewOffset: -579 }) 把用户拉回！
  const listFollow = new ReadingFollowController();
  const scrollCalls: Array<{ index: number; viewOffset: number }> = [];
  const staleAnchor = captureReadingAnchor({
    firstVisibleKey: "chat.turn/0/a",
    offsetPt: 579,
    atEnd: false,
    rowWidthPt: 640,
    rowHeightPt: 1200,
    dpr: 2,
  });
  expect(listFollow.recordStableAnchor(staleAnchor, listFollow.interactionGeneration())).toBe(true);
  expect(listFollow.currentStableAnchor()?.anchor.offsetPt).toBe(579);

  // 用户拖到 469pt：onScrollDragStart + onScroll 立即令旧 579pt 锚点失效。
  listFollow.onUserDragStart();
  listFollow.onScroll({ contentHeight: 2000, offsetY: 469, viewportHeight: 600, isProgrammatic: false });
  const dragSeq = listFollow.interactionGeneration();
  let resolvePendingMeasure!: (offset: number) => void;
  let sourceRevision = 1;
  const pendingSample = new Promise<number>((resolve) => {
    resolvePendingMeasure = resolve;
  }).then((offset) => {
    // 采样返回前 source 已变更（+1 字符），丢弃本次过期采样。
    if (sourceRevision !== 1) return;
    listFollow.recordStableAnchor(
      captureReadingAnchor({ firstVisibleKey: "chat.turn/0/a", offsetPt: offset, atEnd: false }),
      dragSeq,
    );
  });

  // 测量尚未返回时同一行追加 1 字符触发流式保位分支：
  sourceRevision = 2;
  const stamped = listFollow.currentStableAnchor();
  if (stamped) {
    scrollCalls.push({ index: 0, viewOffset: -stamped.anchor.offsetPt });
  }
  resolvePendingMeasure(469);
  await pendingSample;
  expect(stamped).toBe(null);
  expect(scrollCalls).toEqual([]);

  // 滚回贴底阈值内重新激活自动跟随（向下 1100 -> 1396pt）。
  follow.onScroll({ contentHeight: 2000, offsetY: 1100, viewportHeight: 600, isProgrammatic: false });
  expect(follow.shouldAutoFollow()).toBe(false);
  follow.onScroll({ contentHeight: 2000, offsetY: 1396, viewportHeight: 600, isProgrammatic: false });
  expect(follow.shouldAutoFollow()).toBe(true);

  // R3 P1-3 精确反例：内容高 2000pt、视口 600pt，在底部 1400pt 主动向上滚到 1394pt（距底 6pt <= 12pt）
  // 必须立即让渡自动跟随（autoFollow=false），随后 1 字符流式追加绝不触发 scrollToEnd，即使收到静止 settle 事件也不恢复；
  // 只有向下回到贴底阈值（1100 -> 1396pt）才重新激活 autoFollow=true。
  const nearBottom = new ReadingFollowController();
  nearBottom.onScroll({ contentHeight: 2000, offsetY: 1400, viewportHeight: 600, isProgrammatic: true });
  expect(nearBottom.shouldAutoFollow()).toBe(true);
  const seqAtBottom = nearBottom.interactionGeneration();
  nearBottom.onScroll({ contentHeight: 2000, offsetY: 1394, viewportHeight: 600, isProgrammatic: false });
  expect(nearBottom.shouldAutoFollow()).toBe(false);
  expect(nearBottom.isAtEnd()).toBe(false);
  expect(nearBottom.interactionGeneration()).toBe(seqAtBottom + 1);
  // 静止 settle 事件停在 1394pt（距底仍 <= 12pt），不得误恢复自动贴底。
  nearBottom.onScroll({ contentHeight: 2000, offsetY: 1394, viewportHeight: 600, isProgrammatic: false });
  expect(nearBottom.shouldAutoFollow()).toBe(false);
  let scrollToEndCount = 0;
  if (nearBottom.shouldAutoFollow()) {
    scrollToEndCount += 1;
  }
  expect(scrollToEndCount).toBe(0);
  // 从 1100pt 向下滚到 1396pt 正常恢复自动跟随。
  nearBottom.onScroll({ contentHeight: 2000, offsetY: 1100, viewportHeight: 600, isProgrammatic: false });
  expect(nearBottom.shouldAutoFollow()).toBe(false);
  nearBottom.onScroll({ contentHeight: 2000, offsetY: 1396, viewportHeight: 600, isProgrammatic: false });
  expect(nearBottom.shouldAutoFollow()).toBe(true);
});

test("copy action never reports Copied unless written and ignores out-of-order stale results", async () => {
  const ok = await copyToClipboard("hello", async () => "written");
  expect(ok).toEqual({ ok: true, label: "Copied" });

  const failed = await copyToClipboard("hello", async () => "failed");
  expect(failed.ok).toBe(false);
  expect(failed.label).toBe("Copy failed");
  expect(failed.label).not.toBe("Copied");

  const unconfirmed = await copyToClipboard("hello", async () => "requested");
  expect(unconfirmed.ok).toBe(false);
  expect(unconfirmed.label).toBe("Copy failed");

  const threw = await copyToClipboard("hello", async () => {
    throw Error("ERR_ACCESS_DENIED");
  });
  expect(threw.ok).toBe(false);
  expect(threw.label).toBe("Copy failed");

  // 乱序 writer：慢的第一次成功（written）晚于快的第二次失败（failed）返回时，绝不能用旧 Copied 覆盖新 Copy failed。
  let current: CopyFeedbackState | null = null;
  const errors: string[] = [];
  const controller = new CopyFeedbackController(
    (s) => {
      current = s;
    },
    (e) => errors.push(e),
    50,
  );
  let resolveFirst!: (v: "written" | "failed") => void;
  const firstPromise = controller.copy(
    "row-1",
    "a",
    () => new Promise((resolve) => { resolveFirst = resolve; }),
  );
  const secondResult = await controller.copy("row-1", "b", async () => "failed");
  expect(secondResult?.ok).toBe(false);
  expect(current).toEqual({ key: "row-1", label: "Copy failed", ok: false });
  expect(errors.length).toBe(1);

  resolveFirst("written");
  expect(await firstPromise).toBe(null);
  expect(current).toEqual({ key: "row-1", label: "Copy failed", ok: false });

  // 发起新复制前立即清除旧 Copied，防止误读过时成功提示。
  await controller.copy("row-1", "ok", async () => "written");
  expect(current).toEqual({ key: "row-1", label: "Copied", ok: true });
  let releasePending!: (v: "failed") => void;
  const pending = controller.copy(
    "row-1",
    "next",
    () => new Promise((resolve) => { releasePending = resolve; }),
  );
  expect(current).toBe(null);
  releasePending("failed");
  await pending;
  expect(current).toEqual({ key: "row-1", label: "Copy failed", ok: false });
  controller.dispose();
});

test("notifications reserve synchronously against concurrent dispatch, cancel stale in-flight, and prune removed threads", async () => {
  const shown: Array<{ id: string; title: string }> = [];
  const closed: string[] = [];
  let releaseShow!: (ok: boolean) => void;
  let showCalls = 0;
  const dispatcher = new NotificationDispatcher({
    permission: async () => "granted",
    show: async (opts) => {
      showCalls += 1;
      shown.push({ id: opts.id, title: opts.title });
      if (showCalls === 1) {
        return new Promise<boolean>((resolve) => {
          releaseShow = resolve;
        });
      }
      return true;
    },
    close: async (id) => {
      closed.push(id);
    },
  });

  const target = { projectId: "p1", threadId: "t1", turnId: "turn-9", event: "needsYou" };
  // 并发两次派发：第一次在 await permission/show 前同步占位，第二次立即去重，show 只调用一次。
  const p1 = dispatcher.dispatch(target, { title: "Action needed" });
  const p2 = dispatcher.dispatch(target, { title: "Action needed" });
  expect(await p2).toEqual({ sent: false, reason: "deduplicated" });

  // 在 p1 尚未完成 show() 期间用户已读清理线程 -> p1 完成后必须判定 stale 并立即 close。
  await dispatcher.clearThread("p1", "t1");
  releaseShow(true);
  expect(await p1).toEqual({ sent: false, reason: "stale" });
  expect(showCalls).toBe(1);
  expect(closed.length).toBeGreaterThanOrEqual(1);

  // 正常派发后按有效线程集合回收已移除线程，防止 Map 无界增长。
  expect((await dispatcher.dispatch(target, { title: "Fresh" })).sent).toBe(true);
  const removed = { projectId: "p1", threadId: "t-removed", event: "failed" };
  expect((await dispatcher.dispatch(removed, { title: "Failed" })).sent).toBe(true);
  expect(dispatcher.trackedCount()).toBe(2);
  dispatcher.pruneThreads(new Set([notificationThreadKey("p1", "t1")]));
  expect(dispatcher.trackedCount()).toBe(1);

  // R2 P2-B 精确反例：old 在途 await permission() -> pruneThreads 移除线程 -> 同键重新出现并派发 new ->
  // 先放行 new 再放行 old -> show() 只能收到 new，old 必须被判 stale 且永不调用 show()！
  const shownTitles: string[] = [];
  const resolvers: Array<() => void> = [];
  const readdDispatcher = new NotificationDispatcher({
    permission: () =>
      new Promise<"granted">((resolve) => {
        resolvers.push(() => resolve("granted"));
      }),
    show: async (opts) => {
      shownTitles.push(opts.title);
      return true;
    },
  });
  const oldPromise = readdDispatcher.dispatch(target, { title: "old" });
  readdDispatcher.pruneThreads(new Set());
  const newPromise = readdDispatcher.dispatch(target, { title: "new" });
  expect(resolvers.length).toBe(2);
  // 先放行 new（index 1），再放行 old（index 0）。
  resolvers[1]();
  expect((await newPromise).sent).toBe(true);
  resolvers[0]();
  expect(await oldPromise).toEqual({ sent: false, reason: "stale" });
  expect(shownTitles).toEqual(["new"]);

  // R3 P2-B 精确反例：old 挂起在 show() -> pruneThreads 移除线程 -> 同键重加并派发 new 且 show(new) 成功 ->
  // 延迟返回 old show() 成功 -> close() 只能关闭 old 独立原生 ID，绝不能误关闭 new 的原生 ID！
  const delayedShown: Array<{ id: string; title: string }> = [];
  const delayedClosed: string[] = [];
  let releaseOldShow!: (ok: boolean) => void;
  let delayedShowCalls = 0;
  const showRaceDispatcher = new NotificationDispatcher({
    permission: async () => "granted",
    show: async (opts) => {
      delayedShowCalls += 1;
      delayedShown.push({ id: opts.id ?? "", title: opts.title });
      if (delayedShowCalls === 1) {
        return new Promise<boolean>((resolve) => {
          releaseOldShow = resolve;
        });
      }
      return true;
    },
    close: async (id) => {
      delayedClosed.push(id);
    },
  });
  const oldShowPromise = showRaceDispatcher.dispatch(target, { title: "old" });
  // 等待 old 进入 show() 挂起。
  await Promise.resolve();
  await Promise.resolve();
  expect(delayedShowCalls).toBe(1);
  showRaceDispatcher.pruneThreads(new Set());
  const newShowResult = await showRaceDispatcher.dispatch(target, { title: "new" });
  expect(newShowResult.sent).toBe(true);
  const newId = newShowResult.sent ? newShowResult.id : "";
  const oldId = delayedShown[0].id;
  expect(oldId).not.toBe(newId);
  releaseOldShow(true);
  expect(await oldShowPromise).toEqual({ sent: false, reason: "stale" });
  expect(delayedClosed).toEqual([oldId]);
  expect(delayedClosed).not.toContain(newId);

  const denied = new NotificationDispatcher({
    permission: async () => "denied",
    show: async () => {
      throw Error("must not call show when denied");
    },
  });
  expect(await denied.dispatch(target, { title: "Ignored" })).toEqual({
    sent: false,
    reason: "permission_denied",
  });
});

test("focus guard checks expected window generation, first responder Find/Palette, IME and active window", () => {
  let active = true;
  let keyWin: string | null = "main";
  const guard = new WindowFocusGuard("main", {
    isAppActive: () => active,
    keyWindowId: () => keyWin,
  });
  guard.setActiveThread("p1:t1");

  const fired: string[] = [];
  const actions = shellActions(
    () => fired.push("search"),
    () => fired.push("create"),
    () => fired.push("find"),
    (dir) => fired.push(dir),
    guard,
  );
  actions.find((a) => a.id === "find")!.onSelect();
  expect(fired).toEqual(["find"]);

  // Find 持有第一响应者时，绝不允许异步回焦把焦点抢回 composer。
  const token = guard.captureToken();
  guard.setFirstResponder("find");
  let restored = 0;
  expect(guard.restoreIfSafe(token, () => restored++, "composer")).toEqual({
    allowed: false,
    reason: "first_responder_blocked",
  });
  expect(restored).toBe(0);

  // Find 中 IME 组合输入同样阻断全局快捷键与回焦。
  guard.setComposing(true);
  actions.find((a) => a.id === "search")!.onSelect();
  expect(fired).toEqual(["find"]);
  guard.setComposing(false);
  guard.setFirstResponder("composer");

  // Palette 处于第一响应者时阻止 findNext/findPrev。
  guard.setFirstResponder("palette");
  actions.find((a) => a.id === "findNext")!.onSelect();
  expect(fired).toEqual(["find"]);
  expect(guard.restoreIfSafe(token, () => restored++, "composer")).toEqual({
    allowed: false,
    reason: "first_responder_blocked",
  });
  guard.setFirstResponder("composer");

  // 切窗或失活阻断动作与回焦。
  keyWin = "manage-1";
  actions.find((a) => a.id === "create")!.onSelect();
  expect(fired).toEqual(["find"]);
  expect(guard.restoreIfSafe(token, () => restored++)).toEqual({
    allowed: false,
    reason: "window_unfocused",
  });

  keyWin = "main";
  active = false;
  expect(guard.restoreIfSafe(token, () => restored++)).toEqual({
    allowed: false,
    reason: "app_inactive",
  });

  // 窗口换代后，绑定在旧代次的菜单/快捷键动作必须被拒绝（不再把当前代次与自身比较）。
  active = true;
  guard.bumpWindowGeneration();
  actions.find((a) => a.id === "find")!.onSelect();
  expect(fired).toEqual(["find"]);
  expect(guard.canDispatchAction("find", 1)).toEqual({
    allowed: false,
    reason: "window_generation_mismatch",
  });

  // 切线程后旧 token 失效，新 token 正常放行。
  const midToken = guard.captureToken();
  guard.setActiveThread("p1:t2");
  expect(guard.restoreIfSafe(midToken, () => restored++)).toEqual({
    allowed: false,
    reason: "thread_generation_mismatch",
  });

  const freshToken = guard.captureToken();
  expect(guard.restoreIfSafe(freshToken, () => restored++)).toEqual({ allowed: true });
  expect(restored).toBe(1);
});

test("Find keeps focus on window resize, preserves match across streaming & Load earlier, and preserves Markdown TextView", async () => {
  const app = await open("./ChatHistory.tsx", { platform: "macos", width: 900, height: 650 });
  await app.waitUntil(() => app.texts().some((v) => v.startsWith("chat.turn/45/a ")));
  await app.press("Find");
  await app.waitFor("id:chat.findbar");
  expect(app.texts()).toContain("Searches loaded messages only");
  expect(app.count("id:chat.loadEarlier")).toBe(1);

  // A typed "M" jumps to the first row and prefetches history before the explicit press.
  await app.paste("id:chat.find", { text: "Message 45" });
  await app.waitUntil(() => app.count("id:chat.match") === 1);
  expect(app.texts()).toContain("1 / 1");
  // 保留 Markdown TextView 渲染，不将 **Message 45** 拍平为带星号的纯文本。
  expect(app.texts().some((t) => t.includes("**Message 45**"))).toBe(false);

  // 打开 Find 时缩放窗口（840 -> 900），焦点仍留在 Find，不得被已消费的回焦请求抢回 composer。
  await app.setViewport(840, 650);
  await app.setViewport(900, 650);
  await app.keyboard.press("x");
  expect(app.value("id:chat.find")).toContain("x");
  // 退格恢复查询词并触发 Load earlier，验证前置历史后仍保留当前查找命中与 1 / 1 计数。
  await app.keyboard.press("backspace");
  await app.waitUntil(() => app.count("id:chat.match") === 1);
  await app.press("id:chat.loadEarlier");
  await app.waitFor("Turns: 60");
  await app.waitUntil(() => app.count("id:chat.match") === 1);
  expect(app.texts()).toContain("1 / 1");

  await app.press("Close find");
  expect(app.count("id:chat.match")).toBe(0);
});

test("switching sidebar thread while Find is open clears Find responder and focuses new thread composer", async () => {
  const app = await open("../verification/Demo.tsx", { platform: "macos", width: 1120, height: 740 });
  await app.waitFor("Stage 0 Host history loaded");
  await app.press("Find");
  await app.waitFor("id:chat.findbar");
  await app.type("id:chat.find", "Stage");
  // 不先点 Close find，直接点击侧栏另一线程：Find 必须同步关闭且新线程输入框获得真实焦点。
  await app.press("id:sidebar.thread/proj-stage0/thread-stage0-alt");
  await app.waitFor("Thread: thread-stage0-alt");
  await app.waitFor("id:chat.findbar", { state: "gone" });
  await app.keyboard.press("z");
  expect(app.value("id:composer.input")).toContain("z");
});

test("Find jump remains stable while unrelated live streaming updates arrive in Demo", async () => {
  const app = await open("../verification/Demo.tsx", { platform: "macos", width: 1120, height: 740 });
  await app.waitFor("Stage 0 Host history loaded");
  await app.press("Load 1,500 Turns");
  await app.waitFor("Turns: 1500");
  await app.press("Find");
  await app.type("id:chat.find", "Turn 750");
  await app.waitUntil(() => app.count("id:chat.match") === 1);
  expect(app.texts()).toContain("1 / 1");
  // 在 Find 命中激活状态下触发无关尾部 64 KiB 流式追加，原有命中不得退化为 0 / N。
  await app.press("Burst 64 KiB");
  await app.waitFor("Turns: 1501");
  await app.waitUntil(() => app.count("id:chat.match") === 1);
  expect(app.texts()).toContain("1 / 1");
  await app.press("Close find");
  expect(app.count("id:chat.match")).toBe(0);
});

test("[R1 P2-1] Show sidebar button expands sidebar in ultra-narrow 840pt and keeps both panes open at >= 900pt", async () => {
  // Ultra-narrow 840pt (< 260 + 260 + 380 = 900): clicking Show sidebar must not be a dead button.
  {
    const app = await open("./visual/ProdChatApp.tsx", {
      platform: "macos",
      width: 840,
      height: 720,
    });
    await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
    await app.press("id:workbench.toggle");
    await app.press("id:workbench.tab.browser");
    await app.waitFor("id:browser.pane");
    await app.waitFor("id:sidebar.expand");
    expect(app.layout("id:sidebar.expand")!.x >= MACOS_TRAFFIC_LIGHT_SAFE_INSET).toBe(true);

    await app.press("id:sidebar.expand");
    await app.waitFor("id:sidebar.collapse");
    await app.waitFor("id:browser.pane", { state: "gone" });
    expect(app.layout("id:sidebar.root")!.width > 0).toBe(true);
  }

  // At 900pt+ (and 1280/1440pt), left sidebar and right workbench coexist independently without mutual collapse.
  {
    const app = await open("./visual/ProdChatApp.tsx", {
      platform: "macos",
      width: 1280,
      height: 800,
    });
    await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
    await app.press("id:workbench.toggle");
    await app.waitFor("id:files.pane");
    expect(app.layout("id:sidebar.root")!.width > 0).toBe(true);
    expect(app.layout("id:inspector.root")!.width > 0).toBe(true);

    await app.press("id:sidebar.collapse");
    await app.waitFor("id:sidebar.expand");
    expect(app.count("id:files.pane")).toBe(1);

    await app.press("id:sidebar.expand");
    await app.waitFor("id:sidebar.collapse");
    expect(app.count("id:files.pane")).toBe(1);
    expect(app.layout("id:sidebar.root")!.width > 0).toBe(true);
  }

  // At 1080pt with a resized 320pt sidebar, opening Explorer must clamp sidebar elastically to 296pt (>= 220pt) instead of mutual collapse, and restore 320pt when Explorer closes!
  {
    const app = await open("./visual/ProdChatApp.tsx", {
      platform: "macos",
      width: 1080,
      height: 800,
    });
    await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
    await app.drag("label:Resize panel", { x: 60 });
    await app.waitUntil(() => (app.layout("id:sidebar.root")?.width ?? 0) >= 315);
    const resizedWidth = app.layout("id:sidebar.root")!.width;

    await app.press("id:workbench.toggle");
    await app.waitFor("id:files.pane");
    expect(app.layout("id:sidebar.root")!.width).toBe(296);
    expect(app.layout("id:inspector.root")!.width).toBe(260);
    // 296 + 1 (handle) + 522 (chat) + 1 (handle) + 260 = 1080
    expect(app.layout("id:chat.list")!.width).toBeGreaterThanOrEqual(520);
    const perm = app.layout("id:composer.permissionMenu")!;
    const model = app.layout("id:composer.modelMenu")!;
    expect(perm.x + perm.width).toBeLessThanOrEqual(model.x);

    // Toggling sidebar collapse/expand keeps Explorer open.
    await app.press("id:sidebar.collapse");
    await app.waitFor("id:sidebar.expand");
    expect(app.count("id:files.pane")).toBe(1);
    await app.press("id:sidebar.expand");
    await app.waitFor("id:sidebar.collapse");
    expect(app.count("id:files.pane")).toBe(1);
    expect(app.layout("id:sidebar.root")!.width).toBe(296);

    // Closing Explorer restores the user's preferred resized sidebar width.
    await app.press("id:workbench.close");
    await app.waitFor("id:workbench.tabbar", { state: "gone" });
    await app.waitUntil(() => app.layout("id:sidebar.root")?.width === resizedWidth);
  }
});

test("openExternalUrl rejects control chars and empty host, layout tokens match DESIGN.md, and zero Tray exists", async () => {
  const opened: string[] = [];
  const opener = async (url: string) => {
    opened.push(url);
    return { opened: true };
  };
  expect(await openExternalUrl("https://example.com/docs", opener)).toBe(true);
  expect(await openExternalUrl("http://127.0.0.1:8123/", opener)).toBe(true);
  for (const bad of [
    "",
    "https://",
    "http:///",
    "https://example.com/\nfoo",
    "https://example.com/\r\nfoo",
    "https://example.com/\0foo",
    " https://example.com",
    "javascript:alert(1)",
    "file:///etc/passwd",
  ]) {
    expect(await openExternalUrl(bad, opener)).toBe(false);
  }
  expect(opened).toEqual(["https://example.com/docs", "http://127.0.0.1:8123/"]);

  expect(manifest.capabilities.clipboard).toBe(true);
  expect(manifest.capabilities.notifications).toBe(true);
  expect(manifest.capabilities.openUrl.schemes).toEqual(["http", "https"]);
  expect(manifest.capabilities.webview).toEqual({
    hosts: ["*"],
    runtimeOrigin: true,
    input: true,
  });

  // 核对宽窄断点内边距、阅读宽度与折叠侧栏 macOS 交通灯安全区对齐 Electron。
  expect(BREAKPOINTS.readingMaxWidth).toBe(768);
  expect(MACOS_TRAFFIC_LIGHT_SAFE_INSET).toBe(88);
  expect(transcriptHorizontalPadding(840)).toBe(12);
  expect(transcriptHorizontalPadding(1440)).toBe(20);
  const nativeBar = { currentPlatform: "macos", nativeTitleBar: true, sidebarVisible: false };
  expect(workspaceHeaderPaddingLeft({ ...nativeBar, titleBarLeftInset: 78 })).toBe(12);
  expect(workspaceHeaderPaddingLeft({ ...nativeBar, titleBarLeftInset: 96 })).toBe(12);
  expect(workspaceHeaderPaddingLeft({ ...nativeBar, titleBarLeftInset: 66 })).toBe(22);
  expect(workspaceHeaderPaddingLeft({ ...nativeBar, sidebarVisible: true })).toBe(12);
  expect(workspaceHeaderPaddingLeft({ sidebarVisible: true, currentPlatform: "macos" })).toBe(12);
  expect(workspaceHeaderPaddingLeft({ sidebarVisible: false, currentPlatform: "macos" })).toBe(88);
  expect(
    workspaceHeaderPaddingLeft({
      sidebarVisible: false,
      currentPlatform: "macos",
      titleBarLeftInset: 96,
    }),
  ).toBe(96);
  expect(
    workspaceHeaderPaddingLeft({
      sidebarVisible: false,
      currentPlatform: "macos",
      windowMode: "fullScreen",
    }),
  ).toBe(12);
  expect(workspaceHeaderPaddingLeft({ sidebarVisible: false, currentPlatform: "linux" })).toBe(12);

  // 三栏最小并排判定：按最小侧栏宽度（220）+ minInspector(260) + minChat(524) = 1004 判定，确保 1080pt 即使侧栏被拖宽到 320pt 仍保持三栏共存。
  expect(
    canFitSidebarWithInspector({ windowWidth: 839, sidebarWidth: 260, inspectorWidth: 420, demo: false }),
  ).toBe(false);
  expect(
    canFitSidebarWithInspector({ windowWidth: 1003, sidebarWidth: 260, inspectorWidth: 420, demo: false }),
  ).toBe(false);
  expect(
    canFitSidebarWithInspector({ windowWidth: 1004, sidebarWidth: 320, inspectorWidth: 620, demo: false }),
  ).toBe(true);
  expect(
    computeEffectiveSidebarWidth({ windowWidth: 1080, preferredWidth: 320, inspectorOpen: true, demo: false }),
  ).toBe(296);
  expect(
    computeEffectiveSidebarWidth({ windowWidth: 1080, preferredWidth: 320, inspectorOpen: false, demo: false }),
  ).toBe(320);
  expect(
    computeEffectiveSidebarWidth({ windowWidth: 1440, preferredWidth: 320, inspectorOpen: true, demo: false }),
  ).toBe(320);
  expect(
    canFitSidebarWithInspector({ windowWidth: 1080, sidebarWidth: 260, inspectorWidth: 620, demo: false }),
  ).toBe(true);
  expect(
    canFitSidebarWithInspector({ windowWidth: 1280, sidebarWidth: 260, inspectorWidth: 620, demo: false }),
  ).toBe(true);
  expect(
    canFitSidebarWithInspector({ windowWidth: 1440, sidebarWidth: 260, inspectorWidth: 620, demo: false }),
  ).toBe(true);

  expect(installActions.toString()).not.toContain("Tray");
});
