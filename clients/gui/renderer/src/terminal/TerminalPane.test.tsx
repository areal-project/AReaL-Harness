import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { hasPendingSubmission } from "../composerPending.js";
import { currentErrorText, currentTranslate } from "../errors/currentErrorText.js";
import type { Action } from "../services.js";
import { TerminalPane } from "./TerminalPane.js";
import type { TerminalSession } from "./TerminalSession.js";
import { createTerminalServices, terminalAttemptKey } from "./coreTerminalService.js";
import { sidePaneTerminalSessionRegistry as registry } from "./sidePaneTerminalSessionRegistry.js";
import {
  addTerminal,
  closeTerminal,
  terminalCanAttach,
  terminalOwner,
  terminalServices,
} from "./terminalWorkspace.js";

const effects = vi.hoisted(() => [] as Array<() => void | (() => void)>);
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  useEffect: (effect: () => void | (() => void)) => effects.push(effect),
}));
vi.mock("../i18n/IntlProvider.js", () => ({ useI18n: () => ({ t: currentTranslate }) }));
vi.mock("./TerminalSession.js", () => ({
  TerminalSession: ({ services, sessionId }: ComponentProps<typeof TerminalSession>) => {
    effects.push(() => {
      void services.terminalService.create({ clientId: sessionId, cols: 80, rows: 24 });
    });
    return <span>PTY</span>;
  },
}));

afterEach(() => {
  effects.length = 0;
  vi.unstubAllGlobals();
  registry.clearForTest();
});

function fixture(side: boolean) {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  });
  const project = {
    id: crypto.randomUUID(),
    root: "/test",
    core: { serviceGeneration: "g1" },
    scheduling: { suppressed: false },
    state: { hostState: "stopped", connected: false, threads: {} },
    pending: [] as { params: { threadId: string } }[],
  };
  const thread = { id: "thread" };
  const owner = terminalOwner(project.id, thread.id);
  const id = addTerminal(owner);
  const key = `${owner}:${id}:0`;
  const onError = vi.fn();
  let resolve!: (value: unknown) => void;
  const connect = new Promise<unknown>((done) => {
    resolve = done;
  });
  const action = vi.fn(async (name: string, params: Record<string, unknown>) => {
    if (name === "connect") return connect;
    if (params.operation === "processStart") return { id: "proc", shell: "sh", closed: true };
    return { accepted: true };
  });
  const render = (admitting = false) => {
    const html = renderToStaticMarkup(
      <TerminalPane
        project={project}
        thread={thread}
        terminalId={side ? id : undefined}
        action={action as Action}
        onError={onError}
        onLink={vi.fn()}
        submitting={admitting || hasPendingSubmission(project.pending, thread.id)}
      />,
    );
    for (const effect of effects.splice(0)) {
      const cleanup = effect();
      if (typeof cleanup === "function") cleanup();
    }
    return html;
  };
  const ready = async () => {
    project.state.connected = true;
    project.state.hostState = "ready";
    resolve({ projects: [project] });
    await connect;
    await Promise.resolve();
  };
  const close = () => closeTerminal(owner, id);
  const starts = () => action.mock.calls.filter(([, p]) => p.operation === "processStart");
  return { project, owner, id, key, store, action, render, ready, close, starts, onError };
}

