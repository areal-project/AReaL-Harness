import "./settings/SettingsHonesty.browser.test.js";
import type {} from "@vitest/browser-playwright";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { ApplicationIntlProvider } from "./i18n/IntlProvider.js";
import { StandaloneSurface } from "./StandaloneSurface.js";
import type { ScopedRoute } from "./browser-host-bootstrap.js";
import type { PlatformServices } from "./services.js";

const deferred = vi.hoisted(() => () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
});
const pane = deferred();
vi.mock("./ModelTrajectoryPane.js", async () => {
  await pane.promise;
  return {
    ModelTrajectoryPane() {
      throw new Error("trajectory unavailable");
    },
  };
});

function mount(
  route: ScopedRoute,
  overrides?: {
    scoped?: boolean;
    snapshot?: Partial<Record<string, unknown>>;
    capabilities?: Partial<PlatformServices["capabilities"]>;
    workbenchCall?: (
      name: string,
      params: Record<string, unknown>,
    ) => Promise<{ value: unknown } | undefined>;
    command?: PlatformServices["command"];
    scopedSettingsRead?: PlatformServices["scopedSettingsRead"];
    bots?: PlatformServices["bots"];
  },
) {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  let currentSnapshot = {
    connection: { state: "ready" },
    library: { settings: {} },
    projects: [{ id: "p", summaries: [{ id: "t" }] }],
    ...overrides?.snapshot,
  };
  const stateListeners = new Set<(next: Record<string, unknown>) => void>();
  const pending = deferred();
  const write = vi.fn(async () => {
    await pending.promise;
    return { snapshot: currentSnapshot };
  });
  const services = {
    snapshot: vi.fn(async () => currentSnapshot),
    onState: vi.fn((listener: (next: Record<string, unknown>) => void) => {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    }),
    theme: async (id?: string) => ({
      dark: id === "data-dense",
      id: id === "data-dense" ? "data-dense" : "soft-glass",
    }),
    onTheme: () => () => {},
    capabilities: { mutations: true, library: true, native: false, ...overrides?.capabilities },
    writes: { route: write },
    ...(overrides?.workbenchCall ? { workbench: { call: overrides.workbenchCall } } : {}),
    ...(overrides?.command ? { command: overrides.command } : {}),
    ...(overrides?.scopedSettingsRead ? { scopedSettingsRead: overrides.scopedSettingsRead } : {}),
    ...(overrides?.bots ? { bots: overrides.bots } : {}),
  } as unknown as PlatformServices;
  root.render(
    <ApplicationIntlProvider>
      <StandaloneSurface
        services={services}
        scoped={overrides?.scoped ?? true}
        route={route}
        onExit={vi.fn()}
      />
    </ApplicationIntlProvider>,
  );
  return {
    host,
    services,
    write,
    pending,
    emitSnapshot(next: Partial<Record<string, unknown>>) {
      currentSnapshot = { ...currentSnapshot, ...next };
      for (const listener of stateListeners) listener(currentSnapshot);
    },
    dispose() {
      root.unmount();
      host.remove();
    },
  };
}

test("one notification control sends a native refresh hint after a successful write", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal("nsh", { postMessage });
  const { host, write, pending, dispose } = mount(
    { kind: "settings" },
    {
      snapshot: {
        scopedSettingsCapabilities: {
          pages: ["general", "appearance", "Labs"],
          writableOps: ["library.command.settings"],
        },
      },
    },
  );
  try {
    const controls = () =>
      host.querySelectorAll<HTMLElement>(
        '[aria-label="任务通知"],[aria-label="Task notifications"]',
      );
    await vi.waitFor(() => expect(controls().length).toBeGreaterThan(0));
    expect.soft(controls()).toHaveLength(1);
    controls()[0].click();
    await vi.waitFor(() =>
      expect(write).toHaveBeenCalledWith(
        "library",
        expect.objectContaining({ operation: "settings", key: "taskNotifications", value: false }),
      ),
    );
    expect(postMessage).not.toHaveBeenCalled();
    pending.resolve();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledExactlyOnceWith("hint:refresh"));
  } finally {
    dispose();
    vi.unstubAllGlobals();
  }
});

test("scoped trajectory shows local loading status and contains pane failure", async () => {
  const { host, dispose } = mount({ kind: "trajectory", projectId: "p", threadId: "t" });
  try {
    await vi.waitFor(() => expect(host.querySelector('p[role="status"]')).toBeTruthy());
    pane.resolve();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-error-boundary="standalone.trajectory"]')).toBeTruthy(),
    );
  } finally {
    pane.resolve();
    dispose();
  }
});

const FULL_MANAGE_PAGES = [
  "general",
  "appearance",
  "usage",
  "plugins",
  "browser",
  "Worktrees",
  "hooks",
  "providers",
  "session",
  "Cloud",
  "trajectory",
  "mobile",
  "Labs",
  "diagnostics",
] as const;

const FULL_MANAGE_WRITES = [
  "library.command.settings",
  "worktree.command.worktreeSettings",
  "providers.command.default",
  "providers.command.defaultAndApply",
  "trajectory.command.setEnabled",
  "trajectory.command.retry",
] as const;

