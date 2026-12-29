import "@areal/harness-ui/application.css";
import { Button } from "@areal/ui-web";
import { WorktreesSettings } from "./WorktreesSettings.js";
import { MobileDevices } from "./MobileDevices.js";
import { MobileSettings } from "./MobileSettings.js";
import type { Action } from "../services.js";
import { useSkillInventory } from "./plugin-center/useSkillInventory.js";
import { usePluginCatalog } from "./plugin-center/usePluginCatalog.js";
import { ModelSettings } from "./ModelSettings.js";
import { ScheduleContext } from "../task-center/scheduleClient.js";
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
import { UnsavedChangesProvider, useDraftBlocker, useGuardedQuit } from "./UnsavedChanges.js";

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
  const action = vi.fn();
  const call = vi
    .fn()
    .mockRejectedValueOnce({ code: "INVALID_PARAMS" })
    .mockRejectedValueOnce({ code: "NOT_FOUND" })
    .mockRejectedValueOnce({ code: "TIMEOUT" });
  function Control() {
    const { control, error } = useScheduledTaskControl(
      { id: "t", revision: 2 },
      { id: "p", state: { connected: true } },
      action,
    );
    return (
      <Button type="button" variant="default" onClick={() => void control("taskPause")}>
        {error}
      </Button>
    );
  }
  const { host, dispose } = render(
    <ScheduleContext.Provider value={{ call, listen: () => vi.fn() }}>
      <Control />
    </ScheduleContext.Provider>,
  );
  try {
    await vi.waitFor(() => expect(host.querySelector("button")).toBeTruthy());
    host.querySelector("button")!.click();
    await vi.waitFor(() => expect(host.textContent).toMatch(/读取失败|Read failed/));
    expect(host.textContent).toMatch(/刷新后再试|Refresh and try again/);
    expect(call.mock.calls.map(([method]) => method)).toEqual(["pause", "receipt", "read"]);
    expect(call.mock.calls[1][1]).toEqual({
      method: "pause",
      requestId: call.mock.calls[0][1].requestId,
    });
    expect(call).toHaveBeenLastCalledWith("read", { taskId: "t" });
    expect(action).not.toHaveBeenCalled();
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
    editText(host.querySelector("textarea")!, "edited");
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
  const empty = { tasks: [], warnings: [] };
  const action = vi.fn();
  const list = vi
    .fn()
    .mockResolvedValueOnce(empty)
    .mockRejectedValueOnce(new Error("read failed"))
    .mockResolvedValueOnce(empty);
  const call = vi.fn(async (method: string) => {
    if (method === "subscribe") return { ...empty, subscriptionId: "s" };
    if (method === "unsubscribe") return { closed: true };
    if (method === "list") return list();
    throw new Error(method);
  });
  const { host, dispose } = render(
    <ScheduleContext.Provider value={{ call, listen: () => vi.fn() }}>
      <ThreadScheduledTasks
        action={action}
        project={{ id: "p", state: { connected: false } }}
        thread={{ id: "t" }}
      />
    </ScheduleContext.Provider>,
  );
  try {
    await vi.waitFor(() => expect(host.querySelector(".task-resource-note")).toBeTruthy());
    window.dispatchEvent(new CustomEvent("areal-scheduled-tasks-changed", { detail: "p" }));
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).toBeTruthy());
    host.querySelector("button")!.click();
    await vi.waitFor(() => expect(host.querySelector(".task-resource-note")).toBeTruthy());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(list).toHaveBeenCalledTimes(3);
    expect(call.mock.calls.map(([method]) => method)).toEqual([
      "subscribe",
      "list",
      "list",
      "unsubscribe",
      "subscribe",
      "list",
    ]);
    expect(action).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

