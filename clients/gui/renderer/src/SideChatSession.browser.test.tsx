import "@areal/harness-ui/surfaces.css";
import "./workspace.layout.css";
import type {} from "@vitest/browser-playwright";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { useLayoutEffect, useState, type ComponentProps } from "react";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { Composer, attachmentDrafts } from "./Composer.js";
import {
  addConversationSelection,
  conversationSelectionScope,
} from "./conversationSelectionReference.js";
import { ApplicationIntlProvider } from "./i18n/IntlProvider.js";
import { useSideConversations } from "./state/useSideConversations.js";
import { useWorkspacePanels } from "./state/useWorkspacePanels.js";
import { WorkspacePanels } from "./views/WorkspacePanels.js";
import type { Action, Data, PlatformServices, Snapshot } from "./services.js";

function deferred() {
  let resolve!: (value: Data) => void, reject!: (error: Error) => void;
  const promise = new Promise<Data>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { resolve, reject, promise };
}

async function mount(theme = "light") {
  await page.viewport(1280, 720);
  const host = document.createElement("div");
  host.style.cssText =
    "display:flex;height:100vh;background:var(--color-background);color:var(--color-foreground)";
  document.documentElement.classList.add(theme);
  document.documentElement.dataset.theme = theme;
  document.body.style.margin = "0";
  document.body.append(host);
  const root = createRoot(host);
  const projectId = crypto.randomUUID();
  const key = `areal-gui:draft:${projectId}:parent`;
  const create = deferred();
  const recover = deferred();
  const read = vi.fn(async () => {});
  const release = vi.fn();
  const watch = vi.fn(() => release);
  const calls: Data[] = [];
  const action = (async (name: string, args: Data) => {
    if (name === "side") {
      calls.push(args);
      if (args.operation === "create") return create.promise;
      if (args.operation === "recover") return recover.promise;
      return { cleanupConfirmed: true };
    }
    return {};
  }) as Action;
  const services = {
    action,
    preview: async () => ({}),
    reads: { watch, readWatched: read },
  } as unknown as PlatformServices;
  let publish!: (thread: Data) => void;
  let deliverReceipt!: () => void;
  let layout!: ReturnType<typeof useWorkspacePanels>["view"];
  function Harness() {
    const [outcomes, setOutcomes] = useState<Data>({});
    deliverReceipt = () =>
      setOutcomes({
        older: {
          accepted: true,
          status: "completed",
          sourceThreadId: "parent",
          threadId: "child",
          operation: {
            method: "areal/side/create",
            requestId: "older",
            target: { kind: "thread", threadId: "child" },
          },
        },
      });
    const [child, setChild] = useState<Data>();
    publish = setChild;
    const thread = { id: "parent", turns: [] };
    const model = { providerId: "test", modelId: "model" };
    const project: Data = {
      id: projectId,
      root: "/workspace",
      pending: [],
      outcomes,
      models: [{ ...model, available: true }],
      configurations: {
        parent: { model, revision: 1, options: { permissionPreset: "autoReview" } },
      },
      core: {
        serviceGeneration: "gen",
        features: { sideExecutableV2: true, ordinaryTurnSubmit: true },
      },
      state: {
        connected: true,
        threads: { parent: thread },
        watchedThreads: { child },
        queues: {},
        interactions: {},
      },
    };
    const snapshot = {
      projects: [project],
      connection: { state: "ready" },
      sideConnectionId: "conn",
    } as unknown as Snapshot;
    const panels = useWorkspacePanels();
    layout = panels.view;
    useLayoutEffect(
      () => panels.commitOwner(projectId + ":parent", []),
      [panels.view.panel, panels.view.panelTabs],
    );
    const side = useSideConversations(
      project,
      thread,
      "parent",
      snapshot,
      action,
      panels,
      false,
      false,
      () => {},
      () => {},
    );
    const props = {
      session: { project, thread, threadId: "parent", snapshot },
      workspacePanels: panels,
      side,
      documents: { dirtyFiles: {}, forgetClosed: vi.fn() },
      annotation: {},
      surfaces: {},
      browserWorkspace: { pages: [] },
      services,
      dark: theme === "dark",
      sidebar: true,
      hidePanel: panels.hidePanel,
      panelBody: () => null,
    } as unknown as ComponentProps<typeof WorkspacePanels>;
    return (
      <div
        className="work-area"
        data-workspace-view="split"
        style={{ display: "flex", flex: 1, minWidth: 0 }}
      >
        <div
          className="work-surface"
          style={{
            display: "flex",
            flex: 1,
            flexDirection: "column",
            justifyContent: "flex-end",
            minWidth: 0,
          }}
        >
          <Composer
            project={project}
            thread={thread}
            action={action}
            readAction={action}
            onPanel={() => {}}
            onNew={() => {}}
            onSide={side.submitSide}
            executionBlocked={false}
          />
        </div>
        <WorkspacePanels {...props} />
      </div>
    );
  }
  flushSync(() =>
    root.render(
      <ApplicationIntlProvider>
        <Harness />
      </ApplicationIntlProvider>,
    ),
  );
  const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
  const pane = () =>
    host.querySelector<HTMLElement>(".side-pane-retained-content:not(.hidden) .side-chat-pane");
  const input = find("chat-input");
  const shot = async (stage: string) => {
    if (import.meta.env.VITE_SIDE_CAPTURE)
      await page.screenshot({
        element: host,
        path: `../../test-results/side-session/${theme}-${stage}.png`,
      });
  };
  const paste = (value: string | File) => {
    const clipboardData = new DataTransfer();
    if (typeof value === "string") clipboardData.setData("text/plain", value);
    else clipboardData.items.add(value);
    input.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }),
    );
  };
  const frames: string[][] = [];
  const drafts: (string | null)[] = [];
  let raf = 0;
  function probe() {
    drafts.push(input.textContent);
    frames.push(
      Array.from(pane()?.querySelectorAll<HTMLElement>(".user-bubble") ?? [])
        .filter((el) => el.checkVisibility())
        .map((el) => el.innerText),
    );
    raf = requestAnimationFrame(probe);
  }
  input.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Enter" && !raf) raf = requestAnimationFrame(probe);
    },
    { capture: true },
  );
  onTestFinished(() => {
    cancelAnimationFrame(raf);
    root.unmount();
    host.remove();
    document.documentElement.classList.remove(theme);
    delete document.documentElement.dataset.theme;
  });
  await userEvent.click(input);
  return {
    key,
    deliverReceipt: () => deliverReceipt(),
    layout: () => layout,
    tabs: () => Array.from(host.querySelectorAll<HTMLElement>('[data-side-pane-tab-id^="side:"]')),
    create,
    recover,
    read,
    release,
    watch,
    calls,
    input,
    find,
    pane,
    frames,
    drafts,
    shot,
    paste,
    quote: () =>
      addConversationSelection(conversationSelectionScope(projectId, "parent"), {
        id: "q",
        sourceSessionId: "parent",
        sourceRowId: "r",
        contentType: "user",
        text: "Quote",
      }),
    live: (text: string) =>
      publish({
        id: "child",
        conversation: {
          kind: "side",
          policy: { kind: "sideExecutableV2" },
          origin: { sourceThreadId: "parent" },
        },
        turns: [
          {
            id: "turn",
            status: "completed",
            items: [
              { id: "user", type: "userMessage", content: [{ type: "text", text }] },
              { id: "reply", type: "agentMessage", text: "The check completed." },
            ],
          },
        ],
      }),
  };
}