test("scoped Settings renders full 14-page navigation, hides Electron-only controls, and preserves safe writes", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal("nsh", { postMessage });
  const workbenchCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
  const desktopCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
  const scopedReads: string[] = [];

  const { host, dispose } = mount(
    { kind: "settings" },
    {
      snapshot: {
        scopedSettingsCapabilities: {
          pages: [...FULL_MANAGE_PAGES],
          writableOps: [...FULL_MANAGE_WRITES],
        },
        browserProviderEffective: {
          configuredMode: "auto",
          effectiveMode: "hostChromium",
          reason: "autoResolved",
          restartRequiredToApply: false,
        },
        library: { settings: { preventSleep: true, terminalFontFamily: "JetBrains Mono" } },
      },
      scopedSettingsRead: vi.fn(async (method) => {
        scopedReads.push(method);
        if (method === "projectless.summary") return { directoryConfigured: true };
        if (method === "browser.runtime.status") return { phase: "ready", canManage: false };
        return {
          configuredMode: "auto",
          effectiveMode: "hostChromium",
          reason: "autoResolved",
          restartRequiredToApply: false,
        };
      }),
      workbenchCall: vi.fn(async (name, params) => {
        workbenchCalls.push({ name, params });
        if (name === "library") return { value: { settings: {} } };
        if (name === "analytics") {
          return {
            value: {
              since: Date.now() - 86400000,
              today: "2026-12-20",
              yesterday: "2026-12-19",
              activeMs: 120000,
              activeDays: 2,
              streak: 2,
              longestStreak: 3,
              tokens: 5000,
              undatedTokens: 0,
              reportedTurns: 4,
              skillCalls: 1,
              undatedSkills: 0,
              syncing: false,
              days: {},
            },
          };
        }
        if (name === "workspace" && params.operation === "worktreeList") {
          return {
            value: {
              revision: 3,
              settings: { branchPrefix: "feat/" },
              projects: [{ id: "proj-1", name: "Alpha" }],
              worktrees: [],
            },
          };
        }
        if (name === "workspace" && params.operation === "worktreeSettings") {
          return { value: { branchPrefix: params.branchPrefix } };
        }
        if (name === "providers" && params.operation === "list") {
          return {
            value: {
              revision: "rev-1",
              providerRevision: "rev-1",
              defaultModel: { providerId: "openai", modelId: "gpt-4o" },
              data: [
                {
                  id: "openai",
                  name: "OpenAI",
                  enabled: true,
                  protocol: "responses",
                  models: [
                    { id: "gpt-4o", name: "GPT-4o", enabled: true },
                    { id: "gpt-5", name: "GPT-5", enabled: true },
                  ],
                },
              ],
            },
          };
        }
        if (name === "providers") {
          return {
            value: {
              revision: "rev-2",
              providerRevision: "rev-2",
              defaultModel: params.model,
            },
          };
        }
        if (name === "trajectory") {
          return {
            value: {
              enabled: params.operation === "setEnabled" ? params.enabled : false,
              state: "ready",
              config_revision: "a".repeat(64),
              queue: { pending: 0, uploading: 0, failed: 2, uploaded: 5 },
            },
          };
        }
        if (name === "serviceStatus") {
          return {
            value: {
              connected: true,
              busy: false,
              projects: [
                {
                  projectId: "proj-1",
                  started: true,
                  activeTurns: 0,
                  activeTasks: 0,
                  unresolvedTools: 0,
                },
              ],
            },
          };
        }
        if (name === "manage") return { value: { data: [] } };
        return undefined;
      }),
      command: vi.fn(async (name, params) => {
        desktopCalls.push({ name, params: params as Record<string, unknown> });
        if (name === "resources" && (params as Record<string, unknown>).operation === "hooks") {
          return {
            ok: true,
            value: {
              revision: "h1",
              hooks: [{ name: "lint", event: "PreToolUse", timeoutMs: 5000, enabled: true }],
            },
          };
        }
        if (name === "cloud") return { ok: true, value: { tokenConfigured: true } };
        if (name === "remoteControl") {
          return { ok: true, value: { enabled: true, connected: false, deviceGrants: [] } };
        }
        return { ok: true, value: {} };
      }) as PlatformServices["command"],
    },
  );
  try {
    await vi.waitFor(() =>
      expect(host.querySelectorAll("button.settings-navigation-item").length).toBe(14),
    );
    const navButtons = Array.from(
      host.querySelectorAll<HTMLButtonElement>("button.settings-navigation-item"),
    );
    const navText = navButtons.map((b) => b.textContent ?? "").join(" ");
    expect(navText).not.toContain("SnapShots");
    expect(navText).not.toContain("Channels");

    // General 页隐藏 Electron 专属项与未连接文件夹状态，并读取 projectless.summary。
    await vi.waitFor(() => expect(scopedReads).toContain("projectless.summary"));
    expect(host.textContent).not.toContain("未连接");
    expect(
      host.querySelector('[aria-label="在菜单栏显示"],[aria-label="Show in menu bar"]'),
    ).toBeNull();
    expect(host.querySelector('[aria-label="底部面板"],[aria-label="Bottom panel"]')).toBeNull();
    expect(host.querySelector('input[type="password"]')).toBeNull();

    // 切换到 Providers 页：零明文 API Key 输入框，支持安全切换默认模型。
    navButtons.find((b) => /模型|Models/i.test(b.textContent ?? ""))!.click();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-scoped-settings-page="providers"]')).toBeTruthy(),
    );
    expect(host.querySelector('input[type="password"]')).toBeNull();
    expect(
      workbenchCalls.some((c) => c.name === "providers" && c.params.operation === "list"),
    ).toBe(true);

    // 切换到 Hooks 页：严格只读，零保存按钮。
    navButtons.find((b) => /钩子|Hooks/i.test(b.textContent ?? ""))!.click();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-scoped-settings-page="hooks"]')).toBeTruthy(),
    );
    await vi.waitFor(() => expect(host.textContent).toContain("lint"));
    expect(desktopCalls.some((c) => c.name === "resources" && c.params.operation === "hooks")).toBe(
      true,
    );
    expect(host.textContent).not.toContain("hooksSave");

    navButtons.find((b) => /高级诊断|Advanced diagnostics/i.test(b.textContent ?? ""))!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("proj-1"));
    expect(workbenchCalls).toContainEqual({ name: "serviceStatus", params: {} });

    // 切换到 Browser 页：空参读 runtime/effective，零 clearAll/install 按钮。
    navButtons.find((b) => /浏览器|Browser/i.test(b.textContent ?? ""))!.click();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-scoped-settings-page="browser"]')).toBeTruthy(),
    );
    await vi.waitFor(() => expect(scopedReads).toContain("browser.runtime.status"));
    expect(host.textContent).toContain("hostChromium");
    expect(host.textContent).not.toContain("Clear all");

    // 切换到 Trajectory 页：永不调用 feedback，支持安全 setEnabled 与 retry。
    navButtons.find((b) => /轨迹|Trajectory|数据飞轮/i.test(b.textContent ?? ""))!.click();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-scoped-settings-page="trajectory"]')).toBeTruthy(),
    );
    await vi.waitFor(() =>
      expect(
        workbenchCalls.some((c) => c.name === "trajectory" && c.params.operation === "status"),
      ).toBe(true),
    );
    expect(workbenchCalls.some((c) => c.name === "feedback")).toBe(false);
  } finally {
    dispose();
    vi.unstubAllGlobals();
  }
});

test("scoped Settings renders exact 4 read-only pages for observe-only parent and dispatches zero writes across all 4 pages", async () => {
  const workbenchWriteCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
  const desktopCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
  const { host, write, dispose } = mount(
    { kind: "settings" },
    {
      snapshot: {
        scopedSettingsCapabilities: {
          pages: ["appearance", "usage", "browser", "Labs"],
          writableOps: [],
        },
        browserProviderEffective: {
          configuredMode: "auto",
          effectiveMode: "hostChromium",
          reason: "autoResolved",
          restartRequiredToApply: false,
        },
      },
      capabilities: { mutations: false, library: false, native: false },
      workbenchCall: vi.fn(async (name, params) => {
        if (name === "analytics" && params.operation === "read") {
          return {
            value: {
              since: Date.now() - 86400000,
              today: "2026-12-20",
              yesterday: "2026-12-19",
              activeMs: 60000,
              activeDays: 1,
              streak: 1,
              longestStreak: 1,
              tokens: 1000,
              undatedTokens: 0,
              reportedTurns: 1,
              skillCalls: 0,
              undatedSkills: 0,
              syncing: false,
              days: {},
            },
          };
        }
        workbenchWriteCalls.push({ name, params });
        return undefined;
      }),
      command: vi.fn(async (name, params) => {
        desktopCalls.push({ name, params: params as Record<string, unknown> });
        return { ok: true, value: {} };
      }) as PlatformServices["command"],
    },
  );
  try {
    await vi.waitFor(() =>
      expect(host.querySelectorAll("button.settings-navigation-item").length).toBe(4),
    );
    const navButtons = () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>("button.settings-navigation-item"));

    // 1. Appearance 页
    expect(host.querySelector('[data-scoped-settings-page="appearance"]')).toBeTruthy();

    // 2. Usage 页（只读，绝不触发 analytics.sync）
    navButtons()
      .find((b) => /使用|Usage/i.test(b.textContent ?? ""))!
      .click();
    await vi.waitFor(() => expect(host.textContent).toMatch(/1,000|1000|使用|Usage/));

    // 3. Browser 页（所有写控件禁用，点击零写入）
    navButtons()
      .find((b) => /浏览器|Browser/i.test(b.textContent ?? ""))!
      .click();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-scoped-settings-page="browser"]')).toBeTruthy(),
    );
    const fullUrlSwitch = host.querySelector<HTMLButtonElement>(
      '[aria-label="显示完整网址"],[aria-label="Show full URL"]',
    );
    expect(fullUrlSwitch?.disabled || fullUrlSwitch?.getAttribute("aria-disabled") === "true").toBe(
      true,
    );
    fullUrlSwitch?.click();
    for (const control of Array.from(
      host.querySelectorAll<HTMLButtonElement | HTMLSelectElement>(
        '[data-scoped-settings-page="browser"] button, [data-scoped-settings-page="browser"] select',
      ),
    )) {
      expect(control.disabled || control.getAttribute("aria-disabled") === "true").toBe(true);
    }

    // 4. Labs 页（无任何写开关）
    navButtons()
      .find((b) => /实验室|Labs/i.test(b.textContent ?? ""))!
      .click();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-scoped-settings-page="Labs"]')).toBeTruthy(),
    );
    expect(host.querySelector('[role="switch"]')).toBeNull();

    expect(write).not.toHaveBeenCalled();
    expect(workbenchWriteCalls).toHaveLength(0);
    expect(desktopCalls).toHaveLength(0);
  } finally {
    dispose();
  }
});

