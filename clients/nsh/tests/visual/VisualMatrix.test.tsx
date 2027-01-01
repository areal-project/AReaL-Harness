import {
  expect,
  open,
  test,
  type AccessibilityNode,
  type LayoutFrame,
  type LayoutTreeNode,
} from "nsh/test";
import { sidebarSurfaceTint } from "../../ui-kit/design";
import { ANCHOR_DRIFT_BUDGET_PX } from "../../features/chat/readingAnchor";

// 独立视觉规格常量（禁止从生产 ui-kit 导入，防止实现与测试同步漂移）。
const SPEC_TITLE_BAR_HEIGHT_PT = 46;
const SPEC_TRAFFIC_LIGHT_SAFE_INSET_PT = 88;
const SPEC_MAX_ACTION_BUTTON_WIDTH_PT = 260;

type VisualRuntimeGlobals = Record<string, unknown> & {
  __AREAL_NSH_VISUAL_BROWSE_HOST__?: unknown;
  __AREAL_NSH_VISUAL_BROWSE_PORT__?: unknown;
  __AREAL_NSH_VISUAL_ENTRY_PREFIX__?: unknown;
};

/** 解析视觉测试夹具入口路径，兼容 visual.sh 隔离包装入口与独立运行。 */
function visualEntry(filename: string): string {
  const prefix = (globalThis as VisualRuntimeGlobals).__AREAL_NSH_VISUAL_ENTRY_PREFIX__;
  return typeof prefix === "string" && prefix.length > 0 ? `${prefix}${filename}` : `./${filename}`;
}

