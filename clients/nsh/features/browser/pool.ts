import type { BrowserPort, BrowserState, ViewIdentity } from "./port";
import { normalizeBrowserAddress } from "./address";

export type Tab = {
  id: number;
  projectId: string;
  ephemeral: boolean;
  ownerKind: "human" | "ephemeral" | "agent";
  agent?: { pageId: string; threadId: string; serviceGen: string; acquisition: string };
  pinned?: boolean;
  captureGranted?: boolean;
  lastUsed: number;
  view?: ViewIdentity;
  state: BrowserState;
  draft?: string;
  pendingUrl?: string;
  restoreScroll?: number;
  busy?: boolean;
};

let serial = 0;
const session = Date.now().toString(36);
function hibernate(state: BrowserState): BrowserState {
  const parsed = normalizeBrowserAddress(state.url ?? "");
  if (!parsed.ok) return {};
  const url = new URL(parsed.url);
  return { url: url.origin + url.pathname, title: state.title, scrollY: state.scrollY };
}

// One pool per shell. Project selection is independent of the active thread,
// keyboard focus, and the lifetime of a SlotContext's transport.
export class BrowserPool {
  readonly tabs: Tab[] = [];
  private selected = new Map<string, Tab>();
  private clock = 0;
  constructor(private port: BrowserPort) {}

  current(projectId: string) {
    return this.selected.get(projectId);
  }
  open(projectId: string, ephemeral = false, url?: string) {
    const tab: Tab = {
      id: ++serial,
      projectId,
      ephemeral,
      ownerKind: ephemeral ? "ephemeral" : "human",
      lastUsed: 0,
      state: {},
      pendingUrl: url,
    };
    this.activate(tab);
    this.tabs.push(tab);
    return tab;
  }
  async acquire(projectId: string, agent: NonNullable<Tab["agent"]>, revoke: (tab: Tab) => Promise<boolean>) {
    const live = this.tabs.filter(t => t.view);
    if (live.length >= 4) {
      const victim = live.filter(t => t.agent && !t.pinned && !t.busy && !t.state.pinned && !t.state.loading)
        .sort((a,b) => a.lastUsed - b.lastUsed)[0];
      if (!victim) throw Error("BROWSER_CAPACITY_BUSY");
      victim.pinned = true;
      try {
        if (!(await revoke(victim))) throw Error("BROWSER_CAPACITY_BUSY");
        this.close(victim, false);
      } finally {
        victim.pinned = false;
      }
    }
    if (this.tabs.filter(t => t.view).length >= 4) throw Error("BROWSER_CAPACITY_BUSY");
    const tab = this.open(projectId);
    tab.ownerKind = "agent";
    tab.agent = agent;
    tab.pinned = true;
    return tab;
  }
  activate(tab: Tab) {
    if (!tab.view) {
      const live = this.tabs.filter((t) => t.view);
      if (live.length >= 4) {
        const victim = live
          .filter((t) => t.ownerKind === "human" && !t.pinned && !t.busy && !t.state.pinned && !t.state.loading && !t.pendingUrl)
          .sort((a, b) => a.lastUsed - b.lastUsed)[0];
        if (!victim) throw Error("Close a busy or private tab to make room.");
        this.release(victim);
        victim.state = hibernate(victim.state);
        victim.draft = undefined;
        victim.restoreScroll = undefined;
      }
      const viewGen = ++serial;
      const view = { slotToken: "areal.browser.slot." + session + "-" + viewGen, viewGen };
      this.port.register(view, tab.ephemeral);
      tab.view = view;
      if (tab.state.url) {
        tab.pendingUrl = tab.state.url;
        tab.restoreScroll = tab.state.scrollY;
      }
    }
    tab.lastUsed = ++this.clock;
    this.selected.set(tab.projectId, tab);
    return tab;
  }
  private release(tab: Tab) {
    if (tab.view) this.port.release(tab.view);
    tab.view = undefined;
  }
  close(tab: Tab, activateNext = true) {
    this.release(tab);
    const index = this.tabs.indexOf(tab);
    if (index < 0) return;
    this.tabs.splice(index, 1);
    if (this.current(tab.projectId) === tab) {
      this.selected.delete(tab.projectId);
      const next = this.tabs
        .filter((t) => t.projectId === tab.projectId)
        .sort((a, b) => b.lastUsed - a.lastUsed)[0];
      if (next) {
        if (activateNext) this.activate(next);
        else this.selected.set(tab.projectId, next);
      }
    }
  }
  dispose() {
    for (const tab of this.tabs) this.release(tab);
    this.tabs.length = 0;
    this.selected.clear();
  }
}