test("scoped Settings hides unavailable Host pages and refuses writes when scopedSettingsCapabilities is absent even if library capability is true", async () => {
  const workbenchCall = vi.fn();
  const { host, write, dispose } = mount(
    { kind: "settings" },
    {
      snapshot: { library: { settings: {} } },
      capabilities: { mutations: true, library: true, native: false },
      workbenchCall,
    },
  );
  try {
    await vi.waitFor(() =>
      expect(host.querySelectorAll("button.settings-navigation-item").length).toBe(2),
    );
    expect(host.querySelector('[data-scoped-settings-page="appearance"]')).toBeTruthy();
    expect(host.querySelector('[data-scoped-settings-page="general"]')).toBeNull();
    expect(write).not.toHaveBeenCalled();
    expect(workbenchCall).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

test("scoped Settings locks control in UNKNOWN state on lost write reply and reconciles original commandId via parent hint", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal("nsh", { postMessage });
  const unknownCommandId = "11111111-1111-4111-8111-111111111111";
  const workbenchCall = vi.fn(async () => {
    throw Object.assign(new Error("socket dropped"), {
      commandId: unknownCommandId,
      submissionUnknown: true,
    });
  });

  const { host, dispose } = mount(
    { kind: "settings" },
    {
      snapshot: {
        scopedSettingsCapabilities: {
          pages: ["general", "appearance", "Labs"],
          writableOps: ["library.command.settings"],
        },
        library: { settings: { preventSleep: true } },
      },
      workbenchCall,
    },
  );

  try {
    const getSwitch = () =>
      host.querySelector<HTMLButtonElement>(
        '[aria-label="运行时防止系统休眠"],[aria-label="Prevent system sleep while running"]',
      );
    await vi.waitFor(() => expect(getSwitch()).toBeTruthy());
    getSwitch()!.click();

    await vi.waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith(
        `hint:reconcileCommand:${unknownCommandId}:library:preventSleep`,
      ),
    );
    expect(workbenchCall).toHaveBeenCalledTimes(1);
    expect(getSwitch()!.disabled).toBe(true);
    expect(host.querySelector(`[data-scoped-unknown-command="${unknownCommandId}"]`)).toBeTruthy();

    // 父连接返回 stillUnknown 时保持锁定，且允许重新核对原 commandId 而绝不重复提交。
    const bridge = window as unknown as {
      arealApplyScopedReconcile?: (payload: {
        commandId: string;
        domain: "library" | "worktree" | "providers" | "trajectory";
        status: "accepted" | "rejected" | "stillUnknown";
      }) => boolean;
    };
    expect(
      bridge.arealApplyScopedReconcile?.({
        commandId: unknownCommandId,
        domain: "library",
        status: "stillUnknown",
      }),
    ).toBe(true);
    await vi.waitFor(() => expect(getSwitch()!.disabled).toBe(true));

    const checkBtn = host.querySelector<HTMLButtonElement>(
      `[data-scoped-unknown-command="${unknownCommandId}"] button`,
    );
    await vi.waitFor(() => expect(checkBtn?.disabled).toBe(false));
    checkBtn!.click();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2));
    expect(postMessage).toHaveBeenLastCalledWith(
      `hint:reconcileCommand:${unknownCommandId}:library:preventSleep`,
    );
    expect(workbenchCall).toHaveBeenCalledTimes(1);

    // 父连接确认 accepted 后解除锁定，不再显示 UNKNOWN 告警。
    expect(
      bridge.arealApplyScopedReconcile?.({
        commandId: unknownCommandId,
        domain: "library",
        status: "accepted",
      }),
    ).toBe(true);
    await vi.waitFor(() => expect(getSwitch()!.disabled).toBe(false));
    expect(host.querySelector(`[data-scoped-unknown-command="${unknownCommandId}"]`)).toBeNull();
  } finally {
    dispose();
    vi.unstubAllGlobals();
  }
});

test("scoped Settings preserves UNKNOWN lock across WS disconnect/unmount/reconnect and parent-hydrated reload", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal("nsh", { postMessage });
  const unknownCommandId = "22222222-2222-4222-8222-222222222222";
  let rejectInFlight!: (err: Error) => void;
  const workbenchCall = vi.fn(
    () =>
      new Promise<{ value: unknown } | undefined>((_resolve, reject) => {
        rejectInFlight = reject;
      }),
  );

  // Part A: WS 在写请求在途时断开 -> 转 connecting 卸载 ScopedSettingsWorkspace -> 写请求以 UNKNOWN 拒绝 -> 重连 ready 重挂载仍保持锁定原 UUID。
  const first = mount(
    { kind: "settings" },
    {
      snapshot: {
        scopedSettingsCapabilities: {
          pages: ["general", "appearance"],
          writableOps: ["library.command.settings"],
        },
        library: { settings: { preventSleep: true } },
      },
      workbenchCall,
    },
  );
  try {
    const getSwitch = () =>
      first.host.querySelector<HTMLButtonElement>(
        '[aria-label="运行时防止系统休眠"],[aria-label="Prevent system sleep while running"]',
      );
    await vi.waitFor(() => expect(getSwitch()).toBeTruthy());
    getSwitch()!.click();
    await vi.waitFor(() => expect(workbenchCall).toHaveBeenCalledTimes(1));

    // 模拟 WS 断连触发 connecting，卸载 ScopedSettingsWorkspace。
    first.emitSnapshot({ connection: { state: "connecting" } });
    await vi.waitFor(() =>
      expect(first.host.querySelector('[data-scoped-settings-shell="true"]')).toBeNull(),
    );

    // 随后在途写请求以 UNKNOWN 失败（ScopedSettingsWorkspace 已卸载，外层 StandaloneSurface 仍捕获并通知父壳）。
    rejectInFlight(
      Object.assign(new Error("ws closed"), {
        commandId: unknownCommandId,
        submissionUnknown: true,
      }),
    );
    await vi.waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith(
        `hint:reconcileCommand:${unknownCommandId}:library:preventSleep`,
      ),
    );

    // 模拟重连 ready 重新挂载 ScopedSettingsWorkspace：控件保持锁定原 UUID，且不产生新写请求。
    first.emitSnapshot({ connection: { state: "ready" } });
    await vi.waitFor(() =>
      expect(
        first.host.querySelector(`[data-scoped-unknown-command="${unknownCommandId}"]`),
      ).toBeTruthy(),
    );
    expect(getSwitch()!.disabled).toBe(true);
    expect(workbenchCall).toHaveBeenCalledTimes(1);
  } finally {
    first.dispose();
  }

  // Part B: 完整文档重载后由受信任 NSH 父壳经 __arealPendingScopedUnknowns 恢复锁定，直至父壳回推 accepted 才解锁。
  const reloadCmdId = "33333333-3333-4333-8333-333333333333";
  (
    window as unknown as {
      __arealPendingScopedUnknowns?: Array<{
        commandId: string;
        domain: "library" | "worktree" | "providers" | "trajectory";
        controlKey?: string;
      }>;
    }
  ).__arealPendingScopedUnknowns = [
    { commandId: reloadCmdId, domain: "trajectory", controlKey: "retry" },
  ];
  const trajCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
  const second = mount(
    { kind: "settings" },
    {
      snapshot: {
        scopedSettingsCapabilities: {
          pages: ["trajectory"],
          writableOps: ["trajectory.command.setEnabled", "trajectory.command.retry"],
        },
      },
      workbenchCall: vi.fn(async (name, params) => {
        trajCalls.push({ name, params });
        if (name === "trajectory" && params.operation === "status") {
          return {
            value: {
              enabled: true,
              state: "ready",
              config_revision: "a".repeat(64),
              queue: { pending: 0, uploading: 0, failed: 2, uploaded: 1 },
            },
          };
        }
        return undefined;
      }),
    },
  );
  try {
    await vi.waitFor(() =>
      expect(
        second.host.querySelector(`[data-scoped-unknown-command="${reloadCmdId}"]`),
      ).toBeTruthy(),
    );
    const retryBtn = Array.from(second.host.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => /重试失败|Retry failed/i.test(b.textContent ?? ""),
    );
    expect(retryBtn?.disabled).toBe(true);
    retryBtn?.click();
    expect(trajCalls.some((c) => c.params.operation === "retry")).toBe(false);

    // 父连接结算 accepted 后解锁并刷新状态。
    const bridge = window as unknown as {
      arealApplyScopedReconcile?: (payload: {
        commandId: string;
        domain: "trajectory";
        status: "accepted";
      }) => boolean;
    };
    expect(
      bridge.arealApplyScopedReconcile?.({
        commandId: reloadCmdId,
        domain: "trajectory",
        status: "accepted",
      }),
    ).toBe(true);
    await vi.waitFor(() => expect(retryBtn?.disabled).toBe(false));
  } finally {
    second.dispose();
    vi.unstubAllGlobals();
  }
});