/** 读取 visual.sh 传入的离线回环服务器监听地址与实际绑定端口；缺失或非法时显式失败，绝不静默回退写死端口。 */
function resolveVisualBrowseTarget(): { host: string; port: number } {
  const runtimeGlobals = globalThis as VisualRuntimeGlobals;
  const envPort = process.env.AREAL_NSH_VISUAL_BROWSE_PORT;
  const injectedPort = runtimeGlobals.__AREAL_NSH_VISUAL_BROWSE_PORT__;
  const rawPort =
    envPort !== undefined && envPort.trim() !== ""
      ? envPort.trim()
      : typeof injectedPort === "string" || typeof injectedPort === "number"
        ? String(injectedPort).trim()
        : "";
  if (!rawPort) {
    throw new Error(
      "AREAL_NSH_VISUAL_BROWSE_PORT is required: run via clients/nsh/verification/visual.sh so the actual bound loopback port is passed into the test.",
    );
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid visual browse fixture port: "${rawPort}"`);
  }
  const envHost = process.env.AREAL_NSH_VISUAL_BROWSE_HOST;
  const injectedHost = runtimeGlobals.__AREAL_NSH_VISUAL_BROWSE_HOST__;
  const host =
    (envHost && envHost.trim()) ||
    (typeof injectedHost === "string" && injectedHost.trim()) ||
    "127.0.0.1";
  return { host, port };
}

const DEBUG_BLACKLIST = [
  "Widen",
  "Narrow",
  "Dark Theme",
  "Light Theme",
  "FPS Overlay",
  "Show Inspector",
  "Hide Inspector",
  "State: ",
  "IME: ",
  "Unknown: ",
  "Turns: ",
  "AReaL NSH",
  "AReaL Demo",
  "Thread: ",
  "Enter to send",
  "支持 macOS 中文拼音输入法",
  "DERIVED CONTEXT",
  "isolated watch slot",
] as const;

function flatten(nodes: LayoutTreeNode[]): LayoutTreeNode[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children)]);
}

function flattenAx(node: AccessibilityNode | null): AccessibilityNode[] {
  if (!node) return [];
  return [node, ...node.children.flatMap((child) => flattenAx(child))];
}

function intersectArea(a: LayoutFrame, b: LayoutFrame): number {
  const x = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const y = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return x * y;
}

const RAW_UUID_RECEIPT_PATTERN = /\b(?:Accepted|Queued)\s*·\s*[0-9a-f-]{8,}/i;

function assertNoDebugLeak(texts: string[], context: string) {
  for (const forbidden of DEBUG_BLACKLIST) {
    const hit = texts.find((t) => t.includes(forbidden));
    if (hit !== undefined) {
      throw new Error(`[${context}] debug string leaked into production UI: ${forbidden} in "${hit}"`);
    }
  }
  const uuidHit = texts.find((t) => RAW_UUID_RECEIPT_PATTERN.test(t));
  if (uuidHit !== undefined) {
    throw new Error(`[${context}] raw receipt UUID leaked into production UI: "${uuidHit}"`);
  }
}

function assertProdChromeGeometry(
  app: Awaited<ReturnType<typeof open>>,
  nodes: LayoutTreeNode[],
  width: number,
  height: number,
  context: string,
) {
  const byId = (id: string) => nodes.find((n) => n.testID === id);
  const titleBar = byId("workspace.titlebar");
  expect(Boolean(titleBar)).toBe(true);
  expect(titleBar!.frame.y).toBe(0);
  expect(titleBar!.frame.height).toBe(SPEC_TITLE_BAR_HEIGHT_PT);

  const toolbar = byId("workspace.toolbar");
  expect(Boolean(toolbar)).toBe(true);
  expect(
    toolbar!.frame.y >= 0 && toolbar!.frame.y + toolbar!.frame.height <= SPEC_TITLE_BAR_HEIGHT_PT + 1,
  ).toBe(true);
  expect(toolbar!.frame.x + toolbar!.frame.width <= width + 1).toBe(true);

  const sidebar = byId("sidebar.root");
  const sidebarNodeSet = new Set<LayoutTreeNode>();
  if (sidebar && !sidebar.hidden && sidebar.frame.width > 0) {
    expect(sidebar.frame.height).toBe(height);
    const sidebarBottom = sidebar.frame.y + sidebar.frame.height;
    const footer = byId("sidebar.footer");
    expect(Boolean(footer)).toBe(true);
    expect(footer!.frame.y + footer!.frame.height <= sidebarBottom + 1).toBe(true);
    expect(footer!.clipped).toBe(false);
    // 侧栏内部不得有节点裁切溢出侧栏底边。
    const sidebarNodes = flatten(sidebar.children);
    for (const child of sidebarNodes) {
      sidebarNodeSet.add(child);
      if (child.testID === "surface.settings" || child.testID === "sidebar.footer") {
        expect(child.clipped).toBe(false);
        expect(child.frame.y + child.frame.height <= sidebarBottom + 1).toBe(true);
      }
    }
    if (titleBar) {
      expect(intersectArea(sidebar.frame, titleBar.frame)).toBe(0);
    }
  }

  // 所有预期顶栏工具节点必须全部存在、可见且单行互不重叠（禁止静默过滤缺失节点）。
  const toolIds = [
    "workbench.toggle",
    "workspace.more",
  ] as const;
  const toolFrames = toolIds.map((id) => {
    const node = byId(id);
    if (!node || node.hidden) {
      throw new Error(`[${context}] expected workspace toolbar control missing or hidden: ${id}`);
    }
    expect(node.clipped).toBe(false);
    expect(node.frame.width > 0 && node.frame.height > 0).toBe(true);
    return node;
  });
  for (let i = 0; i < toolFrames.length; i++) {
    const f = toolFrames[i].frame;
    expect(f.y >= 0 && f.y + f.height <= SPEC_TITLE_BAR_HEIGHT_PT + 1).toBe(true);
    if (i > 0) {
      const prev = toolFrames[i - 1].frame;
      expect(prev.x + prev.width <= f.x + 1).toBe(true);
    }
  }

  // 全量检查主工作区与侧面板中所有可见主/次操作按钮均未发生横向拉伸（严格 < 260pt）。
  // 多轮对话会复用消息文本的 testID，按布局树顺序逐个查询，避免唯一选择器提前终止检查。
  const occurrences = new Map<string, number>();
  for (const node of nodes) {
    if (!node.testID) continue;
    const index = occurrences.get(node.testID) ?? 0;
    occurrences.set(node.testID, index + 1);
    if (node.hidden || sidebarNodeSet.has(node)) continue;
    // 折叠手风琴触发行（Technical details）按设计占满折叠容器宽，其余按钮均受防拉伸宽度守卫约束。
    if (node.testID === "connection.details.toggle") continue;
    const ax = app.accessibility("id:" + node.testID + " >> nth=" + index);
    if (ax?.role === "button") {
      if (node.frame.width <= 0 || node.frame.width >= SPEC_MAX_ACTION_BUTTON_WIDTH_PT) {
        throw new Error(
          `[${context}] production action button ${node.testID} stretched or empty: width=${node.frame.width}`,
        );
      }
    }
  }

  // 同时按可访问角色扫描无 testID 的按钮（如 Find Prev/Next 按钮），确保无遗漏。
  const sidebarAxNames = new Set(
    flattenAx(app.accessibility("id:sidebar.root"))
      .filter((n) => n.role === "button" && n.name)
      .map((n) => n.name),
  );
  for (const axNode of flattenAx(app.accessibility())) {
    if (axNode.role !== "button" || !axNode.name) continue;
    if (axNode.name === "Technical details" || sidebarAxNames.has(axNode.name)) continue;
    const selector = `role:button[${axNode.name}]`;
    if (app.count(selector) !== 1) continue;
    const frame = app.layout(selector);
    if (!frame || frame.hidden) continue;
    if (sidebar && !sidebar.hidden && intersectArea(frame, sidebar.frame) > 0) continue;
    if (frame.width <= 0 || frame.width >= SPEC_MAX_ACTION_BUTTON_WIDTH_PT) {
      throw new Error(
        `[${context}] production accessible button "${axNode.name}" stretched or empty: width=${frame.width}`,
      );
    }
  }
}

// ─── Demo 矩阵（保留原有 4 帧逻辑/锚点回归门禁） ───
for (const [width, height] of [[840, 720], [1440, 900]]) {
  for (const theme of ["light", "dark"] as const) {
    const name = width + "-" + theme;
    test("macOS " + name, async () => {
      const app = await open(visualEntry("MatrixApp.tsx"), { width, height, colorScheme: theme });
      await app.waitFor("Turns: 10");
      await app.setViewport(width, height);
      await app.waitUntil(() => app.count("id:chat.turn/4/answer") === 1);
      const nodes = flatten(app.layoutTree());
      const frame = (id: string, clipped = false) => {
        const matches = nodes.filter((n) => n.testID === id);
        expect(matches.length).toBe(1);
        const node = matches[0];
        expect(node.hidden).toBe(false);
        expect(node.clipped).toBe(clipped);
        return node.frame;
      };
      expect(frame("sidebar.root").height).toBe(height);
      const list = frame("chat.list");
      expect(list.x + list.width).toBe(width);
      const row = frame("chat.turn/3/answer", true);
      const anchorOffsetPt = list.y - row.y;
      const driftPt = Math.abs(anchorOffsetPt - 12);
      // 逻辑误差 <= 1pt；物理 DPR 由 visual.mjs 从实际 PNG 像素尺寸实测并校验（2x 下 <= 2px <= 4px）。
      expect(driftPt <= 1).toBe(true);
      expect(ANCHOR_DRIFT_BUDGET_PX).toBe(4);
      const codeRow = frame("chat.turn/4/answer");
      expect(codeRow.height).toBeGreaterThan(200);
      expect(codeRow.x + codeRow.width <= list.x + list.width).toBe(true);
      const input = frame("composer.input");
      expect(input.y + input.height <= frame("composer.send").y).toBe(true);
      console.log(name, JSON.stringify({ list, row, codeRow, input, anchorOffsetPt, driftPt }));
      expect(app.viewStyle("id:sidebar.root")?.backgroundColor).toBe(sidebarSurfaceTint(theme));
      await app.screenshot(".nsh/visual/capture/" + name + ".png");
      if (width === 840 && theme === "light") {
        await app.press("Show Inspector");
        await app.waitFor("Hide Inspector");
        await app.setViewport(839, height);
        await app.waitUntil(() => app.layout("id:chat.list")!.x === 0);
        await app.setViewport(840, height);
        await app.waitUntil(() => app.layout("id:chat.list")!.x === list.x);
      }
    });
  }
}

// ─── 1. 生产断连/恢复态（Light & Dark） ───
for (const theme of ["light", "dark"] as const) {
  const name = `prod-offline-${theme}`;
  test("production " + name, async () => {
    const app = await open(visualEntry("ProdOfflineApp.tsx"), {
      width: 1120,
      height: 740,
      colorScheme: theme,
    });
    await app.waitFor("id:workspace.offline");
    expect(app.count("id:projectless.envStrip")).toBe(0);
    expect(app.count("id:projectless.composer.input")).toBe(0);
    await app.waitFor("id:connection.reconnect");
    const texts = app.texts();
    assertNoDebugLeak(texts, name);
    // 原始 Error: 异常串必须折叠在 Technical details 内，默认不得暴露。
    expect(texts.some((t) => t.includes("Error:") || t.includes("ECONNREFUSED"))).toBe(false);
    expect(texts).toContain("Technical details");
    const reconnectFrame = app.layout("id:connection.reconnect")!;
    expect(reconnectFrame.width > 0 && reconnectFrame.width < SPEC_MAX_ACTION_BUTTON_WIDTH_PT).toBe(true);
    assertProdChromeGeometry(app, flatten(app.layoutTree()), 1120, 740, name);
    await app.screenshot(".nsh/visual/capture/" + name + ".png");
  });
}

// ─── 2. 生产已连接空工作区态 ───
test("production prod-empty-light", async () => {
  const name = "prod-empty-light";
  const app = await open(visualEntry("ProdEmptyApp.tsx"), {
    width: 1120,
    height: 740,
    colorScheme: "light",
  });
  await app.waitFor("id:workspace.empty");
  await app.waitFor("id:empty.newConversation");
  const texts = app.texts();
  assertNoDebugLeak(texts, name);
  const newBtn = app.layout("id:empty.newConversation")!;
  expect(newBtn.width > 0 && newBtn.width < SPEC_MAX_ACTION_BUTTON_WIDTH_PT).toBe(true);
  const nodes = flatten(app.layoutTree());
  assertProdChromeGeometry(app, nodes, 1120, 740, name);
  // 侧栏 Footer 仅含 Settings，绝不出现 Changes/Browser/Terminal/Side Chat。
  const footerNode = nodes.find((n) => n.testID === "sidebar.footer")!;
  const footerChildIds = flatten(footerNode.children)
    .map((n) => n.testID)
    .filter(Boolean);
  expect(footerChildIds).toEqual(["surface.settings"]);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
});

for (const [locale, colorScheme, scenario] of [
  ["en", "light", "empty"],
  // Collapsing the sidebar may remount the composer. Keep the offline state for the capture.
  ["zh-CN", "dark", "catalogAlwaysFail"],
] as const) {
  test("production projectless catalog " + locale, async () => {
    const app = await open(visualEntry("../ParityLoop2Probe.tsx"), {
      width: 380, height: 650, colorScheme,
      storage: { scene: "empty", scenario, "areal:nsh:settings-locale": locale },
    });
    await app.waitFor("id:sidebar.collapse");
    await app.press("id:sidebar.collapse");
    await app.waitUntil(() => app.layout("id:workspace.empty")?.x === 0);
    await app.waitFor("id:projectless.catalog.retry");
    await app.waitFor(locale === "en" ? "No models configured." : "无法加载模型列表");
    const strip = app.layout("id:projectless.envStrip")!;
    for (const action of ["settings", "retry"]) {
      const box = app.layout("id:projectless.catalog." + action)!;
      expect(!box.clipped && box.x >= 0 && box.x + box.width <= 380).toBe(true);
      expect(box.y + box.height + 8 <= strip.y).toBe(true);
    }
    expect(app.count("id:workspace.offline")).toBe(0);
    await app.screenshot(".nsh/visual/capture/prod-projectless-" + locale + ".png");
  });
}

// ─── 3 & 4. 生产活跃对话态（Compact 840×720 & Wide 1440×900，Light & Dark） ───
for (const [label, width, height] of [
  ["compact", 840, 720],
  ["wide", 1440, 900],
] as const) {
  for (const theme of ["light", "dark"] as const) {
    const name = `prod-chat-${label}-${theme}`;
    test("production " + name, async () => {
      const app = await open(visualEntry("ProdChatApp.tsx"), {
        width,
        height,
        colorScheme: theme,
      });
      await app.waitUntil(
        () => app.accessibility("id:workspace.title")?.name === "Refactor NSH desktop chrome",
      );
      await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
      const texts = app.texts();
      assertNoDebugLeak(texts, name);
      expect(app.count("id:host.upgrade")).toBe(0);
      expect(texts.some(t => t.includes("Older Host"))).toBe(false);
      expect(app.count("id:chat.findbar")).toBe(0);
      expect(app.count("id:composer.unknownAlert")).toBe(0);
      expect(app.count("id:composer.checkReceipt")).toBe(0);
      const nodes = flatten(app.layoutTree());
      assertProdChromeGeometry(app, nodes, width, height, name);
      const listAx = app.accessibility("id:chat.list");
      expect(listAx?.value).toBe("turns=2;completed=2;replies=2;gw=gen-prod;last=turn-2");
      const list = app.layout("id:chat.list")!;
      // 生产模式下 chat.list 必须贴齐聊天主栏右缘，滚动条不内缩，且右对齐用户气泡与滚动条留足间距。
      expect(Math.abs(list.x + list.width - width)).toBeLessThanOrEqual(2);
      const userBubble = app.layout("id:chat.user.bubble.u2") ?? app.layout("id:chat.user.bubble.u1")!;
      expect(list.x + list.width - (userBubble.x + userBubble.width)).toBeGreaterThanOrEqual(
        label === "wide" ? 40 : 12,
      );
      const codeRow = app.layout("id:chat.turn/turn-1/a1")!;
      expect(codeRow.x + codeRow.width <= list.x + list.width + 1).toBe(true);
      const composerCard = app.layout("id:composer.card")!;
      expect(composerCard.width <= 768 + 1).toBe(true);
      const permission = app.layout("id:composer.permissionMenu")!;
      const model = app.layout("id:composer.modelMenu")!;
      expect(permission.x + permission.width <= model.x).toBe(true);
      const sendBtn = app.layout("id:composer.send")!;
      expect(sendBtn.width <= 36 && sendBtn.height <= 36).toBe(true);
      await app.screenshot(".nsh/visual/capture/" + name + ".png");
    });
  }
}

// ─── 5. 生产右侧 Inspector（Side Chat）+ 底部 Terminal 态 ───
test("production prod-inspector-side-light", async () => {
  const name = "prod-inspector-side-light";
  const app = await open(visualEntry("ProdChatApp.tsx"), {
    width: 1440,
    height: 900,
    colorScheme: "light",
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.side");
  await app.waitFor("id:side.pane");
  await app.press("id:workbench.tab.terminal");
  await app.waitFor("id:terminal.pane");
  const texts = app.texts();
  assertNoDebugLeak(texts, name);
  const nodes = flatten(app.layoutTree());
  assertProdChromeGeometry(app, nodes, 1440, 900, name);
  const titleBar = app.layout("id:workspace.titlebar")!;
  const inspectorHeader = app.layout("id:workbench.tabbar")!;
  expect(inspectorHeader.y).toBe(titleBar.y);
  expect(inspectorHeader.height).toBe(SPEC_TITLE_BAR_HEIGHT_PT);
  const sidebar = app.layout("id:sidebar.root")!;
  const inspector = app.layout("id:inspector.root")!;
  const terminal = app.layout("id:terminal.pane")!;
  expect(intersectArea(sidebar, inspector)).toBe(0);
  expect(terminal.x).toBeGreaterThanOrEqual(inspector.x - 1);
  expect(terminal.x + terminal.width).toBeLessThanOrEqual(inspector.x + inspector.width + 1);
  await app.press("id:workbench.tab.side");
  await app.waitFor("id:side.pane");
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
  // 主栏保留工具栏宽度后，消息列表仍有内边距。用无内缩的标题栏边界核对侧栏让位与恢复。
  await app.setViewport(839, 900);
  await app.waitFor("id:sidebar.expand");
  expect(app.layout("id:workspace.titlebar")!.x).toBe(0);
  await app.setViewport(1440, 900);
  await app.waitFor("id:sidebar.footer");
  expect(app.layout("id:workspace.titlebar")!.x).toBe(titleBar.x);
  expect(app.layout("id:chat.list")!.x).toBeGreaterThan(0);
});

// ─── 5b. 生产三栏独立开关（Sidebar + Chat + Explorer，1440×900 与 1280×800 互不顶掉） ───
for (const [width, height, theme] of [
  [1440, 900, "light"],
  [1440, 900, "dark"],
  [1280, 800, "light"],
] as const) {
  const name = `prod-3pane-explorer-${width}-${theme}`;
  test("production " + name, async () => {
    const app = await open(visualEntry("ProdChatApp.tsx"), {
      width,
      height,
      colorScheme: theme,
    });
    await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
    await app.press("id:workbench.toggle");
    await app.waitFor("id:files.pane");
    // Explorer 顶部不再渲染冗余的二级 Files × 标题栏。
    expect(app.count("id:files.close")).toBe(0);
    const sidebar = app.layout("id:sidebar.root")!;
    const chatList = app.layout("id:chat.list")!;
    const inspector = app.layout("id:inspector.root")!;
    expect(sidebar.width).toBeGreaterThan(0);
    expect(inspector.width).toBeGreaterThan(0);
    expect(chatList.width).toBeGreaterThanOrEqual(380);
    // 聊天滚动条贴齐右侧工作台分隔线，且三栏零重叠。
    expect(Math.abs(chatList.x + chatList.width - inspector.x)).toBeLessThanOrEqual(2);
    expect(intersectArea(sidebar, chatList)).toBe(0);
    expect(intersectArea(chatList, inspector)).toBe(0);
    expect(intersectArea(sidebar, inspector)).toBe(0);
    const userBubble = app.layout("id:chat.user.bubble.u2") ?? app.layout("id:chat.user.bubble.u1")!;
    expect(chatList.x + chatList.width - (userBubble.x + userBubble.width)).toBeGreaterThanOrEqual(12);
    // 三栏并排下输入工具栏的权限与模型菜单绝不重叠。
    const permission = app.layout("id:composer.permissionMenu")!;
    const model = app.layout("id:composer.modelMenu")!;
    expect(permission.x + permission.width <= model.x).toBe(true);
    await app.screenshot(".nsh/visual/capture/" + name + ".png");

    // 折叠与展开左侧栏绝不关闭右侧 Explorer；关闭与重开右侧栏绝不折叠左侧栏。
    await app.press("id:sidebar.collapse");
    await app.waitFor("id:sidebar.expand");
    expect(app.count("id:inspector.root")).toBe(1);
    await app.press("id:sidebar.expand");
    await app.waitFor("id:sidebar.footer");
    expect(app.count("id:inspector.root")).toBe(1);
    expect(app.layout("id:sidebar.root")!.width).toBeGreaterThan(0);
    await app.press("id:workbench.close");
    await app.waitFor("id:workbench.tabbar", { state: "gone" });
    expect(app.layout("id:sidebar.root")!.width).toBeGreaterThan(0);
    await app.press("id:workbench.toggle");
    await app.waitFor("id:files.pane");
    expect(app.layout("id:sidebar.root")!.width).toBeGreaterThan(0);
  });
}

// ─── 6. 生产全局 Toast 顶部居中态（严禁与侧栏/Footer 相交） ───
test("production prod-toast-topcenter-light", async () => {
  const name = "prod-toast-topcenter-light";
  const app = await open(visualEntry("ProdOfflineApp.tsx"), {
    width: 1120,
    height: 740,
    colorScheme: "light",
  });
  await app.waitFor("id:workspace.offline");
  await app.press("id:surface.tasks");
  await app.waitFor("id:shell.notice");
  const texts = app.texts();
  assertNoDebugLeak(texts, name);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 1120, 740, name);
  const sidebar = app.layout("id:sidebar.root")!;
  const footer = app.layout("id:sidebar.footer")!;
  const toast = app.layout("id:shell.notice")!;
  expect(intersectArea(toast, sidebar)).toBe(0);
  expect(intersectArea(toast, footer)).toBe(0);
  expect(toast.y < 140).toBe(true);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
});

// ─── 7. 生产在途发送 UNKNOWN 待核查态（Dark） ───
test("production prod-unknown-receipt-dark", async () => {
  const name = "prod-unknown-receipt-dark";
  const app = await open(visualEntry("ProdUnknownApp.tsx"), {
    width: 1120,
    height: 740,
    colorScheme: "dark",
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.type("id:composer.input", "Verify deployment rollback checklist");
  await app.press("id:composer.send");
  await app.waitFor("id:composer.unknownAlert");
  await app.waitFor("id:composer.checkReceipt");
  const texts = app.texts();
  assertNoDebugLeak(texts, name);
  // Outgoing queue owns the unconfirmed text. The editor belongs to the next draft.
  await app.waitFor("id:composer.local.unknown");
  expect(app.count("id:composer.local.unknown")).toBe(1);
  const pendingText = app.texts("id:composer.local.unknown").join("");
  expect(pendingText).toBe("Submission status unconfirmedVerify deployment rollback checklist");
  expect(app.value("id:composer.input")).toBe("");
  expect(pendingText.includes("Retry")).toBe(false);
  const checkBtn = app.layout("id:composer.checkReceipt")!;
  expect(checkBtn.width > 0 && checkBtn.width < SPEC_MAX_ACTION_BUTTON_WIDTH_PT).toBe(true);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 1120, 740, name);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
});

// ─── 8. 生产 Cmd+F 会话内查找展开态 ───
test("production prod-find-open-light", async () => {
  const name = "prod-find-open-light";
  const app = await open(visualEntry("ProdChatApp.tsx"), {
    width: 1120,
    height: 740,
    colorScheme: "light",
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  expect(app.count("id:chat.findbar")).toBe(0);
  const listBefore = app.layout("id:chat.list")!;
  await app.keyboard.press("mod+f");
  await app.waitFor("id:chat.findbar");
  await app.type("id:chat.find", "Unified 46pt");
  await app.waitUntil(() => app.count("id:chat.match") === 1);
  const texts = app.texts();
  assertNoDebugLeak(texts, name);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 1120, 740, name);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
  // 关闭查找栏后垂直阅读空间自动回收。
  await app.press("id:chat.find.close");
  await app.waitFor("id:chat.findbar", { state: "gone" });
  expect(app.layout("id:chat.list")!.y).toBe(listBefore.y);
});

// ─── 9. 手动收起侧栏 + 长中文标题（宽窗 Light，断言首控件与标题严格 x >= 88pt） ───
test("production prod-collapsed-manual-wide-light", async () => {
  const name = "prod-collapsed-manual-wide-light";
  const app = await open(visualEntry("ProdChineseApp.tsx"), {
    width: 1440,
    height: 900,
    colorScheme: "light",
  });
  await app.waitUntil(
    () => app.accessibility("id:workspace.title")?.name === "分析模型配置可获取但保存后应用报错的原因",
  );
  await app.press("id:sidebar.collapse");
  await app.waitFor("id:sidebar.expand");
  const expandFrame = app.layout("id:sidebar.expand")!;
  const titleFrame = app.layout("id:workspace.title")!;
  expect(expandFrame.x >= SPEC_TRAFFIC_LIGHT_SAFE_INSET_PT).toBe(true);
  expect(titleFrame.x > expandFrame.x + expandFrame.width).toBe(true);
  assertNoDebugLeak(app.texts(), name);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 1440, 900, name);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
});

// ─── 10. 窄窗打开 Inspector 自动隐藏侧栏 + 长中文标题（840×720 Dark，断言 x >= 88pt） ───
test("production prod-collapsed-narrow-inspector-dark", async () => {
  const name = "prod-collapsed-narrow-inspector-dark";
  const app = await open(visualEntry("ProdChineseApp.tsx"), {
    width: 839,
    height: 720,
    colorScheme: "dark",
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.side");
  await app.waitFor("id:side.pane");
  await app.waitFor("id:sidebar.expand");
  const expandFrame = app.layout("id:sidebar.expand")!;
  const titleFrame = app.layout("id:workspace.title")!;
  expect(expandFrame.x >= SPEC_TRAFFIC_LIGHT_SAFE_INSET_PT).toBe(true);
  expect(titleFrame.x > expandFrame.x + expandFrame.width).toBe(true);
  assertNoDebugLeak(app.texts(), name);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 839, 720, name);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
});

// ─── 11. Side Chat 空态（1440×900 Light，默认收起上下文 + 居中 Empty + 一体化输入卡） ───
test("production prod-side-empty-light", async () => {
  const name = "prod-side-empty-light";
  const app = await open(visualEntry("ProdChatApp.tsx"), {
    width: 1440,
    height: 900,
    colorScheme: "light",
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.side");
  await app.waitFor("id:side.pane");
  await app.waitFor("id:side.transcript.empty");
  expect(app.count("id:side.context.card")).toBe(0);
  expect(app.count("id:side.composer.card")).toBe(1);
  const texts = app.texts();
  assertNoDebugLeak(texts, name);
  expect(texts.includes("Read-only")).toBe(false);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 1440, 900, name);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
});

// ─── 12. Side Chat 有消息态（1440×900 Dark，右侧用户气泡 + 无卡片 Markdown 助手） ───
test("production prod-side-active-dark", async () => {
  const name = "prod-side-active-dark";
  const app = await open(visualEntry("ProdSideActiveApp.tsx"), {
    width: 1440,
    height: 900,
    colorScheme: "dark",
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.side");
  await app.waitFor("id:side.pane");
  await app.waitFor("Why does the collapsed title bar need an 88pt left inset?");
  const texts = app.texts();
  assertNoDebugLeak(texts, name);
  expect(texts.includes("Side Assistant")).toBe(false);
  expect(app.count("id:side.composer.card")).toBe(1);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 1440, 900, name);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
});

// ─── 13. Side Chat 诊断态 + 旧 Host 提示（1440×900 Light，居中 Empty + Retry） ───
test("production prod-side-diagnostic-light", async () => {
  const name = "prod-side-diagnostic-light";
  const app = await open(visualEntry("ProdBlockedChatApp.tsx"), {
    width: 1440,
    height: 900,
    colorScheme: "light",
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.side");
  await app.waitFor("id:side.pane");
  await app.waitFor("id:side.error");
  await app.waitFor("id:side.retry");
  const texts = app.texts();
  assertNoDebugLeak(texts, name);
  expect(texts.some((t) => t.includes("Older Host"))).toBe(false);
  expect(texts).toContain("Update Host when idle");
  expect(app.count("id:host.upgrade.dismiss")).toBe(0);
  expect(app.layout("id:host.upgrade")!.height <= 36).toBe(true);
  await app.screenshot(".nsh/visual/capture/prod-host-update.png");
  await app.press("id:host.upgrade.restart-when-idle");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Earlier project startup")));
  const sidebar = app.layout("id:sidebar.root")!;
  const banner = app.layout("id:host.upgrade")!;
  const message = app.layout("id:host.upgrade.message")!;
  const action = app.layout("id:host.upgrade.restart-when-idle")!;
  expect(sidebar.width).toBe(260);
  const list = app.layout("id:sidebar.projects")!;
  expect(list.y + list.height <= banner.y).toBe(true);
  expect(message.width >= 230 && message.height > 0 && message.height <= 60).toBe(true);
  expect(action.y >= message.y + message.height + 4 && action.width >= 230).toBe(true);
  expect(action.y + action.height <= banner.y + banner.height).toBe(true);
  expect(banner.y + banner.height <= app.layout("id:sidebar.footer")!.y).toBe(true);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 1440, 900, name);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
});

// ─── 14. 管理页应用内不可用态（1120×740 Dark，零外部浏览器逃生口） ───
test("production prod-manage-unavailable-dark", async () => {
  const name = "prod-manage-unavailable-dark";
  const app = await open(visualEntry("ProdSideDiagnosticApp.tsx"), {
    width: 1120,
    height: 740,
    colorScheme: "dark",
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  expect(app.count("id:host.upgrade")).toBe(0);
  await app.press("id:surface.settings");
  await app.waitFor("id:manage.unavailable");
  const texts = app.texts();
  assertNoDebugLeak(texts, name);
  expect(texts.some((t) => t.includes("Open in Browser"))).toBe(false);
  expect(app.count("id:manage.openExternal")).toBe(0);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 1120, 740, name);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
});

// ─── 15. 原生 Browser 裸地址归一化态（1440×900 Light） ───
test("production prod-browser-normalized-light", async () => {
  const name = "prod-browser-normalized-light";
  const { host, port } = resolveVisualBrowseTarget();
  const app = await open(visualEntry("ProdChatApp.tsx"), {
    host: { params: { browserFixture: true } },
    width: 1440,
    height: 900,
    colorScheme: "light",
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.pane");
  await app.waitFor("id:browser.toolbar");
  await app.waitFor("id:browser.pick");
  expect(app.count("id:browser.captureGrant")).toBe(0);
  await app.waitFor("id:browser.tabs");
  await app.press("id:browser.add");
  await app.press("id:browser.new");
  const address = `${host}:${port}/demo`;
  await app.type("id:browser.url", address);
  await app.press("id:browser.go");
  await app.waitFor("id:browser.viewport");
  await app.waitFor("AReaL Local Fixture");
  expect(app.texts().includes("New Tab")).toBe(true);
  expect(app.value("id:browser.url")).toBe(`http://${address}`);
  expect(app.count("id:browser.error")).toBe(0);
  expect(app.count("id:browser.runtime.install")).toBe(0);
  expect(app.count("id:browser.control.toggle")).toBe(0);
  expect(app.count("id:browser.cite")).toBe(0);
  const toolbar = app.layout("id:browser.toolbar")!;
  expect(toolbar.height <= 44).toBe(true);
  const tabs = app.layout("id:browser.tabs")!;
  expect(tabs.y + tabs.height).toBeLessThanOrEqual(toolbar.y);
  const texts = app.texts();
  expect(texts.some((t) => t.includes("Built-in Browser"))).toBe(false);
  expect(texts.some((t) => t.includes("Untrusted citation"))).toBe(false);
  assertNoDebugLeak(texts, name);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 1440, 900, name);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
});