test.each(["light", "dark"])(
  "keeps one visible echo from first paint through watch in %s",
  async (theme) => {
    const h = await mount(theme);
    if (theme === "dark") h.read.mockRejectedValueOnce(new Error("offline"));
    const prompt = "Review the deployment checklist";
    await userEvent.keyboard("/side " + prompt + "{Enter}");
    await vi.waitFor(() => expect(h.frames.length).toBeGreaterThan(0));
    expect(h.frames[0]).toEqual([prompt]);
    expect(h.drafts[0]).toBe("");
    expect(h.input.textContent).toBe("");
    expect(h.watch).not.toHaveBeenCalled();
    await h.shot("pending");
    h.create.resolve({ threadId: "child", turnId: "turn" });
    await vi.waitFor(() => expect(h.watch).toHaveBeenCalledTimes(1));
    expect(h.watch).toHaveBeenCalledWith(expect.objectContaining({ threadId: "child" }));
    if (theme === "dark") {
      await vi.waitFor(() => expect(h.pane()?.querySelector('[role="alert"]')).toBeTruthy());
      expect(h.pane()?.querySelector('.side-chat-echo [role="status"]')).toBeNull();
      await h.shot("read-error");
      await userEvent.click(h.pane()!.querySelector<HTMLElement>('[role="alert"] button')!);
      await vi.waitFor(() => expect(h.read).toHaveBeenCalledTimes(2));
      expect(h.release).toHaveBeenCalledTimes(1);
    }
    const before = h.frames.length;
    await vi.waitFor(() => expect(h.frames.length).toBeGreaterThan(before));
    h.live(prompt);
    await vi.waitFor(() => expect(h.pane()?.innerText).toContain("The check completed."));
    await h.shot("live");
    const end = h.frames.length;
    await vi.waitFor(() => expect(h.frames.length).toBeGreaterThan(end));
    for (const frame of h.frames) expect(frame).toEqual([prompt]);
    if (import.meta.env.VITE_SIDE_CAPTURE)
      console.log(
        "side-frames",
        JSON.stringify({
          theme,
          frames: h.frames.length,
          firstDraft: h.drafts[0],
          counts: h.frames.map((frame) => frame.length),
        }),
      );
    expect(h.calls).toHaveLength(1);
  },
);