test("scoped Settings applies and persists theme and fontSize across tab switches and emits allowlisted hint:appearance", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal("nsh", { postMessage });
  const { host, dispose } = mount(
    { kind: "settings" },
    {
      snapshot: {
        scopedSettingsCapabilities: {
          pages: ["general", "appearance", "Labs"],
          writableOps: ["library.command.settings"],
        },
        library: { settings: {} },
      },
    },
  );
  try {
    await vi.waitFor(() =>
      expect(host.querySelectorAll("button.settings-navigation-item").length).toBe(3),
    );
    const navButtons = () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>("button.settings-navigation-item"));

    navButtons()
      .find((b) => /外观|Appearance/i.test(b.textContent ?? ""))!
      .click();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-scoped-settings-page="appearance"]')).toBeTruthy(),
    );

    const darkRadio = host.querySelector<HTMLButtonElement>(
      'button[role="radio"][aria-label="深色"],button[role="radio"][aria-label="Dark"]',
    );
    expect(darkRadio).toBeTruthy();
    darkRadio!.click();
    await vi.waitFor(() => expect(document.documentElement.classList.contains("dark")).toBe(true));
    expect(postMessage).toHaveBeenCalledWith("hint:appearance:dark:14");

    // 切换到其他页再切回外观，主题仍保留为深色，绝不重置回 system。
    navButtons()
      .find((b) => /常规|通用|General/i.test(b.textContent ?? ""))!
      .click();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-scoped-settings-page="general"]')).toBeTruthy(),
    );
    navButtons()
      .find((b) => /外观|Appearance/i.test(b.textContent ?? ""))!
      .click();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-scoped-settings-page="appearance"]')).toBeTruthy(),
    );
    const darkAfterSwitch = host.querySelector<HTMLButtonElement>(
      'button[role="radio"][aria-label="深色"],button[role="radio"][aria-label="Dark"]',
    );
    expect(darkAfterSwitch?.getAttribute("aria-checked")).toBe("true");

    // 原生外壳回推同步外观时更新页面主题且不回环发 hint:appearance。
    postMessage.mockClear();
    const bridge = window as unknown as {
      arealApplyScopedAppearance?: (payload: {
        theme: "light" | "dark" | "system";
        uiFontSize: number;
      }) => boolean;
    };
    expect(bridge.arealApplyScopedAppearance?.({ theme: "light", uiFontSize: 16 })).toBe(true);
    await vi.waitFor(() => expect(document.documentElement.classList.contains("dark")).toBe(false));
    expect(document.documentElement.style.getPropertyValue("--ui-font-size")).toBe("16px");
    expect(postMessage).not.toHaveBeenCalled();
  } finally {
    dispose();
    vi.unstubAllGlobals();
  }
});

test("scoped Plugins isolates project lists and never leaks Project A MCP rows when Project B fails", async () => {
  const workbenchCall = vi.fn(async (name: string, params: Record<string, unknown>) => {
    if (name === "workspace" && params.operation === "worktreeList") {
      return {
        value: {
          revision: 1,
          projects: [
            { id: "proj-a", name: "Project A" },
            { id: "proj-b", name: "Project B" },
          ],
          worktrees: [],
        },
      };
    }
    if (name === "manage" && params.projectId === "proj-a") {
      if (params.operation === "skills") {
        return {
          value: {
            data: [{ id: "alpha-skill", name: "Alpha skill", revision: "1", available: true }],
          },
        };
      }
      if (params.operation === "mcp") {
        return { value: { data: [{ id: "alpha-mcp", name: "alpha-mcp", enabled: true }] } };
      }
      return { value: { data: [] } };
    }
    if (name === "manage" && params.projectId === "proj-b") {
      if (params.operation === "mcp") {
        throw new Error("project B mcp unavailable");
      }
      return { value: { data: [] } };
    }
    return undefined;
  });

  const { host, dispose } = mount(
    { kind: "settings" },
    {
      snapshot: {
        scopedSettingsCapabilities: {
          pages: ["plugins"],
          writableOps: [],
        },
      },
      workbenchCall,
    },
  );
  try {
    await vi.waitFor(() => expect(host.textContent).toContain("alpha-mcp"));
    expect(host.textContent).toContain("Alpha skill");
    expect(workbenchCall).toHaveBeenCalledWith("manage", {
      operation: "skills",
      projectId: "proj-a",
    });
    // 2 个项目时 SettingsSelect 渲染 SegmentedControl 按钮，点击 Project B 切换项目。
    const projectBBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => (b.textContent ?? "").trim() === "Project B",
    );
    expect(projectBBtn).toBeTruthy();
    projectBBtn!.click();
    await vi.waitFor(() => expect(host.textContent).not.toContain("alpha-mcp"));
    expect(host.textContent).not.toContain("Alpha skill");
    expect(host.textContent).toMatch(/此项目下暂无法读取该列表|Unable to load this list/);
  } finally {
    dispose();
  }
});

test("scoped Settings clears optimistic override on post-save authoritative snapshot even on coalesced true -> false -> true flip", async () => {
  const workbenchCall = vi.fn(async (name: string) => {
    if (name === "library") return { value: { settings: {} } };
    return undefined;
  });
  const { host, emitSnapshot, dispose } = mount(
    { kind: "settings" },
    {
      snapshot: {
        scopedSettingsCapabilities: {
          pages: ["general", "appearance"],
          writableOps: ["library.command.settings"],
        },
        library: { settings: { preventSleep: true } },
      },
      workbenchCall,
    },
  );
  try {
    const getSwitch = () =>
      host.querySelector<HTMLButtonElement>(
        '[aria-label="运行时防止系统休眠"],[aria-label="Prevent system sleep while running"]',
      );
    await vi.waitFor(() => expect(getSwitch()?.getAttribute("aria-checked")).toBe("true"));
    getSwitch()!.click();
    await vi.waitFor(() => expect(getSwitch()?.getAttribute("aria-checked")).toBe("false"));

    // 另一端立刻改回 true 且订阅合并跳过中间 false 快照：收到保存后的新权威快照引用时立即清除暂存覆盖。
    emitSnapshot({ library: { settings: { preventSleep: true } } });
    await vi.waitFor(() => expect(getSwitch()?.getAttribute("aria-checked")).toBe("true"));
  } finally {
    dispose();
  }
});