// ─── 16. Browser 非法地址态（840×720 Dark，行内报错 + 保留视口 + Show sidebar 可恢复展开） ───
test("production prod-browser-invalid-dark", async () => {
  const name = "prod-browser-invalid-dark";
  const app = await open(visualEntry("ProdChatApp.tsx"), {
    host: { params: { browserFixture: true } },
    width: 840,
    height: 720,
    colorScheme: "dark",
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.pane");
  await app.waitFor("id:browser.tabs");
  await app.waitFor("id:browser.toolbar");
  await app.waitFor("id:browser.pick");
  expect(app.count("id:browser.captureGrant")).toBe(0);
  await app.type("id:browser.url", "javascript:alert(1)");
  await app.press("id:browser.go");
  await app.waitFor("id:browser.error");
  await app.waitFor("id:browser.viewport");
  expect(app.value("id:browser.url")).toBe("javascript:alert(1)");
  expect(app.count("id:browser.runtime.install")).toBe(0);
  expect(app.count("id:browser.control.toggle")).toBe(0);
  await app.waitFor("id:sidebar.expand");
  expect(app.layout("id:sidebar.expand")!.x >= SPEC_TRAFFIC_LIGHT_SAFE_INSET_PT).toBe(true);
  assertNoDebugLeak(app.texts(), name);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 840, 720, name);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
  // 840pt 无法并排侧栏与 Browser，点 Show sidebar 必须关闭 Browser 并成功展开侧栏。
  await app.press("id:sidebar.expand");
  await app.waitFor("id:sidebar.collapse");
  await app.waitFor("id:browser.pane", { state: "gone" });
});

// ─── 17. Terminal 运行输出态（1440×900 Light） ───
test("production prod-terminal-running-light", async () => {
  const name = "prod-terminal-running-light";
  const app = await open(visualEntry("ProdTerminalRunningApp.tsx"), {
    width: 1440,
    height: 900,
    colorScheme: "light",
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.tab.terminal");
  await app.press("id:workbench.tab.terminal");
  await app.waitFor("id:terminal.pane");
  await app.waitFor("id:terminal.statusDot");
  assertNoDebugLeak(app.texts(), name);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 1440, 900, name);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
});

// ─── 18. Terminal 阶段诊断失败态（840×720 Dark，显示脱敏 stage/code + Retry） ───
test("production prod-terminal-error-dark", async () => {
  const name = "prod-terminal-error-dark";
  const app = await open(visualEntry("ProdSideDiagnosticApp.tsx"), {
    width: 840,
    height: 720,
    colorScheme: "dark",
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.tab.terminal");
  await app.press("id:workbench.tab.terminal");
  await app.waitFor("id:terminal.pane");
  await app.waitFor("id:terminal.diagnostic");
  const texts = app.texts();
  expect(texts.some((t) => t.includes("connect/SOCKET_UNAVAILABLE"))).toBe(true);
  assertNoDebugLeak(texts, name);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 840, 720, name);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
});

// ─── 19. Changes 空变更态（1440×900 Light，明确区分 review.empty 与 review.unavailable） ───
test("production prod-changes-empty-light", async () => {
  const name = "prod-changes-empty-light";
  const app = await open(visualEntry("ProdChatApp.tsx"), {
    width: 1440,
    height: 900,
    colorScheme: "light",
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.changes");
  await app.waitFor("id:review.pane");
  await app.waitFor("id:review.empty");
  expect(app.count("id:review.unavailable")).toBe(0);
  const texts = app.texts();
  expect(texts).toContain("No changes");
  expect(texts.includes("Changes unavailable")).toBe(false);
  assertNoDebugLeak(texts, name);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 1440, 900, name);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
});

// ─── 20. Changes 差异态（1440×900 Dark，文件统计 + unified DiffView） ───
test("production prod-changes-diff-dark", async () => {
  const name = "prod-changes-diff-dark";
  const app = await open(visualEntry("ProdChangesDiffApp.tsx"), {
    width: 1440,
    height: 900,
    colorScheme: "dark",
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.changes");
  await app.waitFor("id:review.pane");
  await app.waitFor("id:review.stats");
  const file = app.layout("id:review.file." + encodeURIComponent("clients/nsh/app-shell/AppShell.tsx"))!;
  const pane = app.layout("id:review.pane")!;
  const stats = app.layout("id:review.stats")!;
  const trigger = app.layout("id:review.scope.trigger")!;
  expect(trigger).toBeTruthy();
  expect(trigger.x + trigger.width <= stats.x).toBe(true);
  const flatTurns = flatten(app.layoutTree()).filter((node) => node.testID?.startsWith("review.scope.turn."));
  expect(flatTurns.length).toBe(0);
  expect(file.width).toBeGreaterThanOrEqual(pane.width - 16);
  await app.press("clients/nsh/app-shell/AppShell.tsx +14 −3");
  await app.waitFor("id:review.patch");
  assertNoDebugLeak(app.texts(), name);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 1440, 900, name);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
});

// ─── 21. 组合布局对标图⑤（1440×900 Light，收起侧栏 + 长中文标题 + Side Chat + Terminal） ───
test("production prod-combined-side-terminal-light", async () => {
  const name = "prod-combined-side-terminal-light";
  const app = await open(visualEntry("ProdChineseApp.tsx"), {
    width: 1440,
    height: 900,
    colorScheme: "light",
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.press("id:sidebar.collapse");
  await app.waitFor("id:sidebar.expand");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.side");
  await app.waitFor("id:side.pane");
  await app.press("id:workbench.tab.terminal");
  await app.waitFor("id:terminal.pane");
  const expandFrame = app.layout("id:sidebar.expand")!;
  const titleFrame = app.layout("id:workspace.title")!;
  expect(expandFrame.x >= SPEC_TRAFFIC_LIGHT_SAFE_INSET_PT).toBe(true);
  expect(titleFrame.x > expandFrame.x + expandFrame.width).toBe(true);
  const inspector = app.layout("id:inspector.root")!;
  const terminal = app.layout("id:terminal.pane")!;
  expect(terminal.x).toBeGreaterThanOrEqual(inspector.x - 1);
  expect(terminal.x + terminal.width).toBeLessThanOrEqual(inspector.x + inspector.width + 1);
  assertNoDebugLeak(app.texts(), name);
  assertProdChromeGeometry(app, flatten(app.layoutTree()), 1440, 900, name);
  await app.screenshot(".nsh/visual/capture/" + name + ".png");
  // 验证生产模式发送真实回执（带 UUID turnId）时不泄露原始 UUID，且不在输入框上方滞留原始 "Accepted" 内部状态。
  await app.type("id:composer.input", "Confirm clean accepted status");
  await app.press("id:composer.send");
  // An accepted turn keeps its optimistic bubble until the stream supplies the canonical row.
  await app.waitUntil(() => app.value("id:composer.input") === "" && !app.count("id:composer.localRows"));
  expect(app.value("id:composer.input")).toBe("");
  expect(app.count("id:composer.localRows")).toBe(0);
  expect(app.texts().filter((t) => t === "Confirm clean accepted status").length).toBe(1);
  const afterSendTexts = app.texts();
  assertNoDebugLeak(afterSendTexts, name + ":after-send");
  expect(afterSendTexts.some((t) => t.includes("15650dc3-f533-4df6-8460-0123de9cca1e"))).toBe(
    false,
  );
  expect(afterSendTexts.some((t) => t.trim() === "Accepted" || t.trim() === "Queued")).toBe(false);
});

// ─── 22. settings-kit 独立多态 Gallery（Light & Dark，全原语无底部裁切） ───
for (const theme of ["light", "dark"] as const) {
  const name = `prod-kit-gallery-${theme}`;
  test("production " + name, async () => {
    const app = await open(visualEntry("ProdSettingsKitGalleryApp.tsx"), {
      width: 1120,
      height: 900,
      colorScheme: theme,
    });
    await app.waitFor("id:settings-kit.gallery");
    await app.waitFor("id:gallery.notice.readonly");
    await app.waitFor("id:gallery.notice.error");
    await app.waitFor("id:gallery.path.worktree.browse");
    await app.waitFor("id:gallery.task.long");
    await app.waitFor("id:gallery.task.paused");
    const pausedFrame = app.layout("id:gallery.task.paused")!;
    expect(pausedFrame.hidden).toBe(false);
    expect(pausedFrame.y + pausedFrame.height).toBeLessThanOrEqual(900);
    assertNoDebugLeak(app.texts(), name);
    await app.screenshot(".nsh/visual/capture/" + name + ".png");
  });
}

// ─── 23. 原生 7 页 Settings · Models 页（Light & Dark，含 project.models 冷静诊断与模型保留） ───
for (const theme of ["light", "dark"] as const) {
  const name = `prod-native-settings-models-${theme}`;
  test("production " + name, async () => {
    const app = await open(visualEntry("ProdNativeSettingsModelsApp.tsx"), {
      width: 1040,
      height: 720,
      colorScheme: theme,
    });
    await app.waitFor("id:native.settings.shell");
    await app.waitFor("id:settings.page.models");
    await app.waitFor("id:settings.models.projectDiagnostic");
    assertNoDebugLeak(app.texts(), name);
    await app.screenshot(".nsh/visual/capture/" + name + ".png");
  });
}

// ─── 24. 原生 7 页 Settings · Worktree 页（Light & Dark，含 InlinePathField 原生目录选择按钮） ───
for (const theme of ["light", "dark"] as const) {
  const name = `prod-native-settings-worktree-${theme}`;
  test("production " + name, async () => {
    const app = await open(visualEntry("ProdNativeSettingsWorktreeApp.tsx"), {
      width: 1040,
      height: 720,
      colorScheme: theme,
    });
    await app.waitFor("id:native.settings.shell");
    await app.waitFor("id:settings.page.worktree");
    await app.waitFor("id:settings.worktree.root.field.browse");
    assertNoDebugLeak(app.texts(), name);
    await app.screenshot(".nsh/visual/capture/" + name + ".png");
  });
}

// ─── 25. 原生主窗口 Tasks 视图（Light & Dark，多行可读标题 + 状态徽章 + 开关） ───
for (const theme of ["light", "dark"] as const) {
  const name = `prod-native-tasks-${theme}`;
  test("production " + name, async () => {
    const app = await open(visualEntry("ProdNativeTasksApp.tsx"), {
      width: 1440,
      height: 900,
      colorScheme: theme,
    });
    await app.waitFor("id:workspace.titlebar");
    await app.press("id:surface.tasks");
    await app.waitFor("id:native.tasks.root");
    await app.waitFor("id:tasks.row.task-nightly-bench");
    assertNoDebugLeak(app.texts(), name);
    await app.screenshot(".nsh/visual/capture/" + name + ".png");
  });
}