test("consumes pasted text once and preserves B through creation and unknown recovery", async () => {
  const h = await mount();
  await userEvent.keyboard("/side summarize");
  const paste = "one\ntwo\nthree\nfour\nfive";
  h.paste(paste);
  await vi.waitFor(() => expect(attachmentDrafts.get(h.key)).toHaveLength(1));
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(h.input.textContent).toBe(""));
  expect(attachmentDrafts.get(h.key) ?? []).toEqual([]);
  expect(h.calls[0].firstInput.text).toBe("summarize\n\n" + paste);
  await userEvent.click(h.input);
  await userEvent.keyboard("/side B{Enter}");
  expect(h.input.textContent).toBe("/side B");
  h.create.reject(Object.assign(new Error("offline"), { submissionUnknown: true }));
  await vi.waitFor(() => expect(h.find("side-inspect")).toBeTruthy());
  await userEvent.click(h.input);
  await userEvent.keyboard("{Enter}");
  expect(h.input.textContent).toBe("/side B");
  expect(h.calls).toHaveLength(1);
  h.paste("six\nseven\neight\nnine\nten");
  await vi.waitFor(() => expect(attachmentDrafts.get(h.key)).toHaveLength(1));
  const laterPaste = attachmentDrafts.get(h.key);
  await userEvent.click(h.find("side-inspect"));
  expect(h.calls[1]).toMatchObject({ operation: "recover", requestId: h.calls[0].requestId });
  h.recover.resolve({ confirmed: true, threadId: "child" });
  await vi.waitFor(() => expect(h.watch).toHaveBeenCalledTimes(1));
  expect(h.input.textContent).toBe("/side B");
  expect(attachmentDrafts.get(h.key)).toEqual(laterPaste);
});

test("closing before confirmation closes the accepted child once without watching", async () => {
  const h = await mount();
  await userEvent.keyboard("/side Run checks{Enter}");
  await vi.waitFor(() => expect(h.find("side-chat-tab")).toBeTruthy());
  h.find("side-chat-tab").querySelector<HTMLElement>('[role="tab"]')!.focus();
  await userEvent.keyboard("{Delete}");
  await vi.waitFor(() => expect(h.pane()).toBeNull());
  h.create.resolve({ threadId: "child" });
  await vi.waitFor(() => expect(h.calls).toHaveLength(2));
  expect(h.calls[1]).toMatchObject({ operation: "close", threadId: "child" });
  expect(h.watch).not.toHaveBeenCalled();
  expect(h.pane()).toBeNull();
});