test("scoped Settings saves busyEnter, Worktrees, Providers, Trajectory, persists across reopen, inspects session, and hides Labs Bots", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal("nsh", { postMessage });
  const workbenchCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
  const desktopCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
  // 共享伪 Host 状态，用于真实验证跨页保存与关闭重开持久化。
  const hostStore = {
    busyEnter: "queue",
    worktreeRevision: 4,
    branchPrefix: "feat/",
    providerRevision: "rev-1",
    defaultModel: { providerId: "openai", modelId: "gpt-4o" },
    trajectoryEnabled: false,
    trajectoryRevision: "a".repeat(64),
  };

  const makeMountOptions = () => ({
    snapshot: {
      scopedSettingsCapabilities: {
        pages: [...FULL_MANAGE_PAGES],
        writableOps: [...FULL_MANAGE_WRITES],
      },
      projects: [{ id: "proj-1", name: "Alpha", summaries: [{ id: "thread-1", name: "Main" }] }],
      library: { settings: { busyEnter: hostStore.busyEnter } },
    },
    workbenchCall: vi.fn(async (name, params) => {
      workbenchCalls.push({ name, params });
      if (name === "library" && params.operation === "settings" && params.key === "busyEnter") {
        hostStore.busyEnter = String(params.value);
        return { value: { settings: { busyEnter: hostStore.busyEnter } } };
      }
      if (name === "workspace" && params.operation === "worktreeList") {
        return {
          value: {
            revision: hostStore.worktreeRevision,
            settings: { branchPrefix: hostStore.branchPrefix },
            projects: [{ id: "proj-1", name: "Alpha" }],
            worktrees: [],
          },
        };
      }
      if (name === "workspace" && params.operation === "worktreeSettings") {
        hostStore.worktreeRevision += 1;
        hostStore.branchPrefix = String(params.branchPrefix);
        return { value: { branchPrefix: hostStore.branchPrefix } };
      }
      if (name === "providers" && params.operation === "list") {
        return {
          value: {
            revision: hostStore.providerRevision,
            providerRevision: hostStore.providerRevision,
            defaultModel: hostStore.defaultModel,
            data: [
              {
                id: "openai",
                name: "OpenAI",
                enabled: true,
                protocol: "responses",
                models: [
                  { id: "gpt-4o", name: "GPT-4o", enabled: true },
                  { id: "gpt-5", name: "GPT-5", enabled: true },
                ],
              },
            ],
          },
        };
      }
      if (name === "providers" && params.operation === "default") {
        hostStore.providerRevision = "rev-2";
        hostStore.defaultModel = params.model as { providerId: string; modelId: string };
        return {
          value: {
            revision: hostStore.providerRevision,
            providerRevision: hostStore.providerRevision,
            defaultModel: hostStore.defaultModel,
          },
        };
      }
      if (name === "trajectory") {
        if (params.operation === "setEnabled") {
          hostStore.trajectoryEnabled = Boolean(params.enabled);
          hostStore.trajectoryRevision = "b".repeat(64);
        }
        return {
          value: {
            enabled: hostStore.trajectoryEnabled,
            state: "ready",
            config_revision: hostStore.trajectoryRevision,
            queue: { pending: 0, uploading: 0, failed: 0, uploaded: 1 },
          },
        };
      }
      return undefined;
    }),
    command: vi.fn(async (name, params) => {
      desktopCalls.push({ name, params: params as Record<string, unknown> });
      if (name === "manage" && (params as Record<string, unknown>).operation === "inspect") {
        return {
          ok: true,
          value: {
            configuration: {
              model: { providerId: "openai", modelId: "gpt-4o" },
              options: { permissionPreset: "ask", readOnly: true },
            },
          },
        };
      }
      return { ok: true, value: {} };
    }) as PlatformServices["command"],
  });

  const first = mount({ kind: "settings" }, makeMountOptions());
  try {
    await vi.waitFor(() =>
      expect(first.host.querySelectorAll("button.settings-navigation-item").length).toBe(14),
    );
    const navButtons = Array.from(
      first.host.querySelectorAll<HTMLButtonElement>("button.settings-navigation-item"),
    );

    // 1. General 页写入第 12 个允许键 busyEnter。
    const steerBtn = Array.from(first.host.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => /调整方向|Steer/i.test(b.textContent ?? ""),
    );
    expect(steerBtn).toBeTruthy();
    steerBtn!.click();
    await vi.waitFor(() => expect(hostStore.busyEnter).toBe("steer"));

    // 2. Worktrees 页真实修改 branchPrefix 并保存。
    navButtons.find((b) => /工作树|Worktrees/i.test(b.textContent ?? ""))!.click();
    await vi.waitFor(() =>
      expect(first.host.querySelector('[data-scoped-settings-page="Worktrees"]')).toBeTruthy(),
    );
    const prefixInput = await vi.waitFor(() => {
      const el = first.host.querySelector<HTMLInputElement>(
        '[data-scoped-settings-page="Worktrees"] input[aria-label="默认分支前缀"], [data-scoped-settings-page="Worktrees"] input[aria-label="Default branch prefix"]',
      );
      expect(el && !el.disabled && el.value === "feat/").toBe(true);
      return el!;
    });
    const nativeInputSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    nativeInputSetter?.call(prefixInput, "topic/");
    prefixInput.dispatchEvent(new Event("input", { bubbles: true }));
    const saveWorktreeBtn = Array.from(
      first.host.querySelectorAll<HTMLButtonElement>(
        '[data-scoped-settings-page="Worktrees"] button',
      ),
    ).find((b) => /保存|Save/i.test(b.textContent ?? ""));
    await vi.waitFor(() => expect(saveWorktreeBtn && !saveWorktreeBtn.disabled).toBe(true));
    saveWorktreeBtn!.click();
    await vi.waitFor(() =>
      expect(
        workbenchCalls.some(
          (c) =>
            c.name === "workspace" &&
            c.params.operation === "worktreeSettings" &&
            c.params.expectedRevision === 4 &&
            c.params.branchPrefix === "topic/",
        ),
      ).toBe(true),
    );

    // 3. Providers 页真实切换默认模型并保存（2 个模型选项时 SettingsSelect 渲染 SegmentedControl）。
    navButtons.find((b) => /模型|Models/i.test(b.textContent ?? ""))!.click();
    await vi.waitFor(() =>
      expect(first.host.querySelector('[data-scoped-settings-page="providers"]')).toBeTruthy(),
    );
    const gpt5Btn = await vi.waitFor(() => {
      const el = Array.from(
        first.host.querySelectorAll<HTMLButtonElement>(
          '[data-scoped-settings-page="providers"] button',
        ),
      ).find((b) => /GPT-5/.test(b.textContent ?? ""));
      expect(el && !el.disabled).toBe(true);
      return el!;
    });
    gpt5Btn.click();
    const setDefaultBtn = Array.from(
      first.host.querySelectorAll<HTMLButtonElement>(
        '[data-scoped-settings-page="providers"] button',
      ),
    ).find((b) => /^(设为默认|Set default)$/.test((b.textContent ?? "").trim()));
    await vi.waitFor(() => expect(setDefaultBtn && !setDefaultBtn.disabled).toBe(true));
    setDefaultBtn!.click();
    await vi.waitFor(() =>
      expect(
        workbenchCalls.some(
          (c) =>
            c.name === "providers" &&
            c.params.operation === "default" &&
            c.params.expectedRevision === "rev-1" &&
            (c.params.model as { modelId?: string })?.modelId === "gpt-5",
        ),
      ).toBe(true),
    );

    // 4. Trajectory 页真实写入 setEnabled。
    navButtons.find((b) => /轨迹|Trajectory|数据飞轮/i.test(b.textContent ?? ""))!.click();
    await vi.waitFor(() =>
      expect(first.host.querySelector('[data-scoped-settings-page="trajectory"]')).toBeTruthy(),
    );
    const trajSwitch = first.host.querySelector<HTMLButtonElement>(
      '[data-scoped-settings-page="trajectory"] [role="switch"]',
    );
    await vi.waitFor(() => expect(trajSwitch && !trajSwitch.disabled).toBe(true));
    trajSwitch!.click();
    await vi.waitFor(() =>
      expect(
        workbenchCalls.some(
          (c) =>
            c.name === "trajectory" &&
            c.params.operation === "setEnabled" &&
            c.params.enabled === true &&
            c.params.expectedRevision === "a".repeat(64),
        ),
      ).toBe(true),
    );

    // 5. Session 页对有目标的会话调用只读 manage/inspect 并展示配置。
    navButtons.find((b) => /会话|Session/i.test(b.textContent ?? ""))!.click();
    await vi.waitFor(() =>
      expect(first.host.querySelector('[data-scoped-settings-page="session"]')).toBeTruthy(),
    );
    await vi.waitFor(() =>
      expect(
        desktopCalls.some(
          (c) =>
            c.name === "manage" &&
            c.params.operation === "inspect" &&
            c.params.projectId === "proj-1" &&
            c.params.threadId === "thread-1",
        ),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(first.host.textContent).toContain("openai / gpt-4o"));

    // 6. Labs 页在限域模式下不展示无效 Bots 开关。
    navButtons.find((b) => /实验室|Labs/i.test(b.textContent ?? ""))!.click();
    await vi.waitFor(() =>
      expect(first.host.querySelector('[data-scoped-settings-page="Labs"]')).toBeTruthy(),
    );
    expect(first.host.querySelector('[role="switch"]')).toBeNull();
  } finally {
    first.dispose();
  }

  // 模拟关闭并重新打开 Settings 窗口：验证 4 个写域全部持久保留。
  const reopened = mount({ kind: "settings" }, makeMountOptions());
  try {
    await vi.waitFor(() =>
      expect(reopened.host.querySelectorAll("button.settings-navigation-item").length).toBe(14),
    );
    const navButtons = Array.from(
      reopened.host.querySelectorAll<HTMLButtonElement>("button.settings-navigation-item"),
    );
    const steerAfterReopen = Array.from(
      reopened.host.querySelectorAll<HTMLButtonElement>("button"),
    ).find((b) => /调整方向|Steer/i.test(b.textContent ?? ""));
    expect(steerAfterReopen?.getAttribute("aria-selected")).toBe("true");

    navButtons.find((b) => /工作树|Worktrees/i.test(b.textContent ?? ""))!.click();
    await vi.waitFor(() =>
      expect(
        reopened.host.querySelector<HTMLInputElement>(
          '[data-scoped-settings-page="Worktrees"] input[aria-label="默认分支前缀"], [data-scoped-settings-page="Worktrees"] input[aria-label="Default branch prefix"]',
        )?.value,
      ).toBe("topic/"),
    );

    navButtons.find((b) => /模型|Models/i.test(b.textContent ?? ""))!.click();
    await vi.waitFor(() => {
      const gpt5After = Array.from(
        reopened.host.querySelectorAll<HTMLButtonElement>(
          '[data-scoped-settings-page="providers"] button',
        ),
      ).find((b) => /GPT-5/.test(b.textContent ?? ""));
      expect(gpt5After?.getAttribute("aria-selected")).toBe("true");
    });

    navButtons.find((b) => /轨迹|Trajectory|数据飞轮/i.test(b.textContent ?? ""))!.click();
    await vi.waitFor(() =>
      expect(
        reopened.host
          .querySelector<HTMLButtonElement>(
            '[data-scoped-settings-page="trajectory"] [role="switch"]',
          )
          ?.getAttribute("aria-checked"),
      ).toBe("true"),
    );
  } finally {
    reopened.dispose();
    vi.unstubAllGlobals();
  }
});

