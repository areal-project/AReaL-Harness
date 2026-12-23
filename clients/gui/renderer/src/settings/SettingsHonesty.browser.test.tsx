import { WorktreesSettings } from "./WorktreesSettings.js";
import { MobileDevices } from "./MobileDevices.js";
import { MobileSettings } from "./MobileSettings.js";
import { usePluginCatalog } from "./plugin-center/usePluginCatalog.js";
import { ModelSettings } from "./ModelSettings.js";
import { ThreadScheduledTasks, useScheduledTaskControl } from "../ScheduledTasks.js";
import { setWorkspaceShortcut } from "./workspaceShortcuts.js";
import { McpConfigEditor } from "./McpConfigEditor.js";
import { createRoot } from "react-dom/client";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { ApplicationIntlProvider } from "../i18n/IntlProvider.js";
import { UpdateIndicator } from "../UpdateIndicator.js";
import { SessionSettings, sessionConfigurationDraft } from "./SessionSettings.js";
import { HooksSettings } from "./HooksSettings.js";
import { HostServiceSettings } from "./HostServiceSettings.js";
import { UnsavedChangesProvider } from "./UnsavedChanges.js";

function render(node: ReactNode) {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  const show = (content: ReactNode) =>
    root.render(
      <ApplicationIntlProvider>
        <UnsavedChangesProvider>{content}</UnsavedChangesProvider>
      </ApplicationIntlProvider>,
    );
  show(node);
  return {
    host,
    show,
    dispose: () => {
      root.unmount();
      host.remove();
    },
  };
}
afterEach(() => {
  localStorage.removeItem("areal-hooks-editor");
  localStorage.removeItem("areal-gui:thread-config:fixture:task");
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith("areal-gui:thread-config:") && key.endsWith('"fixture","task"]'))
      localStorage.removeItem(key);
  }
});

test("settings retry a failed initial update read without downloading or leaking raw details", async () => {
  const updateState = vi
    .fn()
    .mockRejectedValueOnce(new Error("secret stack"))
    .mockResolvedValue({ enabled: true, status: "idle", currentVersion: "1.2.3" });
  const downloadUpdate = vi.fn();
  const { host, dispose } = render(
    <UpdateIndicator
      settings
      services={{ updateState, downloadUpdate, onUpdate: () => vi.fn() }}
    />,
  );
  try {
    await vi.waitFor(() =>
      expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/检查失败|Check failed/),
    );
    expect(host.textContent).not.toContain("secret");
    host.querySelector("button")!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("1.2.3"));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(updateState).toHaveBeenCalledTimes(2);
    expect(downloadUpdate).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

test("host login setting stays off on rejected install and accepts a confirmed retry", async () => {
  const action = vi
    .fn()
    .mockResolvedValueOnce({ installed: false })
    .mockRejectedValueOnce(new Error("保存失败"))
    .mockResolvedValue({ installed: true });
  const { host, dispose } = render(<HostServiceSettings action={action} />);
  const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]')!;
  try {
    await vi.waitFor(() => expect(toggle().disabled).toBe(false));
    toggle().click();
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).toBeTruthy());
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    toggle().click();
    await vi.waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(action.mock.calls.map(([, p]) => p.operation)).toEqual(["status", "install", "install"]);
  } finally {
    dispose();
  }
});

