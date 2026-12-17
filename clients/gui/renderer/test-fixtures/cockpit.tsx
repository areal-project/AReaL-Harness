import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { RuntimeRequest } from "@areal/client";
import type { BrowserErrorCode } from "@areal/client/protocol";
import { ApplicationIntlProvider } from "../src/i18n/IntlProvider";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { HostBrowserPanel } from "../src/HostBrowserPanel";
import { RuntimePanel } from "../src/host-browser/RuntimePanel";
import { useBrowserLaunch } from "../src/host-browser/useBrowserLaunch";
import type { BrowserWorkspaceRequest } from "../src/app-shell/useBrowserWorkspace";
import { Messages } from "../src/Messages";
import type { VirtualTranscriptHandle } from "../src/messages/transcriptHandle";
import type { PlatformServices, PreviewRequest, Snapshot } from "../src/services";
import { setApplicationPreferences } from "../src/settings/applicationPreferences";
import { App } from "../src/App";
import { STRESS_LABELS } from "../../scripts/support/dirty-env-fixtures.mjs";
import "../src/styles.css";
import "../src/workbench.css";

const params = new URLSearchParams(location.search);
const recipe = params.get("case");
const mutation = params.has("mutation");
const root = document.getElementById("root")!;
const evidence = root.dataset;
let release!: () => void;
const held = new Promise<void>((resolve) => {
  release = resolve;
});
const owner = (id: string) => ({ projectId: "project-" + id, threadId: "thread-" + id });
const noop = () => {};
const unexpected = async () => {
  throw Error("unexpected fixture request");
};

function turn(id: string, size: number) {
  return {
    id,
    status: "completed",
    items: [
      {
        type: "agentMessage",
        id: "reply-" + id,
        phase: "final_answer",
        text: "Message " + id + " " + "reading ".repeat(size),
      },
    ],
  };
}

function Transcript({
  id,
  count = 1,
  size = 12,
  anchor = 0,
}: {
  id: string;
  count?: number;
  size?: number;
  anchor?: number;
}) {
  const handle = useRef<VirtualTranscriptHandle>(null);
  const [appended, append] = useState(false);
  const target = id + "-" + anchor;
  const initial = useMemo(
    () => Array.from({ length: count }, (_, index) => turn(id + "-" + index, size)),
    [count, id, size],
  );
  const turns = useMemo(() => {
    if (!appended) return initial;
    const next = [...initial, turn(id + "-" + count, size)];
    return mutation ? next.filter((item) => item.id !== target) : next;
  }, [appended, initial, count, id, size, target]);
  const { projectId, threadId } = owner(id);
  useLayoutEffect(() => {
    const snapshot = handle.current?.getResidentPageSnapshot?.();
    evidence.owner = snapshot?.owner;
    evidence.resident = String(snapshot?.residentTurnIds.length);
    evidence.tail = snapshot?.residentTurnIds.at(-1);
  }, [turns]);
  return (
    <main style={{ display: "flex", flexDirection: "column", height: "100vh", width: 420 }}>
      {count > 1 && (
        <div>
          <button
            onClick={async () => {
              evidence.located = await handle.current?.scrollToTurn(target, { align: "center" });
            }}
          >
            Locate
          </button>
          <button id="append" onClick={() => append(true)}>
            Append
          </button>
        </div>
      )}
      <Messages
        readOnly
        project={{ id: projectId, state: { connected: true, interactions: {} } }}
        thread={{ id: threadId, turns, status: "idle" }}
        action={unexpected}
        dark={false}
        onLink={noop}
        onFile={noop}
        onReview={noop}
        readTurnReview={unexpected}
        transcriptHandleRef={handle}
      />
    </main>
  );
}

function pageState(id: string) {
  const pageId = "page-" + id;
  return {
    phase: "ready",
    browser: { pageId, control: "human" },
    workspace: { selectedPageId: pageId, workspaceId: "workspace-" + id },
    url: id === "retry" ? "about:blank" : "https://" + id.toLowerCase() + ".invalid/",
  };
}

