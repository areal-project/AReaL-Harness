import { test, expect } from "nsh/test";
import { LoopbackWsTransport, type LoopbackDomainActiveSession } from "../shared/domainTransport";
import type { BrowserReply, BrowserRequest } from "../generated/domains/nsh_browser";
import { BrowserPool } from "../features/browser/pool";
import type { BrowserPort } from "../features/browser/port";
import { browserProvider } from "../features/browser/provider";

test("native provider binds only a writable desktop parent, fences calls and drops disconnected views", async () => {
  const methods: string[] = [];
  let deliver: ((request: BrowserRequest) => void) | undefined;
  let settle: (result: BrowserReply) => void;
  let composing = false;
  let effects = 0;
  const session: LoopbackDomainActiveSession = {
    connectionId:"ws", connectionEpoch:1, hostId:"h", hostGeneration:"g", domainsV1Negotiated:true,
    nativeParent:true, readOnly:false,
    async rpc<T>(method: string, params: Record<string,unknown>) {
      methods.push(method);
      if (method.endsWith(".register")) expect(params.connectionId).toBe("ws");
      if (method.endsWith(".next")) return new Promise<T>(resolve => {
        deliver = request => resolve({request} as T);
      });
      if (method.endsWith(".settle")) settle(params as BrowserReply);
      return {accepted:true} as T;
    },
  };
  const transport = new LoopbackWsTransport({ ensureConnected: async () => session });
  const port: BrowserPort = {
    register(){}, release(){},
    async send(_,cmd) {
      if (cmd.op === "state") return {ready:true,docEpoch:0,origin:"about:blank"};
      effects++;
      throw Error("Lost native reply");
    },
  };
  const pool = new BrowserPool(port);
  const human = pool.open("p");
  const provider = browserProvider({pool,port,transport,refresh(){},reveal(){},
    composing:() => composing, currentProject:() => "p", serviceGeneration:() => "service"});
  transport.notifyConnected({...session,nativeParent:false});
  transport.notifyConnected({...session,readOnly:true});
  await Promise.resolve();
  expect(methods.length).toBe(0);
  transport.notifyConnected(session);
  let viewGen = 0;
  const exchange = async (op:string, gen = "service") => {
    for (let i=0; i<20 && !deliver; i++) await Promise.resolve();
    if (!deliver) throw Error("Missing native request poll");
    const send = deliver;
    deliver = undefined;
    const result = new Promise<BrowserReply>(resolve => { settle = resolve; });
    send({op, viewGen, projectId:"p", threadId:"t", serviceGen:gen, pageId:"page",execId:op,
      origin:"about:blank",docEpoch:0,dialogPolicy:"dismiss",loopbackOnly:true,
      url:null,obsNonce:null,kind:null,ref:null,value:null,textBytes:100});
    const reply = await result;
    for (let i=0; i<10 && pool.current("p")?.pinned; i++) await Promise.resolve();
    return reply;
  };
  const acquired = await exchange("acquireTab");
  expect(acquired.phase).toBe("acquired");
  viewGen = acquired.viewGen;
  expect(pool.tabs.length).toBe(2);
  expect(pool.current("p")?.ownerKind).toBe("agent");
  expect((await exchange("act","other")).code).toBe("stale_snapshot");
  expect((await exchange("acquireTab")).code).toBe("browser_capacity_busy");
  composing = true;
  expect((await exchange("act")).code).toBe("USER_COMPOSING");
  expect(effects).toBe(0);
  composing = false;
  expect((await exchange("act")).phase).toBe("dispatched_unknown");
  expect(effects).toBe(1);
  transport.notifyDisconnected();
  expect(pool.tabs.length).toBe(1);
  expect(pool.current("p") === human).toBe(true);
  provider.dispose();
});