test("session ignores stale storage and tracks a newer authoritative revision while mounted", async () => {
  const action = vi.fn();
  localStorage.setItem(
    "areal-gui:thread-config:fixture:task",
    JSON.stringify(
      sessionConfigurationDraft({ revision: 1, options: { appendInstructions: "ghost" } }),
    ),
  );
  const page = (revision: number) => (
    <SessionSettings
      action={action}
      thread={{ id: "task" }}
      project={{
        id: "fixture",
        root: "/fixture",
        configurations: {
          task: { revision, options: { appendInstructions: "server" + revision } },
        },
      }}
    />
  );
  const { host, show, dispose } = render(page(2));
  try {
    await vi.waitFor(() => expect(host.querySelector("textarea")?.value).toBe("server2"));
    show(page(3));
    await vi.waitFor(() => expect(host.querySelector("textarea")?.value).toBe("server3"));
    expect(action).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

test.each([
  ["/old", "2", false],
  ["/new", "1", false],
  ["/new", "2", true],
] as const)(
  "hooks restore only matching source %s and revision %s",
  async (source, revision, restore) => {
    localStorage.setItem(
      "areal-hooks-editor",
      JSON.stringify({
        source,
        revision,
        hooks: [],
        index: -1,
        name: "draft",
        event: "PreToolUse",
        matcher: "*",
        argv: "[]",
        timeout: "10000",
      }),
    );
    const action = vi.fn().mockResolvedValue({
      path: "/new",
      revision: "2",
      projects: [],
      hooks: [{ name: "serverHook", event: "PreToolUse", argv: ["run"] }],
    });
    const { host, dispose } = render(
      <HooksSettings action={action} connected onConnect={vi.fn()} />,
    );
    try {
      await vi.waitFor(() => expect(host.textContent).toContain("serverHook"));
      await vi.waitFor(() =>
        expect(Boolean(document.querySelector('[role="dialog"]'))).toBe(restore),
      );
      if (restore)
        expect(document.querySelector<HTMLInputElement>('[role="dialog"] input')?.value).toBe(
          "draft",
        );
      expect(action).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  },
);

test("worktree save rejection preserves the draft and retries the same revision before readback", async () => {
  const settings = {
    branchPrefix: "feat/",
    worktreeRoot: "",
    autoCleanup: false,
    fetchBeforeCreate: false,
    keepCount: 10,
  };
  const listing = { projects: [], worktrees: [], settings, revision: 7 };
  const saved = { ...settings, fetchBeforeCreate: true };
  const action = vi
    .fn()
    .mockResolvedValueOnce(listing)
    .mockRejectedValueOnce(new Error("write failed"))
    .mockResolvedValueOnce(saved)
    .mockResolvedValueOnce({ ...listing, settings: saved, revision: 8 });
  const { host, dispose } = render(<WorktreesSettings action={action} projects={[{ id: "p" }]} />);
  const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]')!;
  const save = () => host.querySelector<HTMLButtonElement>(".worktrees-save-row button:last-child");
  try {
    await vi.waitFor(() => expect(toggle().disabled).toBe(false));
    toggle().click();
    await vi.waitFor(() => expect(save()).toBeTruthy());
    save()!.click();
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).toBeTruthy());
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(action).toHaveBeenCalledTimes(2);
    save()!.click();
    await vi.waitFor(() => expect(save()).toBeNull());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(action.mock.calls.map(([, p]) => p.operation)).toEqual([
      "worktreeList",
      "worktreeSettings",
      "worktreeSettings",
      "worktreeList",
    ]);
    for (const [, p] of action.mock.calls.slice(1, 3))
      expect(p).toMatchObject({ expectedRevision: 7, fetchBeforeCreate: true });
  } finally {
    dispose();
  }
});

test("mobile mutation and its failed status refresh are both visible until recovery", async () => {
  const action = vi
    .fn()
    .mockResolvedValueOnce({ enabled: false })
    .mockRejectedValueOnce({ code: "INVALID_PARAMS" })
    .mockRejectedValueOnce({ code: "TIMEOUT" })
    .mockResolvedValue({ enabled: true });
  const { host, dispose } = render(<MobileSettings action={action} projects={[]} />);
  const start = () => host.querySelector<HTMLButtonElement>(".remote-status button")!;
  try {
    await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    start().click();
    await vi.waitFor(() =>
      expect(host.querySelectorAll('.remote-error[role="alert"] p')).toHaveLength(2),
    );
    expect(action.mock.calls.map(([, p]) => p.operation)).toEqual([
      "status",
      "relayServiceStartLocal",
      "status",
    ]);
    start().click();
    await vi.waitFor(() => expect(host.querySelector('.remote-error[role="alert"]')).toBeNull());
    expect(action.mock.calls[3][1].operation).toBe("relayServiceStartLocal");
  } finally {
    dispose();
  }
});

test("plugin sync surfaces rejection and retries once on reopening the market", async () => {
  const api = vi
    .fn()
    .mockRejectedValueOnce(new Error("sync failed"))
    .mockResolvedValue({ revision: 3 });
  const input = {
    session: {
      navigation: { listRoute: { kind: "market", audience: "public" }, query: "" },
      host: { projectId: "p", api },
      reads: { catalog: { revision: 3, data: [] }, allConnections: [] },
    },
    operations: {},
  } as unknown as Parameters<typeof usePluginCatalog>[0];
  function Catalog({ active }: { active: boolean }) {
    const { syncError } = usePluginCatalog({ ...input, panelActive: active });
    return <span>{syncError}</span>;
  }
  const { host, show, dispose } = render(<Catalog active />);
  try {
    await vi.waitFor(() => expect(host.textContent).toMatch(/操作没有完成|didn't work/));
    show(<Catalog active={false} />);
    await vi.waitFor(() => expect(host.textContent).toBe(""));
    show(<Catalog active />);
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(2));
    expect(api).toHaveBeenLastCalledWith({
      operation: "marketplaceSyncDefault",
      expectedRevision: 3,
    });
    expect(host.textContent).toBe("");
  } finally {
    dispose();
  }
});

test("schedule control reports a failed re-read alongside the original rejection", async () => {
  const action = vi
    .fn()
    .mockRejectedValueOnce({ code: "INVALID_PARAMS" })
    .mockRejectedValueOnce({ code: "TIMEOUT" });
  function Control() {
    const { control, error } = useScheduledTaskControl(
      { id: "t", revision: 2 },
      { id: "p", state: { connected: true } },
      action,
    );
    return <button onClick={() => void control("taskPause")}>{error}</button>;
  }
  const { host, dispose } = render(<Control />);
  try {
    await vi.waitFor(() => expect(host.querySelector("button")).toBeTruthy());
    host.querySelector("button")!.click();
    await vi.waitFor(() => expect(host.textContent).toMatch(/读取失败|Read failed/));
    expect(host.textContent).toMatch(/刷新后再试|Refresh and try again/);
    expect(action.mock.calls.map(([, p]) => p.operation)).toEqual(["taskPause", "task"]);
  } finally {
    dispose();
  }
});

test("a denied shortcut write does not announce persistence", () => {
  const event = vi.fn();
  window.addEventListener("areal-workspace-shortcuts-changed", event);
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new Error("storage full");
  });
  try {
    expect(() => setWorkspaceShortcut("threadFind", "K")).toThrow("storage full");
    expect(event).not.toHaveBeenCalled();
  } finally {
    write.mockRestore();
    window.removeEventListener("areal-workspace-shortcuts-changed", event);
  }
});