test("[R5b] scoped Tasks emits untrusted taskRun hints with routeEpoch (never target triples) and stays silent when unscoped", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal("nsh", { postMessage });
  const taskCatalog = [
    {
      id: "task-nightly",
      projectId: "logical-proj-1",
      projectName: "Logical Project",
      executionProjectId: "exec-proj-9",
      scope: "project" as const,
      mode: "scheduled" as const,
      objectivePreview: "Nightly audit",
      objectiveTruncated: false,
      schedule: { at: 1_700_000_000, intervalSeconds: 3600 },
      enabled: true,
      paused: false,
      cancelled: false,
      hasUnsettledWork: false,
      channelSequence: 1,
      pendingQuestions: 0,
      revision: 3,
      runCount: 2,
      skippedRuns: 0,
      latestRun: {
        id: "run-101",
        status: "completed" as const,
        scheduledAt: 1_700_000_000,
        startedAt: 1_700_000_001,
        completedAt: 1_700_000_010,
        reasonTruncated: false,
        threadId: "thr-secret-1",
      },
    },
  ];
  const workbenchCall = vi.fn(async (name: string) => {
    if (name === "tasks") {
      return {
        value: {
          data: taskCatalog,
          errors: [],
          hasMore: false,
          owners: [
            {
              projectId: "logical-proj-1",
              status: "ready",
              source: "live",
              readAt: 1_700_000_020,
              connectionGeneration: 1,
              coverage: { kind: "complete" },
            },
          ],
        },
      };
    }
    return undefined;
  });

  // 预写入待消费 routeEpoch，验证挂载即生效且支持后续动态更新。
  const bridgeWindow = window as unknown as {
    __arealPendingScopedRouteEpoch?: number;
    arealApplyScopedRouteEpoch?: (epoch: number) => boolean;
  };
  bridgeWindow.__arealPendingScopedRouteEpoch = 7;

  const scopedView = mount(
    { kind: "tasks" },
    {
      scoped: true,
      snapshot: {
        connection: { state: "ready" },
        projects: [
          {
            id: "logical-proj-1",
            root: "/workspace/logical",
            state: { connected: true },
            summaries: [],
          },
        ],
      },
      workbenchCall,
    },
  );

  try {
    await vi.waitFor(() =>
      expect(scopedView.host.querySelector('[data-task-id="task-nightly"]')).toBeTruthy(),
    );

    // 1. 点击任务行（不传 runId）：仅发送逻辑 sourceProjectId + taskId + routeEpoch，绝不携带目标三元组；同时在本地任务详情区可见反馈（P2-4）。
    const row = scopedView.host.querySelector<HTMLElement>('[data-task-id="task-nightly"]')!;
    const openBtn = Array.from(row.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) =>
        !b.hasAttribute("data-scheduled-task-toggle") &&
        !b.hasAttribute("data-scheduled-task-menu"),
    )!;
    expect(openBtn).toBeTruthy();
    openBtn.click();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
    const taskHint = JSON.parse(String(postMessage.mock.calls[0][0]));
    expect(taskHint).toEqual({
      type: "hint:openSource",
      sourceSurface: "tasks",
      kind: "taskRun",
      sourceProjectId: "logical-proj-1",
      taskId: "task-nightly",
      routeEpoch: 7,
    });
    expect("runId" in taskHint).toBe(false);
    expect("projectId" in taskHint).toBe(false);
    expect("serviceGeneration" in taskHint).toBe(false);
    expect("threadId" in taskHint).toBe(false);
    const taskInspector = await vi.waitFor(() => {
      const el = scopedView.host.querySelector<HTMLElement>(
        '[data-testid="scoped-task-inspector"]',
      );
      expect(el).toBeTruthy();
      return el!;
    });
    expect(taskInspector.getAttribute("data-selected-task-id")).toBe("task-nightly");
    expect(taskInspector.getAttribute("data-selected-run-id")).toBe("");
    expect(taskInspector.textContent).toContain("Nightly audit");
    // 禁止把结构化 schedule 渲染成 [object Object]，并如实展示已有运行记录而非误报“无关联会话”。
    expect(taskInspector.textContent).not.toContain("[object Object]");
    expect(taskInspector.textContent).toMatch(/每小时|Every hour/i);
    expect(taskInspector.textContent).toContain("run-101");
    const inspectorRect = taskInspector.getBoundingClientRect();
    expect(inspectorRect.width).toBeGreaterThan(0);
    expect(inspectorRect.height).toBeGreaterThan(0);
    expect(inspectorRect.top).toBeGreaterThanOrEqual(0);
    expect(inspectorRect.bottom).toBeLessThanOrEqual(window.innerHeight);

    // 2. 更新 routeEpoch 并点击特定运行：携带 runId 与新 routeEpoch，且任务详情区同步显示已选 runId。
    expect(bridgeWindow.arealApplyScopedRouteEpoch?.(9)).toBe(true);
    expect(bridgeWindow.arealApplyScopedRouteEpoch?.(0)).toBe(false);
    const runBtn = scopedView.host.querySelector<HTMLButtonElement>(
      '[data-scoped-task-run="run-101"]',
    );
    expect(runBtn).toBeTruthy();
    runBtn!.click();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2));
    const runHint = JSON.parse(String(postMessage.mock.calls[1][0]));
    expect(runHint).toEqual({
      type: "hint:openSource",
      sourceSurface: "tasks",
      kind: "taskRun",
      sourceProjectId: "logical-proj-1",
      taskId: "task-nightly",
      runId: "run-101",
      routeEpoch: 9,
    });
    expect("projectId" in runHint).toBe(false);
    expect("serviceGeneration" in runHint).toBe(false);
    expect("threadId" in runHint).toBe(false);
    await vi.waitFor(() =>
      expect(
        scopedView.host
          .querySelector<HTMLElement>('[data-testid="scoped-task-inspector"]')
          ?.getAttribute("data-selected-run-id"),
      ).toBe("run-101"),
    );
    scopedView.host
      .querySelector<HTMLButtonElement>('[data-testid="scoped-task-inspector"] button')
      ?.click();
    await vi.waitFor(() =>
      expect(scopedView.host.querySelector('[data-testid="scoped-task-inspector"]')).toBeNull(),
    );
  } finally {
    scopedView.dispose();
  }

  // 3. 非限域模式（scoped === false）：保持预 R5b 行为（不新增非限域 snapshot/onState 订阅，绝不注册 routeEpoch 桥，不渲染任务详情/运行提示按钮，也不发送 hint:openSource）。
  postMessage.mockClear();
  workbenchCall.mockClear();
  delete bridgeWindow.__arealPendingScopedRouteEpoch;
  const unscopedView = mount(
    { kind: "tasks" },
    {
      scoped: false,
      snapshot: {
        connection: { state: "ready" },
        projects: [
          {
            id: "logical-proj-1",
            root: "/workspace/logical",
            state: { connected: true },
            summaries: [],
          },
        ],
      },
      workbenchCall,
    },
  );
  try {
    await vi.waitFor(() => {
      expect(workbenchCall).toHaveBeenCalledWith("tasks", { operation: "observe", limit: 1024 });
    });
    expect(unscopedView.services.snapshot).not.toHaveBeenCalled();
    expect(bridgeWindow.arealApplyScopedRouteEpoch).toBeUndefined();
    expect(unscopedView.host.querySelector("[data-scoped-task-run]")).toBeNull();
    expect(unscopedView.host.querySelector('[data-testid="scoped-task-inspector"]')).toBeNull();
    expect(postMessage).not.toHaveBeenCalled();
  } finally {
    unscopedView.dispose();
    vi.unstubAllGlobals();
  }
});