for (const side of [true, false]) {
  const surface = side ? "side" : "bottom";
  it(`${surface}: closing during wake cancels the launch, including late readiness`, async () => {
    const f = fixture(side);
    expect(f.render()).toContain(currentTranslate("terminal.waking"));
    expect(f.render()).not.toContain(currentTranslate("terminal.waitSubmission"));
    expect(f.action).toHaveBeenCalledExactlyOnceWith("connect", {
      projectId: f.project.id,
      threadId: "thread",
    });
    expect(terminalCanAttach(f.owner, f.key)).toBe(true);
    await f.close();
    expect(terminalCanAttach(f.owner, f.key)).toBe(false);
    await f.ready();
    expect(f.render()).not.toContain("PTY");
    expect(JSON.parse(f.store.get(`areal-gui:terminals:${f.owner}`)!).ids).toEqual([]);
    expect(f.starts()).toHaveLength(0);
    expect(f.onError).not.toHaveBeenCalled();
  });
  it(`${surface}: one wake and one launch after the original connection settles`, async () => {
    const f = fixture(side);
    f.render();
    f.project.state.connected = true;
    expect(f.render()).not.toContain("PTY");
    await f.ready();
    await vi.waitFor(() => expect(f.render()).toContain("PTY"));
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
    expect(f.action.mock.calls.filter(([name]) => name === "connect")).toHaveLength(1);
  });
  it(`${surface}: ignores another thread, waits for this thread and separates schedule pause`, async () => {
    const f = fixture(side);
    f.project.scheduling.suppressed = true;
    expect(f.render()).toContain(currentTranslate("terminal.waking"));
    expect(f.action).toHaveBeenCalledExactlyOnceWith("connect", {
      projectId: f.project.id,
      threadId: "thread",
    });
    // 调度保持暂停，已就绪项目仍可使用终端。
    f.project.state.hostState = "unavailable";
    expect(f.render()).toContain(currentTranslate("terminal.projectUnavailable"));
    await f.ready();
    expect(f.render(true)).toContain(currentTranslate("terminal.waitSubmission"));
    f.project.pending = [{ params: { threadId: "thread" } }];
    expect(f.render()).toContain(currentTranslate("terminal.waitSubmission"));
    expect(f.action).toHaveBeenCalledOnce();
    expect(f.starts()).toHaveLength(0);
    f.project.pending = [{ params: { threadId: "other" } }];
    expect(f.render()).toContain("PTY");
    await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  });
}
it("does not start on a successor generation", async () => {
  const f = fixture(true);
  f.render();
  await f.ready();
  await vi.waitFor(() => expect(f.action).toHaveBeenCalledOnce());
  f.project.core.serviceGeneration = "g2";
  expect(f.render()).toContain(currentTranslate("terminal.projectUnavailable"));
  await f.close();
  expect(f.starts()).toHaveLength(0);
});

it("keeps a real creation placeholder, then keeps an unknown request across reload", async () => {
  const f = fixture(true);
  let reject!: (reason: Error) => void;
  const lost = new Promise<never>((_, fail) => {
    reject = fail;
  });
  const action = vi.fn(() => lost);
  const service = terminalServices(
    action as Action,
    f.project.id,
    "thread",
    f.onError,
  ).terminalService;
  const params = { clientId: f.key, cols: 80, rows: 24 };
  registry.register(f.key, {
    key: f.key,
    creating: true,
    terminalId: "",
    dispose: vi.fn(),
    hostEl: { remove: vi.fn() },
  } as unknown as Parameters<typeof registry.register>[1]);
  const pending = service.create(params);
  await expect(f.close()).rejects.toThrow(currentTranslate("terminal.creating"));
  reject(Object.assign(new Error("lost"), { submissionUnknown: true }));
  await expect(pending).rejects.toThrow("lost");
  registry.release(f.key);
  await expect(f.close()).rejects.toThrow(currentTranslate("terminal.closeUnknown"));
  const saved = JSON.parse(f.store.get(terminalAttemptKey(f.owner, f.key))!);
  const lookup = vi.fn(async () => ({
    confirmed: true,
    result: { id: "original", shell: "sh", closed: true },
  }));
  const reloaded = createTerminalServices(
    lookup as unknown as Action,
    f.project.id,
    "thread",
    f.onError,
    localStorage,
  ).terminalService;
  expect(reloaded.creationFailure(f.key)?.unknown).toBe(true);
  await expect(reloaded.create(params)).rejects.toMatchObject({ submissionUnknown: true });
  expect(lookup).not.toHaveBeenCalled();
  expect(await reloaded.recover(f.key)).toBe(true);
  expect((await reloaded.create(params)).id).toBe("original");
  expect(lookup).toHaveBeenCalledExactlyOnceWith(
    "manage",
    expect.objectContaining({ operation: "processSubmission", requestId: saved.requestId }),
  );
  expect(action).toHaveBeenCalledOnce();
});

it("retains the original terminal lookup advice and unknown identity on a missing receipt", async () => {
  const f = fixture(true);
  const requestId = crypto.randomUUID();
  f.store.set(
    terminalAttemptKey(f.owner, f.key),
    JSON.stringify({ state: "confirmed", requestId }),
  );
  const lookup = vi.fn(async () => ({ confirmed: false }));
  const service = createTerminalServices(
    lookup as unknown as Action,
    f.project.id,
    "thread",
    f.onError,
    localStorage,
  ).terminalService;
  const error = await service
    .create({ clientId: f.key, cols: 80, rows: 24 })
    .catch((cause) => cause);
  expect(error).toMatchObject({ submissionUnknown: true, requestId });
  expect(currentErrorText(error)).toBe("尚未找到原终端，请查看创建结果。");
  expect(lookup).toHaveBeenCalledTimes(1);
});