let refresh: (() => void) | undefined;
let stale = false;
const services: PlatformServices = {
  snapshot: unexpected,
  command: unexpected,
  chooseProject: unexpected,
  onState: () => noop,
  theme: async () => ({ dark: false, id: "light" }),
  onTheme: () => noop,
  onPreviewEvent(listener) {
    refresh = () => listener({});
    return () => {
      refresh = undefined;
    };
  },
  async preview(request: PreviewRequest) {
    if (request.operation === "hide") return {};
    if (request.operation === "state" && stale) {
      evidence.overwrite = "A";
      return pageState("A");
    }
    if (request.operation !== "show") return unexpected();
    const { projectId, threadId, pageId } = request;
    const id = pageId?.slice(5);
    if (!id || projectId !== owner(id).projectId || threadId !== owner(id).threadId)
      return unexpected();
    evidence.shows = (evidence.shows ?? "") + id;
    if (id === "A") {
      await held;
      evidence.late = id;
      // 负对照将旧快照投递给当前订阅，模拟失去归属校验后的覆盖。
      if (mutation) {
        stale = true;
        refresh?.();
      }
    }
    return pageState(id);
  },
};

function SplitPanel() {
  const [id, select] = useState("A");
  return (
    <div style={{ display: "flex" }}>
      <Transcript id={id} />
      <aside style={{ width: 420, height: "100vh", display: "flex", flexDirection: "column" }}>
        <button id="switch" onClick={() => select("B")}>
          Switch
        </button>
        <button id="release" onClick={release}>
          Release
        </button>
        <HostBrowserPanel services={services} {...owner(id)} pageId={"page-" + id} fullAddress />
      </aside>
    </div>
  );
}

const runtime: RuntimeRequest = async () => ({
  phase: "ready",
  bytes: 0,
  received: 0,
  expandedBytes: 0,
  restartRequired: false,
  canManage: false,
  schedulePreflight: false,
  installedVersions: [],
});
async function open(input: BrowserWorkspaceRequest) {
  if (input.operation === "state") {
    evidence.reads = String(Number(evidence.reads ?? 0) + 1);
    return {};
  }
  if (input.operation !== "newPage") return unexpected();
  evidence.opens = String(Number(evidence.opens ?? 0) + 1);
  if (evidence.opens === "1") {
    await held;
    const code: BrowserErrorCode = "PROVIDER_LOST";
    evidence.failure = code;
    throw Object.assign(Error(code), { code });
  }
  return pageState("retry");
}

function FailedPage() {
  const { projectId, threadId } = owner("retry");
  const [page, select] = useState("");
  const launch = useBrowserLaunch(projectId, threadId, "generation", !page, open, select);
  async function ready() {
    try {
      await launch.ready();
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "PROVIDER_LOST"))
        throw error;
      evidence.swallowed = error.code;
    }
  }
  useLayoutEffect(() => {
    launch.queue(true);
  }, []);
  return (
    <main style={{ position: "relative", width: 640, height: 640 }}>
      <button onClick={release}>Release</button>
      {page ? (
        <HostBrowserPanel
          services={services}
          projectId={projectId}
          threadId={threadId}
          pageId={page}
        />
      ) : (
        <RuntimePanel
          projectId={projectId}
          threadId={threadId}
          request={runtime}
          launch={mutation ? { ...launch, ready } : launch}
        />
      )}
    </main>
  );
}