test("[R5b] scoped Bots emits untrusted botWatch hints with watchId=BotExternalThread.id and routeEpoch only under scoped mode", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal("nsh", { postMessage });
  const bot = {
    id: "bot_alpha",
    name: "Alpha Bot",
    avatarShape: "cloud" as const,
    avatarColor: "#FF6B1A",
    tagline: "Watcher",
    workspace: "bot-alpha",
    computerState: "ready" as const,
    computerStage: "",
    computerDetail: "",
    arenaProviderState: "ready" as const,
    notificationsEnabled: true,
    keepAlive: true,
    lastPreview: "",
    unreadCount: 0,
    activeRoutineCount: 0,
    pendingApprovalCount: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  const watch = {
    id: "watch_ext_42",
    botId: "bot_alpha",
    ownerUserId: "u_1",
    provider: "chat-hub",
    watchKind: "dm_reply",
    externalRefId: "dm-peer-99",
    targetSummary: "Alice",
    lastStatus: "replied",
    active: true,
    revision: 1,
    startedAt: 1000,
    updatedAt: 2000,
    expiresAt: 9999999999999,
  };
  const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data, error: "" });
  const botsService = {
    available: () => true,
    status: async () => ({
      gatewayUrl: "http://127.0.0.1:49999",
      gatewayUrlSource: "saved" as const,
      hasApiToken: false,
      signedIn: true,
      user: {
        id: "u_1",
        username: "alice",
        displayName: "Alice",
        avatarColor: "#FF6B1A",
        status: "active",
        timezone: "Asia/Shanghai",
      },
      authEpoch: 1,
      streamState: { phase: "connected" as const, error: "" },
    }),
    getMe: async () =>
      ok({
        user: {
          id: "u_1",
          username: "alice",
          displayName: "Alice",
          avatarColor: "#FF6B1A",
          status: "active",
          timezone: "Asia/Shanghai",
        },
        identities: [],
        activeSessions: 1,
      }),
    updateMe: async () =>
      ok({
        user: {
          id: "u_1",
          username: "alice",
          displayName: "Alice",
          avatarColor: "#FF6B1A",
          status: "active",
          timezone: "Asia/Shanghai",
        },
      }),
    listBots: async () => ok({ bots: [bot] }),
    prewarmBot: async () => ok({ ok: true }),
    listMessages: async () => ok({ messages: [], botSeq: 1 }),
    listRoutines: async () => ok({ routines: [] }),
    listUserApprovals: async () => ok({ approvals: [] }),
    markRead: async () => ok({ ok: true }),
    listOAuthConnectors: async () =>
      ok({
        connectors: [
          {
            provider: "chat-hub",
            authMode: "oauth_device" as const,
            title: "Team Chat",
            icon: "chat" as const,
            supportsExternalThreads: true,
            state: {
              provider: "chat-hub",
              authMode: "oauth_device",
              available: true,
              status: "connected",
            },
          },
        ],
      }),
    getOAuthConnector: async () =>
      ok({
        provider: "chat-hub",
        authMode: "oauth_device" as const,
        available: true,
        status: "connected",
      }),
    getBotToolOps: async () =>
      ok({
        watches: [watch],
        ops: [],
        summary: {
          totalOps: 0,
          activeOps: 0,
          activeWatches: 1,
          providers: ["chat-hub"],
        },
      }),
    listBotDeviceJobs: async () => ok({ jobs: [] }),
    listBotDevices: async () => ok({ grants: [] }),
    listUserDevices: async () => ok({ devices: [] }),
    listBotLibrary: async () => ok({ memory: [], artifacts: [] }),
    getBotComputer: async () => ok({ state: "ready", stage: "", detail: "" }),
    onEvent: () => () => {},
  } as unknown as PlatformServices["bots"];

  const bridgeWindow = window as unknown as {
    __arealPendingScopedRouteEpoch?: number;
    arealApplyScopedRouteEpoch?: (epoch: number) => boolean;
  };
  bridgeWindow.__arealPendingScopedRouteEpoch = 12;

  const scopedBots = mount(
    { kind: "bots" },
    {
      scoped: true,
      bots: botsService,
    },
  );
  try {
    const capsTrigger = await vi.waitFor(() => {
      const el = scopedBots.host.querySelector<HTMLButtonElement>(
        '[data-testid="bot-header-caps"]',
      );
      expect(el).toBeTruthy();
      return el!;
    });
    capsTrigger.click();
    const watchBtn = await vi.waitFor(() => {
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>("button"));
      const match = buttons.find((b) => (b.textContent ?? "").includes("Alice"));
      expect(match).toBeTruthy();
      return match!;
    });
    watchBtn.click();

    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
    const watchHint = JSON.parse(String(postMessage.mock.calls[0][0]));
    expect(watchHint).toEqual({
      type: "hint:openSource",
      sourceSurface: "bots",
      kind: "botWatch",
      botId: "bot_alpha",
      watchId: "watch_ext_42",
      routeEpoch: 12,
    });
    expect("projectId" in watchHint).toBe(false);
    expect("serviceGeneration" in watchHint).toBe(false);
    expect("threadId" in watchHint).toBe(false);

    // Inspector 也保持打开，便于 inspectorOnly 时留在详情中，且支持显式再次点击回跳提示。
    const inspectorOpenBtn = await vi.waitFor(() => {
      const el = scopedBots.host.querySelector<HTMLButtonElement>(
        '[data-testid="inspector-watch-open-watch_ext_42"]',
      );
      expect(el).toBeTruthy();
      return el!;
    });
    expect(bridgeWindow.arealApplyScopedRouteEpoch?.(15)).toBe(true);
    inspectorOpenBtn.click();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String(postMessage.mock.calls[1][0]))).toEqual({
      type: "hint:openSource",
      sourceSurface: "bots",
      kind: "botWatch",
      botId: "bot_alpha",
      watchId: "watch_ext_42",
      routeEpoch: 15,
    });
  } finally {
    scopedBots.dispose();
    delete bridgeWindow.__arealPendingScopedRouteEpoch;
  }

  // 非限域模式（scoped === false）：绝不注册 routeEpoch 桥，不渲染 inspector-watch-open 按钮，点击也不发 postMessage。
  postMessage.mockClear();
  const unscopedBots = mount(
    { kind: "bots" },
    {
      scoped: false,
      bots: botsService,
    },
  );
  try {
    const capsTrigger = await vi.waitFor(() => {
      const el = unscopedBots.host.querySelector<HTMLButtonElement>(
        '[data-testid="bot-header-caps"]',
      );
      expect(el).toBeTruthy();
      return el!;
    });
    expect(bridgeWindow.arealApplyScopedRouteEpoch).toBeUndefined();
    capsTrigger.click();
    const watchBtn = await vi.waitFor(() => {
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>("button"));
      const match = buttons.find((b) => (b.textContent ?? "").includes("Alice"));
      expect(match).toBeTruthy();
      return match!;
    });
    watchBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(
      unscopedBots.host.querySelector('[data-testid="inspector-watch-open-watch_ext_42"]'),
    ).toBeNull();
    expect(postMessage).not.toHaveBeenCalled();
  } finally {
    unscopedBots.dispose();
    vi.unstubAllGlobals();
  }
});