test.each(["file", "quote", "empty"])("restores only an empty main draft (%s)", async (mode) => {
  const h = await mount(mode === "quote" ? "dark" : "light");
  await userEvent.keyboard("/side Summarize the test plan{Enter}");
  h.create.reject(new Error("offline"));
  await vi.waitFor(() => expect(h.find("side-restore")).toBeTruthy());
  if (mode !== "empty") await h.shot("failed");
  if (mode === "file") {
    h.paste(new File(["note"], "notes.txt", { type: "text/plain" }));
    await vi.waitFor(() => expect(attachmentDrafts.get(h.key)).toHaveLength(1));
  }
  if (mode === "quote") h.quote();
  await userEvent.click(h.find("side-restore"));
  if (mode === "empty") {
    await vi.waitFor(() => expect(h.input.textContent).toBe("/side Summarize the test plan"));
    expect(h.pane()).toBeNull();
  } else {
    expect(h.input.textContent).toBe("");
    expect(h.find("side-restore-blocked")).toBeTruthy();
    expect(h.pane()?.innerText).toContain("Summarize the test plan");
  }
  expect(h.calls).toHaveLength(1);
});

test.each([
  ["", "inspect"],
  ["", "snapshot"],
  ["New question", "snapshot"],
  ["New question", "inspect"],
])("keeps both tab identities reachable for conflict '%s' via %s", async (prompt, route) => {
  const h = await mount();
  await userEvent.keyboard("/side" + (prompt ? " " + prompt : "") + "{Enter}");
  await vi.waitFor(() => expect(h.calls).toHaveLength(1));
  const pending = "side:pending:" + h.calls[0].requestId;
  h.create.resolve({ requestId: "older" });
  await vi.waitFor(() => expect(h.find("side-inspect")).toBeTruthy());
  expect(h.layout().panelTabs).toEqual([pending]);
  h.live("Earlier question");
  const blanks: number[] = [];
  let raf = 0;
  function sample() {
    if (!h.pane()?.innerText.trim()) blanks.push(performance.now());
    raf = requestAnimationFrame(sample);
  }
  sample();
  onTestFinished(() => cancelAnimationFrame(raf));
  if (route === "inspect") {
    await userEvent.click(h.find("side-inspect"));
    expect(h.calls[1]).toMatchObject({ operation: "recover", requestId: "older" });
    h.recover.resolve({ confirmed: true, requestId: "older", threadId: "child" });
  } else h.deliverReceipt();
  const expected = prompt ? [pending, "side:child"] : ["side:child"];
  await vi.waitFor(() => expect(h.layout().panelTabs).toEqual(expected));
  expect(h.tabs().map((tab) => tab.dataset.sidePaneTabId)).toEqual(expected);
  if (prompt && route === "snapshot") {
    expect(h.layout().panel).toBe(pending);
    expect(h.pane()?.innerText).toContain(prompt);
    await userEvent.click(h.tabs()[1].querySelector<HTMLElement>('[role="tab"]')!);
  }
  await vi.waitFor(() => expect(h.pane()?.innerText).toContain("Earlier question"));
  expect(h.layout().panel).toBe("side:child");
  expect(h.pane()?.querySelectorAll(".user-bubble")).toHaveLength(1);
  if (prompt) {
    await userEvent.click(h.tabs()[0].querySelector<HTMLElement>('[role="tab"]')!);
    await vi.waitFor(() => expect(h.find("side-restore")).toBeTruthy());
    expect(h.pane()?.innerText).toContain(prompt);
  }
  await new Promise(requestAnimationFrame);
  expect(blanks).toEqual([]);
  expect(h.calls).toHaveLength(route === "inspect" ? 2 : 1);
});