function makeShellServices(dark: boolean): PlatformServices {
  const { projectId, threadId } = owner("0");
  const thread = {
    id: threadId,
    name: "工作区 Workspace",
    status: "idle",
    createdAt: 1,
    updatedAt: 1,
    turns: Array.from({ length: 4 }, (_, index) => turn("工作区-" + index, 4)),
  };
  const snapshot: Snapshot = {
    revision: 1,
    connection: { state: "ready" },
    projects: [
      {
        id: projectId,
        root: "/fixture/project-0",
        state: { connected: true, threads: { [threadId]: thread }, queues: {}, interactions: {} },
        summariesLoaded: true,
        summaries: [thread],
        pending: [],
        core: {
          binary: "fixture",
          apiVersion: null,
          runtimeEpoch: null,
          runtimeAvailable: true,
          instanceId: "fixture",
          connectionGeneration: 1,
          features: { permissionPresets: true },
        },
        configurations: {
          [threadId]: {
            revision: 1,
            model: evidence.noModel ? undefined : { providerId: "fixture", modelId: "long" },
            options: { permissionPreset: "autoReview" },
            permissions: { reviewer: "model" },
            parameters: { reasoningEffort: "high" },
          },
        },
        outcomes: {},
        models: evidence.noModel
          ? []
          : [
              {
                providerId: "fixture",
                modelId: "long",
                providerRevision: 1,
                available: true,
                isDefault: true,
                displayName: "Extended Reasoning Model for Workspace 2026-12",
              },
            ],
        profiles: [],
      },
    ],
    library: {
      projects: {},
      threads: {},
      projectOrder: [projectId],
      sections: [],
      sidebarRevision: 1,
      sidebarThreadOrder: [],
      settings: {},
    },
  };
  localStorage.setItem("areal-gui:project", projectId);
  localStorage.setItem("areal-gui:thread:" + projectId, threadId);
  localStorage.setItem("areal-gui:sidebar-width", "240");
  localStorage.setItem("areal-gui:side-width", "50");

  const files = [STRESS_LABELS["file:a"], STRESS_LABELS["terminal:b"] + ".ts"];
  let pages = ["a", "b", "c"].map((pageId) => ({
    pageId,
    title: pageId === "a" ? STRESS_LABELS["browser:a"] : "Documentation",
    url: "https://" + pageId + ".invalid/",
    resource: "active",
  }));
  delete evidence.released;
  delete evidence.selected;
  let selectedPageId = "b";
  let sequence = 1;
  let frame: Parameters<NonNullable<PlatformServices["browserFrames"]>>[0] | undefined;
  let subscription = "";
  let generation = 1;
  evidence.lifecycle = "";
  async function deliver() {
    if (!frame || subscription !== selectedPageId) return;
    const bitmap = await createImageBitmap(new ImageData(100 + generation, 60));
    frame(bitmap);
    bitmap.close();
  }
  if (mutation) {
    const style = document.createElement("style");
    const strip = '[data-slot="tabs-list"][data-variant="strip"]';
    style.textContent = `${strip} { scrollbar-width: auto !important; border-radius: var(--radius-overlay) !important; }
      ${strip}::-webkit-scrollbar { display: block !important; height: 15px !important; }`;
    document.head.append(style);
  }
  return {
    snapshot: async () => snapshot,
    onState: () => noop,
    theme: async () => ({ id: dark ? "dark" : "light", dark }),
    onTheme: () => noop,
    chooseProject: async () => null,
    browserFrames(listener) {
      frame = listener;
      return () => {
        frame = undefined;
      };
    },
    onPreviewEvent: () => noop,
    async preview(request) {
      if (request.operation === "hide") {
        evidence.lifecycle += " hide:" + request.pageId;
        subscription = "";
      }
      if (request.operation === "show") {
        evidence.lifecycle += " show:" + request.pageId;
        if (request.pageId !== selectedPageId) throw Error("Stale browser page");
        subscription = selectedPageId;
        await deliver();
      }
      if (request.operation === "release") {
        evidence.released = request.pageId;
        pages = pages.filter((page) => page.pageId !== request.pageId);
        if (selectedPageId === request.pageId) selectedPageId = pages[0]?.pageId ?? "";
        sequence++;
      }
      if (request.operation === "selectPage") {
        if (evidence.hold) {
          evidence.pending = request.pageId;
          await new Promise<void>((resolve) =>
            root.addEventListener("ack", () => resolve(), { once: true }),
          );
          delete evidence.pending;
        }
        evidence.lifecycle += " ack:" + request.pageId;
        evidence.selected = request.pageId;
        selectedPageId = request.pageId;
        sequence++;
      }
      const selected = pages.find((page) => page.pageId === selectedPageId);
      if (selected && (request.operation === "navigate" || request.operation === "reload")) {
        generation++;
        sequence++;
        if (request.operation === "navigate") {
          selected.url = request.url;
          selected.title = "Next page";
        }
        if (subscription !== selectedPageId) selected.url = selected.title = "";
        await deliver();
      }
      return {
        phase: "ready",
        documentGeneration: generation,
        url: selected?.url,
        browser: selected && { pageId: selectedPageId, control: "human" },
        workspace: { pages, workspaceId: "fixture", selectedPageId, sequence },
      };
    },
    async command(name, input) {
      if (name === "recovery")
        return { ok: false, error: { code: "CAPABILITY_UNAVAILABLE", message: "No upgrade" } };
      if (name === "manage" && "operation" in input && input.operation === "context")
        return {
          ok: true,
          value: {
            threadId,
            budget: null,
            view: "historyProjectionForNextRequest",
            systemInstructionsIncluded: true,
            instructionSnapshot: null,
            checkpoint: null,
            offset: 0,
            nextOffset: null,
            data: [],
            contextUsage: {
              kind: "ready",
              basis: {
                provider: "fixture",
                model: "long",
                configurationRevision: 1,
                defaultModelRevision: null,
                turnId: null,
              },
              scope: { kind: "recordedHistory" },
              budget: {
                windowTokens: 100000,
                inputLimitTokens: 90000,
                outputReserveTokens: 10000,
                windowSource: "model",
              },
              estimate: {
                tokens: 42000,
                parts: [{ kind: "conversation", name: "对话", estimatedTokens: 42000 }],
              },
            },
            sessionUsage: {
              usage: null,
              generation: {
                outputTokens: 0,
                durationMs: 0,
                measuredRequests: 0,
                unmeasuredRequests: 0,
                usageRequests: 0,
                missingUsageRequests: 0,
              },
              knownTurns: 0,
              unknownTurns: 0,
              partialTurns: 0,
              scope: "ownTurns",
            },
          },
        };
      if (name === "workspace" && "operation" in input) {
        if (input.operation === "list")
          return {
            ok: true,
            value: {
              path: "",
              total: files.length,
              entries: files.map((name) => ({ name, dir: false, size: 23, hidden: false })),
              truncated: false,
            },
          };
        if (input.operation === "read" && "path" in input)
          return {
            ok: true,
            value: { text: "export const value = 1;", revision: "1", path: input.path },
          };
        if (input.operation === "status")
          return { ok: true, value: { available: false, entries: [] } };
        if (input.operation === "info")
          return {
            ok: true,
            value: { git: false, directory: "/fixture/project-0", root: "/fixture/project-0" },
          };
        if (input.operation === "review" || input.operation === "turnReview")
          return {
            ok: true,
            value: {
              root: "/fixture/project-0",
              head: "",
              base: "",
              diff: "",
              scope: "task",
              token: "fixture",
              files: [],
            },
          };
      }
      if (name === "open" || name === "connect" || name === "library")
        return { ok: true, value: snapshot };
      if (name === "tasks")
        return { ok: true, value: { ...input, data: [], owners: [], errors: [], hasMore: false } };
      if (name === "serviceStatus")
        return { ok: true, value: { connected: true, projects: [], starting: 0 } };
      if (name === "trajectory")
        return { ok: true, value: { enabled: false, state: "disabled", queue: {}, records: [] } };
      return { ok: true, value: { data: [] } };
    },
  };
}