test("a provider retry keeps its draft revision after a rejected save refreshes the list", async () => {
  const action = vi.fn().mockImplementation(async (name, params) => {
    if (name === "chatgpt") return {};
    if (params.operation === "save") throw Object.assign(Error(), { code: "REVISION_CONFLICT" });
    return action.mock.calls.length === 2
      ? providerList("https://example.org")
      : { ...providerList("https://changed.example.org"), revision: "r2" };
  });
  const { host, dispose } = render(<ModelSettings action={action} subscription={{}} />);
  const url = () => host.querySelector<HTMLInputElement>('[aria-label="Base URL"]')!;
  const save = () =>
    host.querySelector<HTMLButtonElement>(".provider-save-buttons button:last-child")!;
  try {
    await vi.waitFor(() => expect(url()?.value).toBe("https://example.org"));
    for (const path of ["first", "second"]) {
      const value = "https://example.org/" + path;
      editText(url(), value);
      await vi.waitFor(() => expect(save().disabled).toBe(false));
      save().click();
      await vi.waitFor(() => {
        expect(action).toHaveBeenCalledTimes(path === "first" ? 4 : 6);
        expect(save().disabled).toBe(false);
      });
      expect(url().value).toBe(value);
      expect(action.mock.calls.slice(-2)).toEqual([
        [
          "providers",
          expect.objectContaining({
            operation: "save",
            expectedRevision: "r",
            provider: expect.objectContaining({ id: "provider", baseUrl: value }),
          }),
        ],
        ["providers", { operation: "list" }],
      ]);
    }
  } finally {
    dispose();
  }
});

test("switching dormant projects fences stale skill reads and preserves failed sources by revision", async () => {
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  let phase: "initial" | "stale" | "partial" = "initial";
  const action = vi.fn(async (_name: string, params: { scope: string; projectId?: string }) => {
    const id = params.projectId ?? params.scope;
    const revision = phase === "initial" ? 2 : phase === "stale" ? 1 : 3;
    if (phase === "stale") await delayed;
    else if (phase === "partial" && id === "user") throw Error("offline");
    return { revision, data: [{ id, name: id, enabled: true }] };
  });
  let inventory!: ReturnType<typeof useSkillInventory>;
  function Inventory({ id, visible = true }: { id: string; visible?: boolean }) {
    inventory = useSkillInventory(
      action as unknown as Action,
      [
        { value: "user", label: "user" },
        { value: id, label: id, root: "/" + id },
      ],
      { id, state: { connected: false } },
      id,
      visible,
    );
    return <output data-project={id} />;
  }
  const { host, show, dispose } = render(<Inventory id="A" />);
  const rows = () => inventory.items.map((item) => [item.id, item.catalogRevision]);
  try {
    await vi.waitFor(() =>
      expect(rows()).toEqual([
        ["user", 2],
        ["A", 2],
      ]),
    );
    phase = "stale";
    const previous = inventory.refresh();
    await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(4));
    show(<Inventory id="B" visible={false} />);
    await vi.waitFor(() => expect(host.querySelector('[data-project="B"]')).toBeTruthy());
    // 等项目 A 的 effect 清理完毕，再放行旧读取。
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    await previous;
    phase = "partial";
    show(<Inventory id="B" />);
    await vi.waitFor(() =>
      expect(inventory.failures.map((source) => source.value)).toEqual(["user"]),
    );
    expect(rows()).toEqual([
      ["user", 2],
      ["B", 3],
    ]);
    expect(action.mock.calls).toEqual(
      ["A", "A", "B"].flatMap((projectId) => [
        ["resources", { operation: "skills", scope: "user" }],
        ["resources", { operation: "skills", scope: "project", projectId }],
      ]),
    );
  } finally {
    release();
    dispose();
  }
});

function providerList(baseUrl: string) {
  return {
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
  };
}