test("invalid MCP JSON remains editable without silently replacing it with defaults", async () => {
  const change = vi.fn();
  const { host, dispose } = render(<McpConfigEditor value="{" onChange={change} />);
  try {
    await vi.waitFor(() => expect(host.querySelector("textarea")?.value).toBe("{"));
    expect(host.querySelector("small")?.textContent).toContain("JSON");
    expect(change).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

test("session restores a local edit only in the same space and revision and blocks a live conflict", async () => {
  const action = vi.fn();
  const page = (root: string, revision: number) => (
    <SessionSettings
      action={action}
      thread={{ id: "task" }}
      project={{
        id: "fixture",
        root,
        configurations: { task: { revision, options: { appendInstructions: root + revision } } },
      }}
    />
  );
  const { host, show, dispose } = render(page("/one", 1));
  const value = () => host.querySelector("textarea")?.value;
  try {
    await vi.waitFor(() => expect(value()).toBe("/one1"));
    const input = host.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      input,
      "edited",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() =>
      expect(
        Object.values(localStorage).some((v) =>
          String(v).includes('"appendInstructions":"edited"'),
        ),
      ).toBe(true),
    );
    show(page("/two", 1));
    await vi.waitFor(() => expect(value()).toBe("/two1"));
    show(page("/one", 1));
    await vi.waitFor(() => expect(value()).toBe("edited"));
    show(page("/one", 2));
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).toBeTruthy());
    expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    expect(value()).toBe("edited");
    show(page("/two", 1));
    await vi.waitFor(() => expect(value()).toBe("/two1"));
    show(page("/one", 2));
    await vi.waitFor(() => expect(value()).toBe("/one2"));
    expect(action).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

test("update settings fold only known diagnostic codes and suppress raw exception text", async () => {
  const updateState = vi.fn().mockResolvedValue({
    enabled: true,
    status: "error",
    checkFailed: true,
    diagnosticCode: "ERR_NETWORK_CHANGED",
    detail: "private path and stack",
  });
  const { host, dispose } = render(
    <UpdateIndicator settings services={{ updateState, onUpdate: () => vi.fn() }} />,
  );
  try {
    await vi.waitFor(() =>
      expect(host.querySelector('[role="alert"]')?.textContent).toMatch(
        /网络发生变化|network change/,
      ),
    );
    const toggle = host.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!;
    toggle.click();
    await vi.waitFor(() => expect(host.textContent).toContain("ERR_NETWORK_CHANGED"));
    expect(host.textContent).not.toContain("private");
  } finally {
    dispose();
  }
});

test("a denied reconnect link copy reports the failure without exposing the link", async () => {
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
  const { host, dispose } = render(
    <MobileDevices
      devices={[{ devicePeerId: "d", name: "phone", status: "active" }]}
      projects={[]}
      busy={false}
      run={vi.fn()}
      reconnectUrl="private-link"
    />,
  );
  try {
    await vi.waitFor(() => expect(host.querySelector("button")).toBeTruthy());
    host.querySelector("button")!.click();
    const entry = () =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) =>
        /复制重连链接|Copy reconnect link/.test(item.textContent ?? ""),
      );
    await vi.waitFor(() => expect(entry()).toBeTruthy());
    entry()!.click();
    await vi.waitFor(() =>
      expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/复制失败|Copy failed/),
    );
    expect(copy).toHaveBeenCalledWith("private-link");
    expect(host.textContent).not.toContain("private-link");
  } finally {
    dispose();
    copy.mockRestore();
  }
});