function ShellSidePane() {
  // 每组重建投影和面板状态，避免复用已关闭的标签或上一轮拖动后的宽度。
  const [shellServices, setSample] = useState<PlatformServices | undefined>(() =>
    makeShellServices(false),
  );
  useLayoutEffect(() => {
    function syncContentSize() {
      setApplicationPreferences({
        contentSize: Number(localStorage.getItem("areal-gui:font-size") ?? 14),
      });
    }
    syncContentSize();
    function reset() {
      syncContentSize();
      setSample(evidence.theme ? makeShellServices(evidence.theme === "dark") : undefined);
    }
    root.addEventListener("reset-shell", reset);
    evidence.shellReady = "true";
    return () => root.removeEventListener("reset-shell", reset);
  }, []);
  return shellServices ? <App services={shellServices} /> : null;
}

function Recipe() {
  if (recipe === "shell-side-pane") return <ShellSidePane />;
  if (recipe === "split-panel") return <SplitPanel />;
  if (recipe === "failed-page") return <FailedPage />;
  const count = Number(params.get("count"));
  const anchor = Number(params.get("anchor"));
  const size = Number(params.get("size"));
  if (
    recipe !== "long-history" ||
    !Number.isInteger(count) ||
    count < 512 ||
    count > 4096 ||
    !Number.isInteger(anchor) ||
    anchor < 1 ||
    anchor >= count - 1 ||
    !Number.isInteger(size) ||
    size < 1 ||
    size > 64
  )
    throw Error("invalid history");
  return <Transcript id="H" count={count} size={size} anchor={anchor} />;
}

createRoot(root).render(
  <ApplicationIntlProvider>
    <TooltipProvider>
      <Recipe />
    </TooltipProvider>
  </ApplicationIntlProvider>,
);