test.each([
  ["invalid", true],
  ["https://example.com", false],
] as const)("discovery admission checks the provider address %s", async (baseUrl, disabled) => {
  const action = vi.fn().mockResolvedValue(providerList(baseUrl));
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

test.each(["edit", "discover", "add"])("provider validation clears on %s", async (step) => {
  const action = vi.fn().mockImplementation(async (_, request) => {
    if (request.operation === "discover") return { models: ["local-demo"] };
    if (request.operation === "save") throw new Error("save rejected");
    return providerList("https://example.com");
  });
  const { host, dispose } = render(<ModelSettings action={action} subscription={{}} />);
  const alert = () => host.querySelector('[role="alert"]');
  const button = (label: RegExp) =>
    Array.from(host.querySelectorAll("button")).find((item) => label.test(item.textContent))!;
  const save = async () => {
    const submit = () =>
      host.querySelector<HTMLButtonElement>(".provider-save-buttons button:last-child")!;
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    await vi.waitFor(() => {
      expect(submit().disabled).toBe(false);
      expect(alert()).toBeTruthy();
    });
  };
  try {
    const url = await vi.waitFor(() => {
      const input = host.querySelector<HTMLInputElement>('[aria-label="Base URL"]');
      expect(input).toBeTruthy();
      return input!;
    });
    if (step === "edit") {
      editText(url, "invalid");
      await save();
      expect(alert()?.textContent).toMatch(/请输入有效的 Base URL|Enter a valid Base URL/);
      expect(action).not.toHaveBeenCalledWith(
        "providers",
        expect.objectContaining({ operation: "save" }),
      );
    }
    editText(url, "https://example.com/v1");
    await vi.waitFor(() => expect(button(/获取模型|Fetch models/).disabled).toBe(false));
    if (step === "edit") expect(alert()).toBeNull();
    if (step === "discover") await save();
    button(/获取模型|Fetch models/).click();
    await vi.waitFor(() =>
      expect(host.querySelector(".provider-discovered-models")?.textContent).toContain(
        "local-demo",
      ),
    );
    expect(alert()).toBeNull();
    if (step === "add") await save();
    host.querySelector<HTMLElement>('.provider-discovered-models [role="checkbox"]')!.click();
    await vi.waitFor(() => expect(button(/添加所选模型|Add selected models/).disabled).toBe(false));
    button(/添加所选模型|Add selected models/).click();
    await vi.waitFor(() =>
      expect(host.querySelector(".provider-model-row")?.textContent).toContain("local-demo"),
    );
    expect(alert()).toBeNull();
  } finally {
    dispose();
  }
});

function editText(input: HTMLTextAreaElement | HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

test.each([false, true])(
  "late session snapshot cannot regress a confirmed save or block editing (dirty=%s)",
  async (dirty) => {
    const config = (revision: number) => ({
      revision,
      options: { appendInstructions: "server" + revision },
    });
    const action = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ configuration: config(3) })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ configuration: config(4) });
    const page = (revision: number) => (
      <div data-revision={revision}>
        <SessionSettings
          thread={{ id: "task" }}
          project={{ id: "fixture", configurations: { task: config(revision) } }}
          action={action}
        />
      </div>
    );
    const { host, show, dispose } = render(page(1));
    const submit = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    try {
      await vi.waitFor(() => expect(host.querySelector("textarea")?.value).toBe("server1"));
      submit().click();
      await vi.waitFor(() => expect(host.querySelector("textarea")?.value).toBe("server3"));
      if (dirty) editText(host.querySelector("textarea")!, "new draft");
      show(page(2));
      await vi.waitFor(() => expect(host.querySelector('[data-revision="2"]')).toBeTruthy());
      expect(host.querySelector("textarea")?.value).toBe(dirty ? "new draft" : "server3");
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(submit().disabled).toBe(false);
      submit().click();
      await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(4));
      expect(action.mock.calls[2]).toEqual([
        "configure",
        expect.objectContaining({
          expectedRevision: 3,
          options: expect.objectContaining({ appendInstructions: dirty ? "new draft" : "server3" }),
        }),
      ]);
    } finally {
      dispose();
    }
  },
);