test("a failed schedule refresh exposes a read-only retry even after a successful empty list", async () => {
  const empty = { data: [], errors: [] };
  const action = vi
    .fn()
    .mockResolvedValueOnce(empty)
    .mockRejectedValueOnce(new Error("read failed"))
    .mockResolvedValueOnce(empty);
  const { host, dispose } = render(
    <ThreadScheduledTasks
      action={action}
      project={{ id: "p", state: { connected: true } }}
      thread={{ id: "t" }}
    />,
  );
  try {
    await vi.waitFor(() => expect(host.querySelector(".task-resource-note")).toBeTruthy());
    window.dispatchEvent(new CustomEvent("areal-scheduled-tasks-changed", { detail: "p" }));
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).toBeTruthy());
    host.querySelector("button")!.click();
    await vi.waitFor(() => expect(host.querySelector(".task-resource-note")).toBeTruthy());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(action.mock.calls.map(([, params]) => params.operation)).toEqual([
      "observe",
      "observe",
      "observe",
    ]);
  } finally {
    dispose();
  }
});

test.each([
  ["invalid", true],
  ["https://example.com", false],
] as const)("discovery admission checks the provider address %s", async (baseUrl, disabled) => {
  const action = vi.fn().mockResolvedValue({
    data: [
      {
        id: "provider",
        name: "Test",
        baseUrl,
        protocol: "responses",
        authentication: "none",
        parameters: {},
        models: [],
        enabled: true,
      },
    ],
    revision: "r",
  });
  const { host, dispose } = render(<ModelSettings action={action} subscription={{}} />);
  try {
    await vi.waitFor(() =>
      expect(
        Array.from(host.querySelectorAll("button")).find((button) =>
          /获取模型|Fetch models/.test(button.textContent ?? ""),
        )?.disabled,
      ).toBe(disabled),
    );
    expect(action.mock.calls).toEqual([
      ["chatgpt", { operation: "status", provider: "openai" }],
      ["providers", { operation: "list" }],
    ]);
  } finally {
    dispose();
  }
});
