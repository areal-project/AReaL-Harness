import { Profiler, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "react-intl";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { catalogs } from "../src/i18n/messages.js";
import { safeReadPreferenceJson, safeWritePreference } from "../src/resilience/safeStorage.js";
import type { Action, CommandParams, Data, Snapshot } from "../src/services.js";
import { conversationCatalog } from "../src/state/conversationCatalog.js";
import { createNavigationWorkspace } from "../src/state/navigationWorkspace.js";
import {
  SIDEBAR_VISIBLE_COUNTS_KEY,
  sanitizeProjectVisibleCounts,
} from "../src/state/useWorkbenchAppearance.js";
import { ConversationNavigation } from "../src/views/ConversationNavigation.js";
import "../src/styles.css";
import "../src/workbench.css";

declare global {
  interface Window {
    sidebarP2Counts: {
      outerRow: Record<string, number>;
      innerMemo: Record<string, number>;
    };
    sidebarP2Fixture: {
      setMode: (mode: "lifecycle" | "scale") => Promise<void>;
      setTheme: (dark: boolean) => Promise<void>;
      setSidebarWidth: (width: number) => Promise<void>;
      setFontSize: (px: number) => Promise<void>;
      setLocale: (locale: "zh-CN" | "en") => Promise<void>;
      setRejectNextDrop: (reject: boolean) => void;
      resetProfilerSamples: () => void;
      getProfilerSamples: () => number[];
      pushScaleStreamDelta: (step: number) => Promise<number>;
      getLibraryCommands: () => Array<CommandParams<"library">>;
      getOpened: () => Array<{ projectId: string; threadId: string }>;
      getErrors: () => string[];
      getLibrary: () => NonNullable<Snapshot["library"]>;
    };
  }
}

type LibraryState = {
  projects: Record<string, { title?: string; pinned?: boolean; sectionId?: string | null }>;
  threads: Record<string, { title?: string; pinned?: boolean; sectionId?: string | null }>;
  projectOrder: string[];
  sections: Array<{ id: string; title: string }>;
  sidebarThreadOrder: string[];
  sidebarRevision: number;
  settings: Record<string, unknown>;
};

function makeLifecycleProjects(): Data[] {
  return [
    {
      id: "p-1",
      root: "/workspace/alpha",
      projectless: false,
      pending: [],
      summaries: [
        {
          id: "t-1a",
          preview: "Alpha needs review",
          createdAt: 1000,
          updatedAt: 4000,
          activity: "needsYou",
        },
        {
          id: "t-1b",
          preview: "Alpha running task",
          createdAt: 990,
          updatedAt: 3900,
          activity: "working",
        },
        { id: "t-1c", preview: "Alpha idle chat", createdAt: 980, updatedAt: 3800 },
      ],
      summariesLoaded: true,
      summariesFreshness: "fresh",
      hasUnknownMemberSummaries: false,
      state: {
        connected: true,
        threads: {
          "t-1a": {
            id: "t-1a",
            turns: [{ id: "turn-1", status: "inProgress", items: [] }],
          },
          "t-1b": {
            id: "t-1b",
            turns: [{ id: "turn-1", status: "inProgress", items: [] }],
          },
        },
        interactions: {
          "t-1a": [{ id: "i1", data: { kind: "approval" } }],
        },
      },
    },
    {
      id: "p-2",
      root: "/workspace/beta",
      projectless: false,
      pending: [],
      summaries: [
        {
          id: "t-2a",
          preview: "Beta failed build",
          createdAt: 900,
          updatedAt: 3700,
          activity: "failed",
        },
        { id: "t-2b", preview: "Beta follow-up", createdAt: 890, updatedAt: 3600 },
      ],
      summariesLoaded: true,
      summariesFreshness: "fresh",
      hasUnknownMemberSummaries: false,
      state: {
        connected: true,
        threads: {
          "t-2a": {
            id: "t-2a",
            turns: [{ id: "turn-1", status: "failed", items: [], error: { code: "UNKNOWN" } }],
          },
        },
        interactions: {},
      },
    },
    {
      id: "p-3",
      root: "/workspace/gamma",
      projectless: false,
      pending: [],
      summaries: [{ id: "t-3a", preview: "Gamma notes", createdAt: 800, updatedAt: 3500 }],
      summariesLoaded: true,
      summariesFreshness: "fresh",
      hasUnknownMemberSummaries: false,
      state: { connected: true, threads: {}, interactions: {} },
    },
    {
      id: "p-paginated",
      root: "/workspace/paginated",
      projectless: false,
      pending: [],
      summaries: Array.from({ length: 12 }, (_, idx) => ({
        id: `pg-${idx}`,
        preview: `Paginated thread ${idx + 1}`,
        createdAt: 500 + idx,
        updatedAt: 3000 - idx,
      })),
      summariesLoaded: true,
      summariesFreshness: "fresh",
      hasUnknownMemberSummaries: false,
      state: { connected: true, threads: {}, interactions: {} },
    },
  ];
}

function makeScaleData(): {
  projects: Data[];
  library: LibraryState;
  visibleCounts: Record<string, number>;
} {
  const projects: Data[] = [];
  const projectOrder: string[] = [];
  const visibleCounts: Record<string, number> = {};
  for (let p = 0; p < 20; p += 1) {
    const pid = `scale-p-${p}`;
    projectOrder.push(pid);
    visibleCounts[pid] = 10;
    const summaries = Array.from({ length: 10 }, (_, t) => ({
      id: `t-${p}-${t}`,
      preview: `Project ${p + 1} conversation ${t + 1}`,
      createdAt: 1000 + p * 20 + t,
      updatedAt: 5000 - t,
    }));
    const state =
      p === 0
        ? {
            connected: true,
            threads: {
              "t-0-0": {
                id: "t-0-0",
                displayHistory: { complete: true },
                turns: [
                  {
                    id: "turn-1",
                    status: "inProgress",
                    items: [
                      {
                        id: "u1",
                        type: "userMessage",
                        content: [{ type: "text", text: "Project 1 conversation 1" }],
                      },
                      { id: "a1", type: "agentMessage", text: "stream-0" },
                    ],
                  },
                ],
              },
            },
            interactions: {},
          }
        : { connected: true, threads: {}, interactions: {} };
    projects.push({
      id: pid,
      root: `/workspace/scale-${p}`,
      projectless: false,
      pending: [],
      summaries,
      summariesLoaded: true,
      summariesFreshness: "fresh",
      hasUnknownMemberSummaries: false,
      state,
    });
  }
  return {
    projects,
    library: {
      projects: Object.fromEntries(
        projectOrder.map((id, i) => [id, { title: `Scale Repo ${i + 1}` }]),
      ),
      threads: {},
      projectOrder,
      sections: [
        { id: "scale-sec-1", title: "Frontend" },
        { id: "scale-sec-2", title: "Backend" },
      ],
      sidebarThreadOrder: [],
      sidebarRevision: 1,
      settings: {},
    },
    visibleCounts,
  };
}

function applyInMemoryLibrary(
  current: LibraryState,
  req: CommandParams<"library">,
  nextSecNum: { current: number },
): LibraryState {
  const next: LibraryState = {
    projects: { ...current.projects },
    threads: { ...current.threads },
    projectOrder: [...current.projectOrder],
    sections: [...current.sections],
    sidebarThreadOrder: [...current.sidebarThreadOrder],
    sidebarRevision: current.sidebarRevision + 1,
    settings: { ...current.settings },
  };
  if (req.operation === "createSection") {
    nextSecNum.current += 1;
    next.sections.push({ id: `sec-${nextSecNum.current}`, title: req.title.trim() });
    return next;
  }
  if (req.operation === "renameSection") {
    next.sections = next.sections.map((s) =>
      s.id === req.sectionId ? { ...s, title: req.title.trim() } : s,
    );
    return next;
  }
  if (req.operation === "orderSection") {
    const filtered = next.sections.filter((s) => s.id !== req.sectionId);
    const moving = next.sections.find((s) => s.id === req.sectionId);
    if (moving) {
      const idx = req.before ? filtered.findIndex((s) => s.id === req.before) : -1;
      if (idx >= 0) filtered.splice(idx, 0, moving);
      else filtered.push(moving);
      next.sections = filtered;
    }
    return next;
  }
  if (req.operation === "removeSection") {
    next.sections = next.sections.filter((s) => s.id !== req.sectionId);
    for (const [k, v] of Object.entries(next.projects)) {
      if (v.sectionId === req.sectionId) {
        const copy = { ...v };
        delete copy.sectionId;
        next.projects[k] = copy;
      }
    }
    for (const [k, v] of Object.entries(next.threads)) {
      if (v.sectionId === req.sectionId) {
        const copy = { ...v };
        delete copy.sectionId;
        next.threads[k] = copy;
      }
    }
    return next;
  }
  if (req.operation === "moveProject") {
    next.projects[req.projectId] = {
      ...next.projects[req.projectId],
      sectionId: req.sectionId ?? null,
      pinned: false,
    };
    return next;
  }
  if (req.operation === "dropSidebar") {
    if (req.source.type === "section" && req.target.type === "section") {
      const moving = next.sections.find((s) => s.id === req.source.id);
      if (moving) {
        const filtered = next.sections.filter((s) => s.id !== req.source.id);
        const idx = filtered.findIndex((s) => s.id === req.target.id);
        if (idx >= 0) {
          filtered.splice(idx + (req.edge === "after" ? 1 : 0), 0, moving);
          next.sections = filtered;
        }
      }
      return next;
    }
    if (req.source.type === "project" && req.source.id) {
      const pid = req.source.id;
      next.projects[pid] = {
        ...next.projects[pid],
        pinned: req.target.type === "pinned",
        sectionId: req.target.type === "section" ? (req.target.id ?? null) : null,
      };
      const remaining = next.projectOrder.filter((id) => id !== pid);
      if (req.anchor) {
        const idx = remaining.indexOf(req.anchor);
        if (idx >= 0) {
          remaining.splice(idx + (req.edge === "after" ? 1 : 0), 0, pid);
        } else {
          remaining.push(pid);
        }
      } else {
        remaining.push(pid);
      }
      next.projectOrder = remaining;
      return next;
    }
    if (req.source.type === "thread" && req.source.projectId && req.source.id) {
      const key = `${req.source.projectId}:${req.source.id}`;
      next.threads[key] = {
        ...next.threads[key],
        pinned: req.target.type === "pinned",
        sectionId: req.target.type === "section" ? (req.target.id ?? null) : null,
      };
      const base = [...(req.order ?? []), ...next.sidebarThreadOrder].filter(
        (v, i, arr) => arr.indexOf(v) === i && v !== key,
      );
      if (req.anchor) {
        const idx = base.indexOf(req.anchor);
        if (idx >= 0) base.splice(idx + (req.edge === "after" ? 1 : 0), 0, key);
        else base.push(key);
      } else {
        base.push(key);
      }
      next.sidebarThreadOrder = base;
      if (req.target.type === "project") {
        next.settings.sidebarSortProjects = "manual";
      }
      return next;
    }
  }
  return next;
}

function SidebarP2Harness() {
  const [mode, setModeState] = useState<"lifecycle" | "scale">("lifecycle");
  const [locale, setLocaleState] = useState<"zh-CN" | "en">("zh-CN");
  const [sidebarWidth, setSidebarWidthState] = useState(260);
  const [lifecycleProjects] = useState<Data[]>(() => makeLifecycleProjects());
  const [lifecycleLibrary, setLifecycleLibrary] = useState<LibraryState>(() => ({
    projects: {
      "p-1": { title: "Alpha Studio" },
      "p-2": { title: "Beta Engine" },
      "p-3": { title: "Gamma Tools" },
      "p-paginated": { title: "Paginated Archive" },
    },
    threads: {},
    projectOrder: ["p-1", "p-2", "p-3", "p-paginated"],
    sections: [],
    sidebarThreadOrder: ["p-1:t-1a", "p-1:t-1b", "p-1:t-1c"],
    sidebarRevision: 10,
    settings: { sidebarSortProjects: "manual" },
  }));
  const scaleInit = useMemo(() => makeScaleData(), []);
  const [scaleProjects, setScaleProjects] = useState<Data[]>(() => scaleInit.projects);
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [projectVisibleCounts, setProjectVisibleCounts] = useState<Record<string, number>>(() =>
    sanitizeProjectVisibleCounts(safeReadPreferenceJson<unknown>(SIDEBAR_VISIBLE_COUNTS_KEY, {})),
  );
  useEffect(() => {
    safeWritePreference(SIDEBAR_VISIBLE_COUNTS_KEY, JSON.stringify(projectVisibleCounts));
  }, [projectVisibleCounts]);

  const [navigation] = useState(() => createNavigationWorkspace());
  const libraryCommands = useRef<Array<CommandParams<"library">>>([]);
  const opened = useRef<Array<{ projectId: string; threadId: string }>>([]);
  const errors = useRef<string[]>([]);
  const rejectNextDrop = useRef(false);
  const nextSecNum = useRef(0);
  const profilerSamples = useRef<number[]>([]);
  const libraryRef = useRef(lifecycleLibrary);
  libraryRef.current = lifecycleLibrary;

  const projects = useMemo(() => {
    if (mode === "scale") return scaleProjects;
    const order = lifecycleLibrary.projectOrder;
    return [...lifecycleProjects].sort((a, b) => {
      const ia = order.indexOf(a.id);
      const ib = order.indexOf(b.id);
      return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    });
  }, [mode, scaleProjects, lifecycleProjects, lifecycleLibrary.projectOrder]);

  const library = mode === "scale" ? scaleInit.library : lifecycleLibrary;
  const snapshot = useMemo(
    () => ({ projects, library }) as unknown as Snapshot,
    [projects, library],
  );
  const summaries = useMemo(
    () =>
      conversationCatalog(projects, library, {
        projectId: projects[0]?.id,
        threadId: mode === "scale" ? "t-0-0" : "t-1a",
      }),
    [projects, library, mode],
  );

  const toggleSidebarGroup = useCallback(
    (id: string) => setCollapsedProjects((current) => ({ ...current, [id]: !current[id] })),
    [],
  );
  const noop = useCallback(() => {}, []);
  const noopAsync = useCallback(async () => {}, []);
  const services = useMemo(() => ({ fileOpen: async () => ({}) }), []);

  const appearance = useMemo(
    () => ({
      sidebarWidth,
      setSidebarWidth: setSidebarWidthState,
      collapsedProjects,
      setCollapsedProjects,
      toggleSidebarGroup,
      projectVisibleCounts: mode === "scale" ? scaleInit.visibleCounts : projectVisibleCounts,
      setProjectVisibleCounts,
    }),
    [
      sidebarWidth,
      collapsedProjects,
      toggleSidebarGroup,
      mode,
      scaleInit.visibleCounts,
      projectVisibleCounts,
    ],
  );

  const setError = useCallback((message: string) => {
    errors.current.push(message);
  }, []);

  const action = useCallback<Action>(async (name, params) => {
    if (name === "library") {
      const req = params as CommandParams<"library">;
      libraryCommands.current.push(req);
      if (req.operation === "dropSidebar" && rejectNextDrop.current) {
        rejectNextDrop.current = false;
        setLifecycleLibrary((current) => ({
          ...current,
          sidebarRevision: current.sidebarRevision + 1,
        }));
        throw new Error("整理位置已变化，请刷新后重试");
      }
      setLifecycleLibrary((current) => applyInMemoryLibrary(current, req, nextSecNum));
    }
    return {} as never;
  }, []);

  const open = useCallback(async (projectId: string, threadId: string) => {
    opened.current.push({ projectId, threadId });
  }, []);

  const requestNavigation = useCallback(async (fn: () => void | Promise<void>) => {
    await fn();
    return true;
  }, []);

  useEffect(() => {
    window.sidebarP2Fixture = {
      setMode: async (nextMode) => {
        setModeState(nextMode);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      },
      setTheme: async (dark) => {
        const root = document.documentElement;
        root.classList.toggle("dark", dark);
        root.classList.toggle("theme-areal-light", !dark);
        root.classList.toggle("theme-areal-dark", dark);
        root.style.colorScheme = dark ? "dark" : "light";
        await new Promise((r) => requestAnimationFrame(r));
      },
      setSidebarWidth: async (width) => {
        setSidebarWidthState(width);
        await new Promise((r) => requestAnimationFrame(r));
      },
      setFontSize: async (px) => {
        document.documentElement.style.setProperty("--ui-font-size", `${px}px`);
        await new Promise((r) => requestAnimationFrame(r));
      },
      setLocale: async (nextLocale) => {
        setLocaleState(nextLocale);
        await new Promise((r) => requestAnimationFrame(r));
      },
      setRejectNextDrop: (reject) => {
        rejectNextDrop.current = reject;
      },
      resetProfilerSamples: () => {
        profilerSamples.current = [];
      },
      getProfilerSamples: () => [...profilerSamples.current],
      pushScaleStreamDelta: async (step) => {
        const start = performance.now();
        setScaleProjects((prev) => {
          const next = [...prev];
          const first = prev[0];
          next[0] = {
            ...first,
            state: {
              ...first.state,
              threads: {
                "t-0-0": {
                  id: "t-0-0",
                  displayHistory: { complete: true },
                  turns: [
                    {
                      id: "turn-1",
                      status: "inProgress",
                      items: [
                        {
                          id: "u1",
                          type: "userMessage",
                          content: [{ type: "text", text: "Project 1 conversation 1" }],
                        },
                        { id: "a1", type: "agentMessage", text: `stream-${step}` },
                      ],
                    },
                  ],
                },
              },
            },
          };
          return next;
        });
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        return performance.now() - start;
      },
      getLibraryCommands: () => [...libraryCommands.current],
      getOpened: () => [...opened.current],
      getErrors: () => [...errors.current],
      getLibrary: () => libraryRef.current,
    };
  }, []);

  return (
    <IntlProvider locale={locale} defaultLocale={locale} messages={catalogs[locale]}>
      <TooltipProvider>
        <div
          className="areal-workbench"
          style={{ display: "flex", width: "100vw", height: "100vh", overflow: "hidden" }}
        >
          <Profiler
            id="sidebar-p2"
            onRender={(_id, phase, actualDuration) => {
              if (phase === "update") {
                profilerSamples.current.push(actualDuration);
              }
            }}
          >
            <ConversationNavigation
              snapshot={snapshot}
              services={services}
              setError={setError}
              projects={projects}
              summaries={summaries}
              projectId={projects[0]?.id}
              threadId={mode === "scale" ? "t-0-0" : "t-1a"}
              taskCenterOpen={false}
              pluginsOpen={false}
              sidebar={true}
              visible={true}
              appearance={appearance}
              workspaceNavigation={null}
              applicationRail={null}
              navigation={navigation}
              action={action}
              requestNavigation={requestNavigation as never}
              choose={noopAsync}
              newTask={noop}
              open={open}
              onOpenProjectTasks={noop}
              closePanels={noop}
            />
          </Profiler>
          <main style={{ flex: 1, padding: 16 }} />
        </div>
      </TooltipProvider>
    </IntlProvider>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  document.documentElement.classList.add("theme-areal-light");
  createRoot(rootEl).render(<SidebarP2Harness />);
}