test.each([
  ["/old", "2"],
  ["/other", "1"],
])(
  "hook edits survive reconnect to %s revision %s until explicit discard",
  async (path, revision) => {
    const hooks = (path: string, revision: string, name: string) => ({
      path,
      revision,
      projects: [],
      hooks: [{ name, event: "PreToolUse", argv: ["run"], matcher: "*", timeoutMs: 1000 }],
    });
    const action = vi
      .fn()
      .mockResolvedValueOnce(hooks("/old", "1", "original"))
      .mockRejectedValueOnce({ code: "DISCONNECTED" })
      .mockResolvedValue(hooks(path, revision, "newest"));
    const page = (connected: boolean) => (
      <HooksSettings action={action} connected={connected} onConnect={vi.fn()} />
    );
    const { host, show, dispose } = render(page(true));
    const dialog = () => document.querySelector('[role="dialog"]');
    try {
      const edit = () =>
        Array.from(host.querySelectorAll("button")).find((b) =>
          b.textContent?.includes("original"),
        );
      await vi.waitFor(() => expect(edit()).toBeTruthy());
      edit()!.click();
      await vi.waitFor(() => expect(dialog()?.querySelector("textarea")).toBeTruthy());
      editText(dialog()!.querySelector("textarea")!, '["unsaved"]');
      show(page(false));
      await vi.waitFor(() => expect(dialog()?.querySelector('[role="alert"]')).toBeTruthy());
      show(page(true));
      await vi.waitFor(() => expect(host.textContent).toContain("newest"));
      expect(dialog()?.querySelector("textarea")?.value).toBe('["unsaved"]');
      expect(dialog()?.querySelector('[role="alert"]')?.textContent).toMatch(/变更|变化|changed/);
      expect(dialog()?.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(
        true,
      );
      dialog()!
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      expect(action.mock.calls.map(([, p]) => p.operation)).toEqual(["hooks", "hooks", "hooks"]);
      expect(JSON.parse(localStorage.getItem("areal-hooks-editor")!).argv).toBe('["unsaved"]');
      Array.from(dialog()!.querySelectorAll("button"))
        .find((b) => /放弃修改|Discard changes/.test(b.textContent ?? ""))!
        .click();
      await vi.waitFor(() => expect(dialog()).toBeNull());
      expect(localStorage.getItem("areal-hooks-editor")).toBeNull();
      expect(host.textContent).toContain("newest");
    } finally {
      dispose();
    }
  },
);

test("sidebar update read failure stays compact and retries only the read inside the popover", async () => {
  const updateState = vi
    .fn()
    .mockRejectedValueOnce(new Error("private"))
    .mockResolvedValue({ enabled: true, status: "idle" });
  const downloadUpdate = vi.fn();
  const { host, dispose } = render(
    <UpdateIndicator services={{ updateState, onUpdate: () => vi.fn(), downloadUpdate }} />,
  );
  try {
    const trigger = () =>
      host.querySelector<HTMLButtonElement>('[data-testid="areal-update-trigger"]');
    await vi.waitFor(() => expect(trigger()).toBeTruthy());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(trigger()!.classList.contains("size-9")).toBe(true);
    trigger()!.click();
    await vi.waitFor(() =>
      expect(document.querySelector('[role="alert"]')?.textContent).toMatch(
        /检查失败|Check failed/,
      ),
    );
    document.querySelector<HTMLButtonElement>('[data-slot="popover-content"] button')!.click();
    await vi.waitFor(() => expect(updateState).toHaveBeenCalledTimes(2));
    expect(downloadUpdate).not.toHaveBeenCalled();
    expect(trigger()).toBeNull();
  } finally {
    dispose();
  }
});

test("the update popover folds install diagnostics without replaying installation", async () => {
  const updateState = vi.fn().mockResolvedValue({
    enabled: true,
    status: "error",
    version: "2.0",
    diagnosticCode: "UPDATE_STOP_UNKNOWN",
    detail: "private stack",
  });
  const downloadUpdate = vi.fn();
  const { host, dispose } = render(
    <UpdateIndicator services={{ updateState, onUpdate: () => vi.fn(), downloadUpdate }} />,
  );
  const panel = () => document.querySelector('[data-slot="popover-content"]');
  try {
    const trigger = () =>
      host.querySelector<HTMLButtonElement>('[data-testid="areal-update-trigger"]');
    await vi.waitFor(() => expect(trigger()).toBeTruthy());
    trigger()!.click();
    const details = () => panel()?.querySelector<HTMLButtonElement>('[aria-expanded="false"]');
    await vi.waitFor(() => expect(details()).toBeTruthy());
    expect(panel()?.querySelector('[data-testid="areal-update-download"]')).toBeNull();
    details()!.click();
    await vi.waitFor(() => expect(panel()?.textContent).toContain("UPDATE_STOP_UNKNOWN"));
    expect(panel()?.textContent).not.toContain("private");
    expect(downloadUpdate).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

test("update download ring centers percentage across all values and handles ready/error states cleanly", async () => {
  let pushState!: (next: import("../services.js").UpdateState) => void;
  const updateState = vi.fn().mockResolvedValue({
    enabled: true,
    status: "downloading",
    version: "0.1.37",
    percent: 10,
  });
  const onUpdate = (listener: (next: import("../services.js").UpdateState) => void) => {
    pushState = listener;
    return () => {};
  };
  const { host, dispose } = render(
    <UpdateIndicator services={{ updateState, onUpdate, downloadUpdate: vi.fn() }} />,
  );
  const trigger = () =>
    host.querySelector<HTMLButtonElement>('[data-testid="areal-update-trigger"]');
  try {
    await vi.waitFor(() => expect(trigger()).toBeTruthy());

    for (const [themeDark, uiFontSize] of [
      [false, "14px"],
      [true, "14px"],
      [true, "18px"],
    ] as const) {
      document.documentElement.classList.toggle("dark", themeDark);
      document.documentElement.style.setProperty("--ui-font-size", uiFontSize);

      for (const pct of [0, 1, 10, 58, 99, 100]) {
        pushState({
          enabled: true,
          status: "downloading",
          version: "0.1.37",
          percent: pct,
        });
        await vi.waitFor(() => expect(trigger()?.textContent?.trim()).toBe(`${pct}%`));

        const button = trigger()!;
        const ring = button.querySelector<SVGSVGElement>("svg.areal-update-ring")!;
        const track = ring.querySelector<SVGCircleElement>(".areal-update-ring-track")!;
        const value = ring.querySelector<SVGCircleElement>(".areal-update-ring-value")!;
        const label = button.querySelector<HTMLElement>('[data-testid="areal-update-percent"]')!;
        expect(ring).toBeTruthy();
        expect(label).toBeTruthy();

        const buttonRect = button.getBoundingClientRect();
        const ringRect = ring.getBoundingClientRect();
        const labelRect = label.getBoundingClientRect();

        // 圆环不得超出按钮边界，且百分比文字中心与圆环中心偏差 <= 1px
        expect(ringRect.width).toBeLessThanOrEqual(buttonRect.width + 0.5);
        expect(ringRect.height).toBeLessThanOrEqual(buttonRect.height + 0.5);
        const ringCenterX = ringRect.left + ringRect.width / 2;
        const ringCenterY = ringRect.top + ringRect.height / 2;
        const textCenterX = labelRect.left + labelRect.width / 2;
        const textCenterY = labelRect.top + labelRect.height / 2;
        expect(
          Math.abs(textCenterX - ringCenterX),
          `theme=${themeDark ? "dark" : "light"} font=${uiFontSize} pct=${pct}% X delta`,
        ).toBeLessThanOrEqual(1);
        expect(
          Math.abs(textCenterY - ringCenterY),
          `theme=${themeDark ? "dark" : "light"} font=${uiFontSize} pct=${pct}% Y delta`,
        ).toBeLessThanOrEqual(1);

        // 文字宽度必须严格留在圆环内径之内，避免与描边碰撞（尤其 100% 与大字号）
        const r = Number(track.getAttribute("r"));
        const strokeWidth = parseFloat(getComputedStyle(ring).strokeWidth) || 2;
        const innerDiameter = (((r - strokeWidth / 2) * 2) / 36) * ringRect.width;
        expect(
          labelRect.width,
          `theme=${themeDark ? "dark" : "light"} font=${uiFontSize} pct=${pct}% width vs inner=${innerDiameter.toFixed(1)}`,
        ).toBeLessThanOrEqual(innerDiameter - 2);
        expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth + 0.5);

        expect(value.getAttribute("stroke-dashoffset")).toBe(String(100 - pct));
        if (pct === 0) {
          expect(value.getAttribute("data-empty")).toBe("true");
        } else {
          expect(value.getAttribute("data-empty")).toBeNull();
        }
        expect(button.getAttribute("aria-label")).toContain("0.1.37");
        expect(button.getAttribute("aria-label")).toContain(`${pct}%`);
      }
    }

    // 不定进度下载、已就绪（downloaded）与错误状态均无溢出且图标居中
    for (const next of [
      { enabled: true, status: "downloading" as const, version: "0.1.37", percent: null },
      { enabled: true, status: "ready" as const, version: "0.1.37", downloaded: "0.1.37" },
      { enabled: true, status: "available" as const, version: "0.1.37" },
      { enabled: true, status: "error" as const, version: "0.1.37" },
    ]) {
      pushState(next);
      await vi.waitFor(() => {
        const button = trigger();
        expect(button?.getAttribute("data-state")).toBe(next.status);
        expect(button?.querySelector("svg:not(.areal-update-ring)")).toBeTruthy();
      });
      const button = trigger()!;
      const icon = button.querySelector<SVGSVGElement>("svg:not(.areal-update-ring)")!;
      const buttonRect = button.getBoundingClientRect();
      const iconRect = icon.getBoundingClientRect();
      expect(
        Math.abs(iconRect.left + iconRect.width / 2 - (buttonRect.left + buttonRect.width / 2)),
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs(iconRect.top + iconRect.height / 2 - (buttonRect.top + buttonRect.height / 2)),
      ).toBeLessThanOrEqual(1);
      if (next.status === "downloading") {
        expect(
          button.querySelector("svg.areal-update-ring")?.getAttribute("data-indeterminate"),
        ).toBe("true");
      } else {
        expect(button.querySelector("svg.areal-update-ring")).toBeNull();
      }
    }
  } finally {
    document.documentElement.classList.remove("dark");
    document.documentElement.style.removeProperty("--ui-font-size");
    dispose();
  }
});

test("reopening a market shares its in-flight failure and a different project syncs independently", async () => {
  let rejectSync!: (cause: Error) => void;
  const pending = new Promise<void>((_, reject) => {
    rejectSync = reject;
  });
  const api = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ revision: 3 });
  const reads = { catalog: { revision: 3, data: [] }, allConnections: [] };
  function Catalog({ active, projectId = "p" }: { active: boolean; projectId?: string }) {
    const { syncError } = usePluginCatalog({
      session: {
        navigation: { listRoute: { kind: "market", audience: "public" }, query: "" },
        host: { projectId, api },
        reads,
      },
      operations: {},
      panelActive: active,
    } as unknown as Parameters<typeof usePluginCatalog>[0]);
    return <span data-active={String(active)}>{syncError}</span>;
  }
  const { host, show, dispose } = render(<Catalog active />);
  try {
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    show(<Catalog active={false} />);
    await vi.waitFor(() => expect(host.querySelector('[data-active="false"]')).toBeTruthy());
    show(<Catalog active />);
    await vi.waitFor(() => expect(host.querySelector('[data-active="true"]')).toBeTruthy());
    rejectSync(new Error("sync failed"));
    await vi.waitFor(() => expect(host.textContent).toMatch(/操作没有完成|didn't work/));
    expect(api).toHaveBeenCalledTimes(1);
    show(<Catalog active projectId="next" />);
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(2));
    expect(host.textContent).toBe("");
  } finally {
    dispose();
  }
});

test("missing direct URLs preserve an active relay invitation until the address changes", async () => {
  const status = { enabled: true, connected: true };
  const action = vi
    .fn()
    .mockResolvedValueOnce(status)
    .mockResolvedValueOnce({
      payload: "https://example.com/#test",
      qr: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E",
      expiresAt: Date.now() + 60000,
    })
    .mockResolvedValue(status);
  const { host, show, dispose } = render(<MobileSettings action={action} projects={[]} />);
  const add = () => host.querySelector<HTMLButtonElement>(".remote-status button");
  const qr = () => document.querySelector(".remote-invitation img");
  try {
    await vi.waitFor(() => expect(add()?.textContent).toMatch(/添加设备|Add device/));
    add()!.click();
    await vi.waitFor(() => expect(qr()).toBeTruthy());
    expect(action.mock.calls[1][1]).toEqual({ operation: "pair", transport: "relay" });
    show(
      <MobileSettings
        action={vi.fn().mockResolvedValue({ ...status, connected: false })}
        projects={[]}
      />,
    );
    await vi.waitFor(() => expect(add()?.disabled).toBe(true));
    expect(qr()).toBeTruthy();
    show(
      <MobileSettings
        action={vi.fn().mockResolvedValue({ ...status, directUrl: "https://example.com" })}
        projects={[]}
      />,
    );
    await vi.waitFor(() => expect(qr()).toBeNull());
    expect(add()?.disabled).toBe(false);
  } finally {
    dispose();
  }
});

test("quit progress covers visible draft choices, excluding save and resuming after failure", async () => {
  let quit: ((report: (open: boolean) => void) => Promise<boolean>) | undefined;
  const services = {
    onQuitRequested(listener: NonNullable<typeof quit>) {
      quit = listener;
      return () => {
        quit = undefined;
      };
    },
  };
  let failSave!: (cause: Error) => void;
  const save = new Promise<void>((_, reject) => {
    failSave = reject;
  });
  const progress: boolean[] = [];
  function Editor() {
    useDraftBlocker({
      label: "Settings",
      dirty: true,
      busy: false,
      save: () => save,
      discard: vi.fn(),
    });
    useGuardedQuit(services);
    return null;
  }
  const { dispose } = render(<Editor />);
  const button = (pattern: RegExp) =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
      (item) => pattern.test(item.textContent ?? ""),
    );
  try {
    await vi.waitFor(() => expect(quit).toBeDefined());
    const result = quit!((open) => progress.push(open));
    await vi.waitFor(() => expect(progress).toEqual([true]));
    button(/保存并退出|Save and quit/)!.click();
    expect(progress).toEqual([true, false]);
    failSave(new Error("Save failed"));
    await vi.waitFor(() => expect(progress).toEqual([true, false, true]));
    await vi.waitFor(() => expect(button(/继续编辑|Keep editing/)?.disabled).toBe(false));
    button(/继续编辑|Keep editing/)!.click();
    expect(await result).toBe(false);
    expect(progress).toEqual([true, false, true, false]);
  } finally {
    dispose();
  }
});
