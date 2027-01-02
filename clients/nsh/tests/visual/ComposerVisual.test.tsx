import { expect, open, test } from "nsh/test";

const OUT = ".nsh/visual/item204-s2-capture";

for (const theme of ["light", "dark"] as const) {
  test(`offscreen composer active controls & context (${theme})`, async () => {
    const app = await open("./ProdComposerActiveApp.tsx", {
      width: 1120,
      height: 860,
      colorScheme: theme,
    });

    // 模型弹层只负责模型选择，推理强度和 Fast 共用独立入口。
    await app.waitFor("id:composer.planApproveBar");
    await app.waitFor("id:composer.modelMenu");
    expect(app.count("id:composer.modelPopover")).toBe(0);
    await app.press("id:composer.modelMenu");
    await app.waitFor("id:composer.modelPopover");
    await app.waitFor("id:composer.modelSelected.openai.gpt-5.4");
    const card = app.layout("id:composer.card")!;
    const menu = app.layout("id:composer.modelPopover")!;
    expect(menu.y + menu.height).toBeLessThanOrEqual(card.y);
    expect(Math.abs(card.y - menu.y - menu.height - 8)).toBeLessThanOrEqual(1);
    expect(Math.abs(card.x + card.width - menu.x - menu.width)).toBeLessThanOrEqual(1);
    expect(app.count("id:composer.effortGroup")).toBe(0);
    expect(app.count("id:composer.fastSwitch")).toBe(0);
    await app.waitFor("id:composer.permissionMenu");
    await app.waitFor("id:composer.contextMeter");
    expect(app.texts().some((t) => t === "OpenAI")).toBe(true);
    expect(app.texts().some((t) => t === "Anthropic")).toBe(true);
    expect(app.texts().some((t) => t.includes("Quota exceeded"))).toBe(true);
    expect(app.texts().some((t) => t.includes("quota_exceeded"))).toBe(false);
    await app.screenshot(`${OUT}/composer-active-controls-${theme}.png`);
    await app.press("id:composer.effortMenu");
    await app.waitFor("id:composer.effortPopover");
    expect(app.count("id:composer.modelPopover")).toBe(0);
    await app.waitFor("id:composer.fastSwitch");
    const effort = app.layout("id:composer.effortPopover")!;
    const track = app.layout("id:composer.effortGroup")!;
    const fast = app.layout("id:composer.fastSwitch")!;
    expect(effort.y + effort.height <= app.layout("id:composer.card")!.y).toBe(true);
    expect(fast.y >= track.y + track.height).toBe(true);
    expect(fast.width >= effort.width - 24).toBe(true);
    expect(track.width >= effort.width - 24).toBe(true);
    await app.screenshot(`${OUT}/composer-effort-${theme}.png`);
    await app.press("id:composer.fastSwitch");
    await app.waitUntil(() => app.accessibility("id:composer.fastSwitch")?.selected === true);
    await app.screenshot(`${OUT}/composer-fast-${theme}.png`);

    // 场景 (a2)：展开 ContextMeter 弹层展示分段进度条、已用/窗口/输出预留与分类 Token 占比
    await app.press("id:composer.contextMeter");
    await app.waitFor("id:composer.contextPopover");
    expect(app.count("id:composer.effortPopover")).toBe(0);
    await app.waitFor("id:composer.context.ready");
    expect(app.texts().some((t) => t.includes("42%"))).toBe(true);
    await app.screenshot(`${OUT}/composer-context-perm-${theme}.png`);

    // 场景 (a3)：展开独立权限菜单展示紧凑单行说明与 fullAccess 不可用降级提示（无冗余关闭键/常驻免责）
    const permTrigger = app.layout("id:composer.permissionMenu")!;
    expect(permTrigger.width).toBeLessThanOrEqual(32);
    expect(permTrigger.height).toBeLessThanOrEqual(32);
    await app.press("id:composer.permissionMenu");
    await app.waitFor("id:composer.permissionPopover");
    await app.waitFor("id:composer.permissionNotice");
    expect(app.count("id:composer.permissionLimits")).toBe(0);
    expect(app.count("id:composer.permissionPopover.close")).toBe(0);
    await app.screenshot(`${OUT}/composer-permission-menu-${theme}.png`);
  });

  test(`offscreen composer busy queue, triggers & pasted chip (${theme})`, async () => {
    const app = await open("./ProdComposerBusyApp.tsx", {
      width: 1120,
      height: 860,
      colorScheme: theme,
    });

    // 场景 (b)：运行中双按钮（Stop + Send 同时存在）+ ComposerQueueBar + 长文本粘贴折叠芯片 + `@` 触发候选面板
    await app.waitFor("id:composer.queueBar");
    await app.waitFor("id:composer.interrupt");
    await app.waitFor("id:composer.send");
    expect(app.count("id:composer.busyMode")).toBe(0);

    // Anti Box-in-Box Invariant (Option 4A): fused queue tray & rows never draw full 4-sided borders.
    const queueBorders = app.viewStyle("id:composer.queueBar")?.borderWidths ?? [0, 0, 0, 0];
    expect(queueBorders.filter((w) => w > 0).length).toBeLessThanOrEqual(1);
    for (const qid of ["q-1", "q-2"]) {
      const rowBorders = app.viewStyle(`id:composer.queue.item.${qid}`)?.borderWidths ?? [];
      expect(rowBorders.every((w) => w === 0)).toBe(true);
    }

    // 长文本粘贴折叠芯片已就绪
    await app.waitFor("id:composer.pastedChip.0");

    // 输入 `@Chat` 弹出文件/插件/会话候选面板（含 Truncated 提示与插件加载错误提示）
    await app.type("id:composer.input", "@Chat");
    await app.waitFor("id:composer.candidateMenu");
    await app.waitFor("id:composer.candidateMenu.truncated");
    await app.waitFor("id:composer.candidateMenu.errors");

    await app.screenshot(`${OUT}/composer-queue-trigger-${theme}.png`);
  });

  test("offscreen draft model picker clears the input card " + theme, async () => {
    const app = await open("../ComposerUIProbe.tsx", { width: 1120, height: 860, colorScheme: theme });
    await app.press("id:probe.mode.draftUnknown");
    await app.waitFor("id:draft.composer.card");
    await app.press("id:composer.modelMenu");
    await app.waitFor("id:composer.modelPopover");
    const card = app.layout("id:draft.composer.card")!;
    const menu = app.layout("id:composer.modelPopover")!;
    expect(menu.y + menu.height).toBeLessThanOrEqual(card.y);
    expect(Math.abs(card.y - menu.y - menu.height - 8)).toBeLessThanOrEqual(1);
    expect(Math.abs(card.x + card.width - menu.x - menu.width)).toBeLessThanOrEqual(1);
    await app.screenshot(OUT + "/composer-draft-model-" + theme + ".png");
  });

  test(`offscreen draft composer & worktree starter (${theme})`, async () => {
    const app = await open("./ProdComposerDraftApp.tsx", {
      width: 1120,
      height: 860,
      colorScheme: theme,
    });

    // 场景 (c)：DraftComposer 新对话草稿页 + WorktreeStarter 弹层（真实 creating 态禁用发送 + 分支搜索 + Environment 选中态 + 实时 Setting up 进度与取消操作）
    await app.waitFor("id:draft.composer.view");
    await app.waitFor("id:draft.worktreePopover");
    await app.waitFor("id:draft.worktreeStatus");
    await app.waitFor("id:draft.worktreeCancel");
    await app.waitFor("id:draft.phase.busy");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("Worktree · feat/nsh-v1-replacement")),
    );
    expect(app.accessibility("id:draft.composer.send")?.disabled).toBe(true);

    await app.screenshot(`${OUT}/composer-draft-worktree-${theme}.png`);
  });
}

for (const colorScheme of ["light", "dark"] as const) {
  test("offscreen cold composer keeps preparation and cancellation in place (" + colorScheme + ")", async () => {
    const app = await open("../DeferredComposerProbe.tsx", { width: 840, height: 720, colorScheme });
    await app.type("id:composer.input", "Review changes");
    await app.press("id:composer.send");
    await app.waitFor("id:composer.deferredCancel");
    expect(app.enabled("id:composer.send")).toBe(false);
    await app.screenshot(`${OUT}/composer-preparation-${colorScheme}.png`);
    await app.press("id:composer.deferredCancel");
    await app.waitUntil(() => app.value("id:composer.input") === "Review changes");
  });
}
