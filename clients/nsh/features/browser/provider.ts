import {
  NSH_BROWSER_DOMAIN, NSH_BROWSER_METHODS, type Ack, type BrowserReply, type BrowserRequest,
  type BrowserView, type Delivery,
} from "../../generated/domains/nsh_browser";
import type { DomainConnectionState, DomainTransport } from "../../shared/domainTransport";
import type { BrowserPool, Tab } from "./pool";
import type { BrowserPort, BrowserState } from "./port";

type Options = {
  pool: BrowserPool;
  port: BrowserPort;
  transport: DomainTransport;
  refresh(): void;
  reveal(): void;
  composing(): boolean;
  currentProject(): string | null;
  serviceGeneration(projectId: string): string | null;
};

export function browserProvider(options: Options) {
  const { pool, port, transport } = options;
  let generation = 0;
  let active = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const call = <T>(name: keyof typeof NSH_BROWSER_METHODS, params: Record<string, unknown>) =>
    transport.call<Record<string, unknown>, T>({
      kind: "query", domain: NSH_BROWSER_DOMAIN, method: NSH_BROWSER_METHODS[name].method,
      scope: { kind: "host" }, params,
    });
  const view = (tab: Tab, state: BrowserState): BrowserView => ({
    pageId: tab.agent!.pageId, viewGen: tab.view!.viewGen,
    docEpoch: state.docEpoch ?? 0, origin: state.origin ?? "about:blank",
  });
  const revoke = async (tab: Tab) => {
    if (!tab.agent || !tab.view || !active) return false;
    const current = tab.view;
    const state = await port.send(current, { op: "state" });
    if (state.pinned || state.loading || current !== tab.view || state.error) return false;
    return (await call<Ack>("revokeView",view(tab,state))).accepted;
  };
  const grant = async (tab: Tab) => {
    if (!tab.agent || !tab.view || tab.pinned || tab.busy) return;
    const identity = tab.view;
    const enabled = !tab.captureGranted;
    const result = await call<Ack>("captureGrant",{...view(tab,tab.state), enabled});
    if (result.accepted && identity === tab.view) tab.captureGranted = enabled;
  };
  const invalidated = async (tab: Tab, state: BrowserState) => {
    if (!active || !tab.agent || !tab.view || state.docEpoch === undefined ||
        state.docEpoch === tab.state.docEpoch) return;
    await call<Ack>("invalidated",view(tab,state));
  };
  const handle = async (cmd: BrowserRequest, current: () => boolean) => {
    let tab = pool.tabs.find(t => t.agent?.pageId === cmd.pageId && t.projectId === cmd.projectId &&
      t.agent.threadId === cmd.threadId && t.agent.serviceGen === cmd.serviceGen);
    if (cmd.op === "releaseTab") {
      if (tab && (tab.agent?.acquisition === cmd.execId || tab.view?.viewGen === cmd.viewGen)) {
        pool.close(tab);
        options.refresh();
      }
      return;
    }
    const acquired = cmd.op === "acquireTab";
    let reply: BrowserReply = {
      pageId: cmd.pageId, execId: cmd.execId, viewGen: cmd.viewGen, docEpoch: cmd.docEpoch,
      phase: "refused_not_sent", code: "STALE_SNAPSHOT", origin: cmd.origin,
      provisionalFailure: false, navigationCommitted: false, committedDocEpoch: 0,
      dialog: null, obsNonce: null, nodes: [], diagnostics: [], png: null, captureGranted: false,
    };
    let owned: Tab | undefined;
    let sent = false;
    let accepted = false;
    try {
      try {
        const service = options.serviceGeneration(cmd.projectId);
        if (service && service !== cmd.serviceGen) throw Error("STALE_SNAPSHOT");
        if (acquired) {
          if (tab) throw Error("BROWSER_CAPACITY_BUSY");
          tab = await pool.acquire(cmd.projectId, {
            pageId: cmd.pageId, threadId: cmd.threadId, serviceGen: cmd.serviceGen, acquisition: cmd.execId,
          }, revoke);
        } else if (!tab?.view || tab.view.viewGen !== cmd.viewGen || tab.busy || tab.pinned) {
          throw Error("STALE_SNAPSHOT");
        }
        owned = tab;
        tab.pinned = true;
        const identity = tab.view!;
        if (!current()) return;
        if (options.currentProject() === cmd.projectId) {
          pool.activate(tab);
          options.reveal();
        }
        options.refresh();
        if (acquired) {
          const deadline = Date.now() + 8000;
          while (current() && tab.view === identity && Date.now() < deadline) {
            const state = await port.send(identity,{ op:"state" });
            if (state.ready && state.origin === "about:blank") {
              tab.state = state;
              reply = { ...reply, ...view(tab,state), phase:"acquired", code:null, captureGranted:false };
              break;
            }
            await new Promise(resolve => setTimeout(resolve,35));
          }
        } else if (options.composing()) {
          reply = { ...reply, code:"USER_COMPOSING" };
        } else {
          sent = true;
          const { result } = await port.send(identity,{ op:"agent", command:cmd });
          if (!result?.phase || identity !== tab.view) throw Error("PROVIDER_LOST");
          reply = { ...reply, code:null, ...result };
          // Never forward implementation-only native fields through the closed domain envelope.
          const wire = { ...reply } as Record<string,unknown>;
          delete wire.dispatched;
          delete wire.citation;
          reply = wire as BrowserReply;
        }
      } catch (error) {
        const code = error instanceof Error && error.message === "BROWSER_CAPACITY_BUSY"
          ? error.message : "STALE_SNAPSHOT";
        reply = sent ? { ...reply, phase:"dispatched_unknown", code:null } : { ...reply, code };
      }
      if (reply.code === "BROWSER_CAPACITY_BUSY" || reply.code === "STALE_SNAPSHOT" ||
          reply.code === "UNSUPPORTED_OPERATION") reply = { ...reply, code: reply.code.toLowerCase() };
      if (current()) accepted = (await call<Ack>("settle",reply)).accepted;
    } finally {
      if (owned) {
        owned.pinned = false;
        if (acquired && (!accepted || reply.phase !== "acquired")) pool.close(owned);
        options.refresh();
      }
    }
  };
  const connect = (state: DomainConnectionState) => {
    const serial = ++generation;
    const current = () => generation === serial;
    active = false;
    if (retry) clearTimeout(retry);
    for (const tab of [...pool.tabs]) if (tab.agent) pool.close(tab);
    options.refresh();
    if (!state.nativeParent || !state.domainsV1Negotiated || state.readOnly ||
        state.phase !== "connected" || !state.connectionId) return;
    const parent = { connectionId: state.connectionId };
    const pump = async () => {
      if (!(await call<Ack>("register",parent)).accepted || !current()) return;
      active = true;
      while (current()) {
        const { request } = await call<Delivery>("next",parent);
        if (request && current()) void handle(request,current).catch(lost);
      }
    };
    const lost = () => {
      if (!current()) return;
      ++generation;
      active = false;
      retry = setTimeout(() => connect(transport.getConnectionState()),1000);
    };
    void pump().catch(lost);
  };
  const off = transport.onConnectionStateChange(connect);
  connect(transport.getConnectionState());
  return { revoke, invalidated, grant, dispose() {
    ++generation;
    active = false;
    if (retry) clearTimeout(retry);
    off();
  }};
}
