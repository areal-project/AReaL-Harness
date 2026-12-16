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
import type { PlatformServices, PreviewRequest } from "../src/services";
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

function Recipe() {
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