test("[R5b-R1] scoped Settings gates Task folder toolbar hint on native capability and write permission", async () => {
  const bridgeWindow = window as unknown as {
    arealApplyScopedAppearance?: (payload: {
      theme: "light" | "dark" | "system";
      uiFontSize: number;
      canChooseTaskFolder?: boolean;
    }) => boolean;
  };
  const scopedRead = vi.fn(async (method: string) => {
    if (method === "projectless.summary") return { directoryConfigured: false };
    return {};
  });

  // 1. 只读父连接即使收到 canChooseTaskFolder: true 也绝不提示隐藏的“Task folder…”按钮。
  const readOnlyView = mount(
    { kind: "settings" },
    {
      scoped: true,
      snapshot: {
        scopedSettingsCapabilities: {
          pages: ["general", "appearance"],
          writableOps: [],
        },
      },
      scopedSettingsRead: scopedRead,
    },
  );
  try {
    await vi.waitFor(() => expect(scopedRead).toHaveBeenCalledWith("projectless.summary"));
    expect(
      bridgeWindow.arealApplyScopedAppearance?.({
        theme: "light",
        uiFontSize: 14,
        canChooseTaskFolder: true,
      }),
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(readOnlyView.host.textContent).not.toContain("Task folder…");
  } finally {
    readOnlyView.dispose();
  }

  // 2. 可写父连接默认未授权 native 按钮时仍显示降级文案，下发 canChooseTaskFolder: true 后才提示工具栏按钮。
  const writableView = mount(
    { kind: "settings" },
    {
      scoped: true,
      snapshot: {
        scopedSettingsCapabilities: {
          pages: ["general", "appearance"],
          writableOps: ["library.command.settings"],
        },
      },
      scopedSettingsRead: scopedRead,
    },
  );
  try {
    await vi.waitFor(() => expect(typeof bridgeWindow.arealApplyScopedAppearance).toBe("function"));
    expect(writableView.host.textContent).not.toContain("Task folder…");
    expect(
      bridgeWindow.arealApplyScopedAppearance?.({
        theme: "light",
        uiFontSize: 14,
        canChooseTaskFolder: true,
      }),
    ).toBe(true);
    await vi.waitFor(() => expect(writableView.host.textContent).toContain("Task folder…"));
    expect(
      bridgeWindow.arealApplyScopedAppearance?.({
        theme: "dark",
        uiFontSize: 15,
        canChooseTaskFolder: false,
      }),
    ).toBe(true);
    await vi.waitFor(() => expect(writableView.host.textContent).not.toContain("Task folder…"));
  } finally {
    writableView.dispose();
  }
});

test("scoped Settings browser page renders corrupt configuredMode=null as Invalid configuration (never auto) and distinguishes manual preview", async () => {
  const scopedRead = vi.fn(async (method: string) => {
    if (method === "browser.runtime.status") {
      return { phase: "ready", canManage: false, recoveryAction: undefined };
    }
    if (method === "browser.provider.effective") {
      return {
        configuredMode: null,
        effectiveMode: "disabled",
        reason: "invalidConfig",
        restartRequiredToApply: false,
      };
    }
    return {};
  });
  const view = mount(
    { kind: "settings" },
    {
      scoped: true,
      snapshot: {
        scopedSettingsCapabilities: {
          pages: ["browser", "appearance"],
          writableOps: [],
        },
        browserProviderEffective: {
          configuredMode: null,
          effectiveMode: "disabled",
          reason: "invalidConfig",
          restartRequiredToApply: false,
        },
      },
      scopedSettingsRead: scopedRead,
    },
  );
  try {
    await vi.waitFor(() => expect(scopedRead).toHaveBeenCalledWith("browser.provider.effective"));
    await vi.waitFor(() => {
      const text = view.host.textContent ?? "";
      expect(text).toMatch(/配置损坏|Invalid configuration/);
      expect(text).toMatch(
        /不代表外部 MCP 已安装或启用|external MCP is not assumed installed or enabled/,
      );
      expect(text).toMatch(/人工 Chromium 预览仍可用|Manual Chromium preview remains available/);
      expect(text).toContain("invalidConfig");
      expect(text).toContain("disabled");
      expect(text).not.toContain("auto");
    });
  } finally {
    view.dispose();
  }
});

test("scoped Settings browser page separates disk configuredMode from live effectiveMode on pre-restart mismatches", async () => {
  // Mismatch 1: disk config corrupted (configuredMode: null) while live Host is still hostChromium.
  const mismatch1Read = vi.fn(async (method: string) => {
    if (method === "browser.runtime.status") {
      return { phase: "ready", canManage: false, recoveryAction: undefined };
    }
    if (method === "browser.provider.effective") {
      return {
        configuredMode: null,
        effectiveMode: "hostChromium",
        reason: "autoResolved",
        restartRequiredToApply: true,
      };
    }
    return {};
  });
  const view1 = mount(
    { kind: "settings" },
    {
      scoped: true,
      snapshot: {
        scopedSettingsCapabilities: { pages: ["browser"], writableOps: [] },
        browserProviderEffective: {
          configuredMode: null,
          effectiveMode: "hostChromium",
          reason: "autoResolved",
          restartRequiredToApply: true,
        },
      },
      scopedSettingsRead: mismatch1Read,
    },
  );
  try {
    await vi.waitFor(() =>
      expect(mismatch1Read).toHaveBeenCalledWith("browser.provider.effective"),
    );
    await vi.waitFor(() => {
      const text = view1.host.textContent ?? "";
      expect(text).toMatch(/配置损坏|Invalid configuration/);
      expect(text).not.toContain("配置损坏（已禁用）");
      expect(text).toContain("hostChromium");
      expect(text).toMatch(/重启后台服务后生效|Restart the background service/);
      expect(text).not.toMatch(/已禁用|tools are disabled/);
    });
  } finally {
    view1.dispose();
  }

  // Mismatch 2: disk config fixed (hostChromium) while live Host is still disabled due to startup invalidConfig.
  const mismatch2Read = vi.fn(async (method: string) => {
    if (method === "browser.runtime.status") {
      return { phase: "ready", canManage: false, recoveryAction: undefined };
    }
    if (method === "browser.provider.effective") {
      return {
        configuredMode: "hostChromium",
        effectiveMode: "disabled",
        reason: "invalidConfig",
        restartRequiredToApply: true,
      };
    }
    return {};
  });
  const view2 = mount(
    { kind: "settings" },
    {
      scoped: true,
      snapshot: {
        scopedSettingsCapabilities: { pages: ["browser"], writableOps: [] },
        browserProviderEffective: {
          configuredMode: "hostChromium",
          effectiveMode: "disabled",
          reason: "invalidConfig",
          restartRequiredToApply: true,
        },
      },
      scopedSettingsRead: mismatch2Read,
    },
  );
  try {
    await vi.waitFor(() =>
      expect(mismatch2Read).toHaveBeenCalledWith("browser.provider.effective"),
    );
    await vi.waitFor(() => {
      const text = view2.host.textContent ?? "";
      expect(text).toContain("hostChromium");
      expect(text).toContain("disabled");
      expect(text).toMatch(
        /不代表外部 MCP 已安装或启用|external MCP is not assumed installed or enabled/,
      );
      expect(text).toMatch(/重启后台服务后生效|Restart the background service/);
    });
  } finally {
    view2.dispose();
  }
});

test("scoped appearance exposes a failed theme change and retries the requested theme", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal("nsh", { postMessage });
  const { services, host, dispose } = mount({ kind: "settings" });
  try {
    const dark = () =>
      host.querySelector<HTMLButtonElement>(
        '.appearance-mode-cards [role="radio"][aria-label="深色"],.appearance-mode-cards [role="radio"][aria-label="Dark"]',
      );
    await vi.waitFor(() => expect(dark()).toBeTruthy());
    const change = vi.spyOn(services, "theme").mockRejectedValueOnce(new Error("write rejected"));
    dark()!.click();
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).toBeTruthy());
    expect(dark()?.getAttribute("aria-checked")).toBe("false");
    expect(postMessage).not.toHaveBeenCalled();
    const retry = Array.from(host.querySelectorAll("button")).find((button) =>
      /^(重试|Retry)$/.test(button.textContent ?? ""),
    );
    retry!.click();
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).toBeNull());
    expect(dark()?.getAttribute("aria-checked")).toBe("true");
    expect(postMessage).toHaveBeenCalledExactlyOnceWith("hint:appearance:dark:14");
    expect(change.mock.calls).toEqual([["data-dense"], ["data-dense"]]);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  } finally {
    dispose();
    vi.unstubAllGlobals();
  }
});

test("a failed PDF can be reopened in the same pane after Host recovery", async () => {
  const { WorkspaceFilePane } = await import("./WorkspaceFilePane.js");
  await import("./WorkspacePdfPreview.js");
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  const readPdf = vi
    .fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({
      mimeType: "application/pdf",
      bytes: new TextEncoder().encode(
        [
          "%PDF-1.4",
          "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
          "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
          "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 240] /Resources << >> >> endobj",
          "trailer << /Root 1 0 R /Size 4 >>",
          "%%EOF",
        ].join("\n"),
      ),
    });
  try {
    root.render(
      <ApplicationIntlProvider>
        <WorkspaceFilePane
          projectId="p"
          root="/workspace"
          path="example.pdf"
          action={vi.fn()}
          onDirty={vi.fn()}
          onLink={vi.fn()}
          filesOpen={false}
          onToggleFiles={vi.fn()}
          fileOpen={async (request) =>
            request.operation === "targets"
              ? { targets: [], preferred: "system", preferredLabel: "Default" }
              : readPdf(request)
          }
        />
      </ApplicationIntlProvider>,
    );
    await vi.waitFor(() =>
      expect(host.querySelector('[role="alert"]'), host.textContent).toBeTruthy(),
    );
    const retry = [...host.querySelectorAll("button")].find((button) =>
      /重试|Try again/.test(button.textContent),
    );
    expect(retry).toBeTruthy();
    retry!.click();
    // 重试成功后才首次启动 PDF.js worker，文档就绪后还要等首页渲染结束。
    await expect.element(page.getByRole("region", { name: /PDF 预览|PDF preview/ })).toBeVisible();
    await vi.waitFor(() => {
      const canvas = host.querySelector<HTMLCanvasElement>('[aria-busy="false"] canvas');
      expect(canvas?.style.width).toBe("200px");
    });
    expect(readPdf.mock.calls.map(([request]) => request)).toEqual(
      Array(2).fill({ operation: "readPdf", projectId: "p", path: "example.pdf" }),
    );
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    root.unmount();
    host.remove();
  }
});
