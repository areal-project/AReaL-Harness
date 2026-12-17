import { ThreadFindBar } from "@areal/harness-ui/compositions";
import {
  Profiler,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { ReadTransport } from "@areal/client";
import { Messages } from "../src/Messages";
import { ApplicationIntlProvider } from "../src/i18n/IntlProvider";
import { setApplicationPreferences } from "../src/settings/applicationPreferences";
import { TooltipProvider } from "@areal/ui-web";
import { PlatformReadProvider } from "../src/PlatformReadContext";
import { createHostReadServices } from "../src/host-services";
import {
  applyThreadFindHighlights,
  clearThreadFindHighlights,
  createDomFallbackTranscriptHandle,
  getViewHighlightStats,
  registerTranscriptHandle,
  resolveFindMatchRange,
} from "../src/messages/threadFindHighlights";
import { indexThreadFindMatches, MAX_FIND_MATCHES } from "../src/messages/threadFindIndex";
import type { ThreadFindMatch, VirtualTranscriptHandle } from "../src/messages/transcriptHandle";
import { turnUiStateStore } from "../src/messages/turnUiStateStore";
import type { Action, CommandName, Data, Snapshot } from "../src/services";
import "../src/styles.css";
import "@areal/harness-ui/surfaces.css";

// --- 仅测试夹具使用的资源与渲染计数探针（必须在首次挂载 Messages 之前安装） ---

const resourceCounters = {
  blobCreated: 0,
  blobRevoked: 0,
  activeBlobUrls: new Set<string>(),
  resizeObserverCreated: 0,
  resizeObserverDisconnected: 0,
  liveResizeObservers: 0,
  observedTargets: 0,
};

const origCreateObjectURL = URL.createObjectURL.bind(URL);
const origRevokeObjectURL = URL.revokeObjectURL.bind(URL);
URL.createObjectURL = ((obj: Blob | MediaSource) => {
  const url = origCreateObjectURL(obj);
  resourceCounters.blobCreated += 1;
  resourceCounters.activeBlobUrls.add(url);
  return url;
}) as typeof URL.createObjectURL;
URL.revokeObjectURL = ((url: string) => {
  origRevokeObjectURL(url);
  resourceCounters.blobRevoked += 1;
  resourceCounters.activeBlobUrls.delete(url);
}) as typeof URL.revokeObjectURL;

const NativeResizeObserver = globalThis.ResizeObserver;
if (typeof NativeResizeObserver === "function") {
  class InstrumentedResizeObserver extends NativeResizeObserver {
    private readonly targets = new Set<Element>();
    private closed = false;

    constructor(callback: ResizeObserverCallback) {
      super(callback);
      resourceCounters.resizeObserverCreated += 1;
      resourceCounters.liveResizeObservers += 1;
    }

    override observe(target: Element, options?: ResizeObserverOptions): void {
      if (!this.targets.has(target)) {
        this.targets.add(target);
        resourceCounters.observedTargets += 1;
      }
      super.observe(target, options);
    }

    override unobserve(target: Element): void {
      if (this.targets.delete(target)) {
        resourceCounters.observedTargets = Math.max(0, resourceCounters.observedTargets - 1);
      }
      super.unobserve(target);
    }

    override disconnect(): void {
      if (!this.closed) {
        this.closed = true;
        resourceCounters.resizeObserverDisconnected += 1;
        resourceCounters.liveResizeObservers = Math.max(
          0,
          resourceCounters.liveResizeObservers - 1,
        );
      }
      if (this.targets.size > 0) {
        resourceCounters.observedTargets = Math.max(
          0,
          resourceCounters.observedTargets - this.targets.size,
        );
        this.targets.clear();
      }
      super.disconnect();
    }
  }
  globalThis.ResizeObserver = InstrumentedResizeObserver;
}

const renderMetrics = {
  parentCommits: 0,
  childCommits: 0,
  durationsMs: [] as number[],
};

let reviewReadCalls = 0;
let customActionHandler: Action | undefined;

const clientId = crypto.randomUUID();
const projectId = "reading-project";
const threadId = "reading-thread";
const query = new URLSearchParams(location.search);
const catalogMode = query.get("catalog");
const catalogCalls: number[] = [];
let releaseCatalog: (() => void) | undefined;
const writeCatalog: NonNullable<ReadTransport["write"]> = async (method, _params, context) => {
  if (method !== "project.models" || context?.projectId !== projectId)
    throw Error(`Unexpected fixture query ${method}`);
  catalogCalls.push(performance.now());
  if (catalogMode !== "no-fault") {
    if (catalogCalls.length === 1)
      throw Object.assign(Error("scheduleHostUnavailable"), { code: "scheduleHostUnavailable" });
    await new Promise<void>((resolve) => {
      releaseCatalog = resolve;
    });
  }
  return { models: [], features: { forkPreview: catalogMode !== "always-false" } };
};
const post = async (path: string, value: unknown) => {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-reading-client": clientId },
    body: JSON.stringify(value),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  return result;
};
const action = (async (name: CommandName, params?: unknown) => {
  if (customActionHandler) {
    return await customActionHandler(name, params as never);
  }
  if (name === "feedback") return { enabled: false, connected: false, opted_in: false };
  throw Error(`Fixture rejects ${name}`);
}) as Action;
const noop = () => {};
const readReview = async (turnId: string, itemId?: string) => {
  reviewReadCalls += 1;
  return {
    turnId,
    itemId,
    files: [
      {
        path: `src/review-${turnId}.ts`,
        status: "modified",
        additions: 2,
        deletions: 1,
        diff: `--- a/src/review-${turnId}.ts\n+++ b/src/review-${turnId}.ts\n@@ -1 +1,2 @@\n-old\n+new\n+line`,
      },
    ],
  };
};
type FixtureMetadata = { calls: number; revision: string };
const updates = new EventTarget();
let metadata: FixtureMetadata | undefined;
const services = createHostReadServices(undefined, {
  bootstrap: async () => {
    throw Error("Fixture uses the local test transport");
  },
  origin: location.origin,
  async transport({ signal, onEvent, onClose }) {
    const stream = new EventSource(`/__reading/events?clientId=${clientId}`);
    signal.addEventListener("abort", () => stream.close(), { once: true });
    await new Promise<void>((resolve, reject) => {
      stream.onopen = () => resolve();
      stream.onerror = () => reject(Error("Fixture event stream unavailable"));
    });
    stream.onmessage = (event) => onEvent(JSON.parse(event.data));
    stream.addEventListener("fixture", (event) => {
      if (!(event instanceof MessageEvent) || typeof event.data !== "string") return;
      metadata = JSON.parse(event.data);
      updates.dispatchEvent(new Event("fixture"));
    });
    stream.onerror = () => {
      stream.close();
      onClose();
    };
    return {
      identity: {
        hostId: "reading-host",
        ...(catalogMode ? { writeMethods: ["project.models"] } : {}),
        hostGeneration: "reading-host-generation",
        connectionId: clientId,
        gatewayGeneration: "reading-gateway",
      },
      transport: {
        ...(catalogMode ? { write: writeCatalog } : {}),
        close: () => stream.close(),
        request: (method, params) => post("/__reading/host", { method, params }),
      },
    };
  },
});
const history = services.reads!;
type ReadingTrace = {
  operation: "retain" | "ensureAnchor";
  viewId: string;
  revision: number;
  settled: boolean;
  result?: string;
};
const trace: ReadingTrace[] = [];
Object.assign(window, { readingTrace: trace });
const reads: typeof history = {
  ...history,
  async retain(viewId, revision, ...args) {
    const entry = { operation: "retain" as const, viewId, revision, settled: false };
    trace.push(entry);
    await history.retain(viewId, revision, ...args);
    entry.settled = true;
  },
  async ensureAnchor(viewId, revision, ...args) {
    const entry: ReadingTrace = { operation: "ensureAnchor", viewId, revision, settled: false };
    trace.push(entry);
    const result = await history.ensureAnchor(viewId, revision, ...args);
    entry.result = result;
    entry.settled = true;
    return result;
  },
};

type ResidentWindowSummary = {
  pages: string[];
  stalePages: string[];
  evictedPages: string[];
  totalTopologyPages: number;
  residentTurnIds: string[];
  mountedTurnIds: string[];
  pinnedTurnIds: string[];
  totalHeightPx: number;
  gaps: Array<{
    id: string;
    newestPageId?: string;
    cursor?: string;
    atTop?: boolean;
    disjoint?: boolean;
  }>;
};

/**
 * 仅用于测试核验 Option A 常驻分页边界：
 * 从当前常驻 thread.turns 与 restoringItems 精确区分实际常驻 pages 与 stalePages，
 * 不把已淘汰但仍保留在历史 pageTopology 中的页记录混作常驻页。
 */
function deriveResidentWindow(
  thread: Data | undefined,
  handle: VirtualTranscriptHandle | null,
): ResidentWindowSummary {
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  const residentTurnIds = turns.map((turn: Data) => String(turn?.id ?? "")).filter(Boolean);
  const displayHistory = thread?.displayHistory;
  const topology: Array<{ id?: string; items?: Array<{ itemId?: string; turnId?: string }> }> =
    Array.isArray(displayHistory?.pageTopology) ? displayHistory.pageTopology : [];
  const restoringSet = new Set<string>(
    Array.isArray(displayHistory?.restoringItems) ? displayHistory.restoringItems : [],
  );
  const residentItemIds = new Set<string>();
  for (const turn of turns) {
    for (const item of Array.isArray(turn?.items) ? turn.items : []) {
      if (!item || item.historyOmitted || item.type === "historyPageGap") continue;
      if (typeof item.id === "string" && item.id) residentItemIds.add(item.id);
    }
  }

  const snapshot = handle?.getResidentPageSnapshot?.();
  const pages: string[] = [];
  const stalePages: string[] = [];
  const evictedPages: string[] = [];

  if (snapshot?.residentPageIds || snapshot?.stalePageIds) {
    pages.push(...(snapshot.residentPageIds ?? []));
    stalePages.push(...(snapshot.stalePageIds ?? []));
    const active = new Set([...pages, ...stalePages]);
    for (const record of topology) {
      if (record.id && !active.has(record.id)) evictedPages.push(record.id);
    }
  } else {
    for (const record of topology) {
      const id = record.id;
      if (!id) continue;
      const items = Array.isArray(record.items) ? record.items : [];
      const isStale = items.some((entry) => entry.itemId && restoringSet.has(entry.itemId));
      const isResident = items.some((entry) => entry.itemId && residentItemIds.has(entry.itemId));
      if (isStale) stalePages.push(id);
      else if (isResident) pages.push(id);
      else evictedPages.push(id);
    }
  }

  const domMountedIds =
    typeof document !== "undefined"
      ? Array.from(document.querySelectorAll<HTMLElement>(".messages section[data-turn-id]"))
          .map((node) => node.dataset.turnId ?? "")
          .filter(Boolean)
      : [];

  const gaps = Array.isArray(displayHistory?.gaps)
    ? displayHistory.gaps.map((gap: Data) => ({
        id: String(gap.id ?? ""),
        newestPageId: typeof gap.newestPageId === "string" ? gap.newestPageId : undefined,
        cursor: typeof gap.cursor === "string" ? gap.cursor : undefined,
        atTop: gap.atTop === true,
        disjoint: gap.disjoint === true,
      }))
    : [];

  return {
    pages,
    stalePages,
    evictedPages,
    totalTopologyPages: topology.length,
    residentTurnIds,
    mountedTurnIds: snapshot?.mountedTurnIds?.length ? [...snapshot.mountedTurnIds] : domMountedIds,
    pinnedTurnIds: snapshot?.pinnedTurnIds ? [...snapshot.pinnedTurnIds] : [],
    totalHeightPx:
      snapshot?.totalHeightPx ??
      (typeof document !== "undefined"
        ? (document.querySelector<HTMLElement>(".messages")?.scrollHeight ?? 0)
        : 0),
    gaps,
  };
}

let fixtureSetWidth: ((widthPx: number | null) => void) | undefined;
let fixtureSetDark: ((dark: boolean) => void) | undefined;
let fixtureSetFindState:
  | ((patch: { open?: boolean; query?: string; matchIndex?: number }) => void)
  | undefined;
let fixtureSetReadOnly: ((readOnly: boolean) => void) | undefined;
let fixtureSetForkCapability:
  | ((patch: { enabled: boolean; forkPreview?: boolean }) => void)
  | undefined;
let latestResidentWindow: ResidentWindowSummary = deriveResidentWindow(undefined, null);
let latestProxyHandle: VirtualTranscriptHandle | null = null;

function Fixture() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [fixture, setFixture] = useState(metadata);
  const [committedView, setCommittedView] = useState<string>();
  const [shown, setShown] = useState(true);
  const [dark, setDark] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [customWidth, setCustomWidth] = useState<number | null>(null);
  const [readOnly, setReadOnly] = useState(true);
  const [forkEnabled, setForkEnabled] = useState(false);
  const [forkPreview, setForkPreview] = useState<boolean | undefined>(undefined);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatchIndex, setFindMatchIndex] = useState(0);
  const [findNotice, setFindNotice] = useState<string | null>(null);

  const mainRef = useRef<HTMLElement | null>(null);
  const transcriptHandleRef = useRef<VirtualTranscriptHandle | null>(null);

  useEffect(() => {
    fixtureSetWidth = (widthPx) => flushSync(() => setCustomWidth(widthPx));
    fixtureSetDark = (next) => flushSync(() => setDark(next));
    fixtureSetReadOnly = (next) => flushSync(() => setReadOnly(next));
    fixtureSetForkCapability = (patch) => {
      flushSync(() => {
        setForkEnabled(patch.enabled);
        setForkPreview(patch.forkPreview);
      });
    };
    fixtureSetFindState = (patch) => {
      flushSync(() => {
        if (patch.open !== undefined) setFindOpen(patch.open);
        if (patch.query !== undefined) setFindQuery(patch.query);
        if (patch.matchIndex !== undefined) setFindMatchIndex(patch.matchIndex);
      });
    };
    return () => {
      fixtureSetWidth = undefined;
      fixtureSetDark = undefined;
      fixtureSetReadOnly = undefined;
      fixtureSetForkCapability = undefined;
      fixtureSetFindState = undefined;
    };
  }, []);

  useEffect(() => {
    if (catalogMode) {
      setReadOnly(false);
      if (query.get("split") === "1") setCustomWidth(420);
    }
    const receive = () => setFixture(metadata);
    updates.addEventListener("fixture", receive);
    receive();
    let selected = false;
    const accept = (state: Snapshot) => {
      setSnapshot(state);
      const target = state.projects.find((project) => project.id === projectId);
      if (selected || !target) return;
      // 无故障对照从首帧起即有能力，避免把订阅与目录回包的竞争带入对照组。
      if (catalogMode === "no-fault" && target.core?.features?.forkPreview !== true) return;
      selected = true;
      void reads.selectSession({ projectId, threadId });
    };
    const unsubscribe = services.onState(accept);
    void services.snapshot().then(accept);
    return () => {
      unsubscribe();
      updates.removeEventListener("fixture", receive);
    };
  }, []);
  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  const rawProject = snapshot?.projects.find((value) => value.id === projectId);
  const project = useMemo(() => {
    if (!rawProject || (!forkEnabled && forkPreview === undefined)) return rawProject;
    return {
      ...rawProject,
      ...(forkEnabled
        ? {
            desktopCapabilities: {
              ...rawProject.desktopCapabilities,
              currentCommands: true,
            },
          }
        : {}),
      ...(forkPreview !== undefined
        ? {
            core: {
              ...rawProject.core,
              features: {
                ...rawProject.core?.features,
                forkPreview,
              },
            },
          }
        : {}),
    };
  }, [rawProject, forkEnabled, forkPreview]);
  const thread = project?.state?.threads?.[threadId];
  const viewGeneration = thread?.displayHistory?.viewGeneration;
  useEffect(() => {
    if (shown && viewGeneration) setCommittedView(viewGeneration);
  }, [shown, viewGeneration]);

  const turns = useMemo(() => (Array.isArray(thread?.turns) ? thread.turns : []), [thread?.turns]);
  const latestTurnsRef = useRef(turns);
  latestTurnsRef.current = turns;
  const latestThreadRef = useRef(thread);
  latestThreadRef.current = thread;
  const viewId = `main:${projectId}:${threadId}`;
  const owner = JSON.stringify([projectId, threadId, false]);

  const fallbackHandle = useMemo(
    () =>
      createDomFallbackTranscriptHandle({
        viewId,
        owner,
        getContainer: () => mainRef.current?.querySelector<HTMLElement>(".messages") ?? null,
        getTurns: () => latestTurnsRef.current,
        getRevealStore: () => turnUiStateStore.getDisclosureRevealStore(viewId, owner),
        isTurnEvicted: (targetTurnId) => {
          const summary = deriveResidentWindow(
            latestThreadRef.current,
            transcriptHandleRef.current,
          );
          if (summary.residentTurnIds.includes(targetTurnId)) return false;
          const topology = latestThreadRef.current?.displayHistory?.pageTopology;
          if (!Array.isArray(topology)) return false;
          return topology.some(
            (record: { items?: Array<{ turnId?: string }> }) =>
              Array.isArray(record?.items) &&
              record.items.some((item) => item?.turnId === targetTurnId),
          );
        },
      }),
    [viewId, owner],
  );

  const proxyHandle = useMemo<VirtualTranscriptHandle>(
    () => ({
      viewId,
      owner,
      getActiveTurnId: (insetPx) =>
        (transcriptHandleRef.current ?? fallbackHandle).getActiveTurnId(insetPx),
      getTotalHeight: () => (transcriptHandleRef.current ?? fallbackHandle).getTotalHeight(),
      scrollToTurn: (targetTurnId, options) =>
        (transcriptHandleRef.current ?? fallbackHandle).scrollToTurn(targetTurnId, options),
      scrollToFindMatch: (match, options) =>
        (transcriptHandleRef.current ?? fallbackHandle).scrollToFindMatch(match, options),
      setPinnedTurnIds: (source, turnIds) =>
        (transcriptHandleRef.current ?? fallbackHandle).setPinnedTurnIds(source, turnIds),
      revealItemInTurn: (targetTurnId, itemId) =>
        (transcriptHandleRef.current ?? fallbackHandle).revealItemInTurn(targetTurnId, itemId),
      getResidentPageSnapshot: () =>
        (transcriptHandleRef.current ?? fallbackHandle).getResidentPageSnapshot?.() ?? {
          owner,
          viewId,
          residentTurnIds: [],
          mountedTurnIds: [],
          pinnedTurnIds: [],
          totalHeightPx: 0,
        },
    }),
    [viewId, owner, fallbackHandle],
  );
  latestProxyHandle = proxyHandle;

  useEffect(() => {
    if (!shown) return;
    return registerTranscriptHandle({ projectId, threadId, scope: "main" }, proxyHandle);
  }, [shown, proxyHandle]);

  const findResult = useMemo(
    () =>
      findOpen
        ? indexThreadFindMatches(turns, findQuery)
        : { matches: [] as readonly ThreadFindMatch[], capped: false, scope: "resident" as const },
    [findOpen, turns, findQuery],
  );
  const clampedMatchIndex =
    findResult.matches.length > 0 ? Math.min(findMatchIndex, findResult.matches.length - 1) : 0;
  const activeFindMatch = findResult.matches[clampedMatchIndex] ?? null;

  const locateFindMatch = useCallback(
    (match: ThreadFindMatch | null) => {
      if (!match) {
        setFindNotice(null);
        return;
      }
      if (match.collapsedAncestorIds?.length) {
        proxyHandle.revealItemInTurn(match.turnId, match.itemId);
      }
      void proxyHandle.scrollToFindMatch(match, { align: "center", behavior: "auto" }).then((r) => {
        if (r === "evicted" || r === "missing") {
          setFindNotice("该匹配所在历史已移出当前常驻窗口，暂不可定位。");
          return;
        }
        setFindNotice(null);
        const container = mainRef.current?.querySelector<HTMLElement>(".messages");
        applyThreadFindHighlights(viewId, container, findResult.matches, match);
      });
    },
    [proxyHandle, viewId, findResult.matches],
  );

  useEffect(() => {
    if (!findOpen || !findQuery.trim()) {
      clearThreadFindHighlights(viewId);
      setFindNotice(null);
      return;
    }
    const container = mainRef.current?.querySelector<HTMLElement>(".messages");
    applyThreadFindHighlights(viewId, container, findResult.matches, activeFindMatch);
    locateFindMatch(activeFindMatch);
    return () => clearThreadFindHighlights(viewId);
  }, [findOpen, findQuery, findResult.matches, activeFindMatch, viewId, locateFindMatch]);

  const residentWindow = deriveResidentWindow(thread, transcriptHandleRef.current);
  latestResidentWindow = residentWindow;

  const onProfilerRender = useCallback((_id: string, _phase: string, actualDuration: number) => {
    renderMetrics.parentCommits += 1;
    renderMetrics.durationsMs.push(actualDuration);
  }, []);

  useEffect(() => {
    if (!shown) return;
    const container = mainRef.current?.querySelector<HTMLElement>(".messages .message-column");
    if (!container || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.target instanceof Element && record.target.closest("section[data-turn-id]")) {
          renderMetrics.childCommits += 1;
          break;
        }
        for (const node of [...record.addedNodes, ...record.removedNodes]) {
          if (node instanceof Element && node.matches("section[data-turn-id]")) {
            renderMetrics.childCommits += 1;
            return;
          }
        }
      }
    });
    observer.observe(container, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [shown, thread?.id]);

  const resolvedMaxWidth = customWidth ?? (narrow ? 620 : undefined);

  return (
    <ApplicationIntlProvider>
      <TooltipProvider>
        <main
          ref={mainRef}
          style={{
            height: "100vh",
            display: "flex",
            flexDirection: "column",
            width: customWidth != null ? customWidth : undefined,
            maxWidth: resolvedMaxWidth,
            margin: "0 auto",
            background: "var(--color-background)",
            color: "var(--color-foreground)",
          }}
          data-fixture-revision={fixture?.revision}
          data-fork-preview={catalogMode ? project?.core?.features?.forkPreview : undefined}
          data-fixture-history={JSON.stringify(thread?.displayHistory)}
          data-fixture-resident-window={JSON.stringify(residentWindow)}
          data-fixture-history-calls={fixture?.calls ?? 0}
          data-fixture-history-ready={shown ? committedView : undefined}
        >
          <header style={{ display: "flex", flexWrap: "wrap", gap: 8, padding: 8 }}>
            <button onClick={() => setShown((value) => !value)}>
              {shown ? "Leave conversation" : "Return to conversation"}
            </button>
            <button onClick={() => void post("/__reading/control", { operation: "reobserve" })}>
              Reobserve
            </button>
            <button onClick={() => void post("/__reading/control", { operation: "delta" })}>
              Append output
            </button>
            <button onClick={() => setNarrow((value) => !value)}>Toggle width</button>
            <button onClick={() => setDark((value) => !value)}>Toggle theme</button>
            <button onClick={() => void post("/__reading/control", { operation: "hold" })}>
              Hold pages
            </button>
            <output>History reads {fixture?.calls ?? 0}</output>
          </header>
          {findOpen && (
            <div className="composer-dock" data-testid="fixture-find-dock">
              <ThreadFindBar
                value={findQuery}
                onChange={(next) => {
                  setFindQuery(next);
                  setFindMatchIndex(0);
                }}
                matchIndex={clampedMatchIndex}
                matchCount={findResult.matches.length}
                onPrevious={() => {
                  if (!findResult.matches.length) return;
                  setFindMatchIndex(
                    (prev) => (prev - 1 + findResult.matches.length) % findResult.matches.length,
                  );
                }}
                onNext={() => {
                  if (!findResult.matches.length) return;
                  setFindMatchIndex((prev) => (prev + 1) % findResult.matches.length);
                }}
                onClose={() => {
                  setFindOpen(false);
                  setFindQuery("");
                  setFindNotice(null);
                }}
              />
              {findQuery.trim().length > 0 && (
                <p
                  role="status"
                  data-testid="thread-find-status"
                  data-find-scope={findResult.scope}
                  data-find-capped={findResult.capped ? "true" : "false"}
                >
                  {findNotice
                    ? findNotice
                    : findResult.capped
                      ? `仅搜索当前已加载历史 · 命中已达上限（${MAX_FIND_MATCHES}+）`
                      : "仅搜索当前已加载历史"}
                </p>
              )}
            </div>
          )}
          {shown && thread && project ? (
            <PlatformReadProvider reads={reads} readOnly={readOnly}>
              <Profiler id="reading-messages-parent" onRender={onProfilerRender}>
                <Messages
                  {...({
                    project,
                    thread,
                    action,
                    dark,
                    readOnly,
                    onFork: catalogMode ? noop : undefined,
                    onLink: noop,
                    onFile: noop,
                    onReview: noop,
                    ...(forkEnabled ? { onFork: async () => {} } : {}),
                    readTurnReview: readReview,
                    transcriptHandleRef,
                  } as ComponentProps<typeof Messages> & {
                    transcriptHandleRef: RefObject<VirtualTranscriptHandle | null>;
                  })}
                />
              </Profiler>
            </PlatformReadProvider>
          ) : (
            <p>Conversation is closed.</p>
          )}
        </main>
      </TooltipProvider>
    </ApplicationIntlProvider>
  );
}
const root = createRoot(document.getElementById("root")!);
root.render(<Fixture />);
Object.assign(window, {
  rerenderReadingFixture: () => flushSync(() => root.render(<Fixture />)),
  readingFixture: {
    catalogCalls,
    get releaseCatalog() {
      return releaseCatalog;
    },
    getResidentWindow: () => {
      const domMounted = Array.from(
        document.querySelectorAll<HTMLElement>(".messages section[data-turn-id]"),
      )
        .map((node) => node.dataset.turnId ?? "")
        .filter(Boolean);
      const snapshot = latestProxyHandle?.getResidentPageSnapshot?.();
      return {
        ...latestResidentWindow,
        mountedTurnIds: snapshot?.mountedTurnIds?.length
          ? [...snapshot.mountedTurnIds]
          : domMounted,
        pinnedTurnIds: snapshot?.pinnedTurnIds ? [...snapshot.pinnedTurnIds] : [],
        totalHeightPx:
          snapshot?.totalHeightPx ??
          document.querySelector<HTMLElement>(".messages")?.scrollHeight ??
          0,
      };
    },
    getTranscriptHandle: () => latestProxyHandle,
    setContainerWidth: (widthPx: number | null) => fixtureSetWidth?.(widthPx),
    setDark: (next: boolean) => fixtureSetDark?.(next),
    setLocale: (locale: "en" | "zh-CN") => setApplicationPreferences({ locale }),
    setFindState: (patch: { open?: boolean; query?: string; matchIndex?: number }) =>
      fixtureSetFindState?.(patch),
    setReadOnly: (next: boolean) => fixtureSetReadOnly?.(next),
    setForkCapability: (patch: { enabled: boolean; forkPreview?: boolean }) =>
      fixtureSetForkCapability?.(patch),
    getRenderMetrics: () => ({
      parentCommits: renderMetrics.parentCommits,
      childCommits: renderMetrics.childCommits,
      durationsMs: [...renderMetrics.durationsMs],
    }),
    resetRenderMetrics: () => {
      renderMetrics.parentCommits = 0;
      renderMetrics.childCommits = 0;
      renderMetrics.durationsMs.length = 0;
    },
    getResourceCounters: () => ({
      blobCreated: resourceCounters.blobCreated,
      blobRevoked: resourceCounters.blobRevoked,
      blobOutstanding: resourceCounters.activeBlobUrls.size,
      resizeObserverCreated: resourceCounters.resizeObserverCreated,
      resizeObserverDisconnected: resourceCounters.resizeObserverDisconnected,
      liveResizeObservers: resourceCounters.liveResizeObservers,
      observedTargets: resourceCounters.observedTargets,
    }),
    resetResourceCounters: () => {
      resourceCounters.blobCreated = 0;
      resourceCounters.blobRevoked = 0;
      resourceCounters.resizeObserverCreated = 0;
      resourceCounters.resizeObserverDisconnected = 0;
    },
    getReviewCallCount: () => reviewReadCalls,
    resetReviewCallCount: () => {
      reviewReadCalls = 0;
    },
    setActionHandler: (fn: Action | undefined) => {
      customActionHandler = fn;
    },
    findHelpers: {
      indexThreadFindMatches,
      applyThreadFindHighlights,
      clearThreadFindHighlights,
      resolveFindMatchRange,
      getViewHighlightStats,
      MAX_FIND_MATCHES,
    },
  },
});
