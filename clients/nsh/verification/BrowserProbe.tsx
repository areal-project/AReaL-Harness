import { SessionBridge } from "areal-nsh-native";
import { mount, signal, Text } from "nsh";
import { Window } from "nsh/desktop";
import { createOrdinaryHostWsAdapter } from "../transports/localHostTransport";
import { NSH_BROWSER_DOMAIN, NSH_BROWSER_METHODS, type Ack } from "../generated/domains/nsh_browser";

async function check(stage: (s: string) => void) {
  for (const native of [false,true]) {
    stage(native ? "desktop registration" : "web registration");
    const adapter = createOrdinaryHostWsAdapter(async () => native
      ? JSON.parse(await SessionBridge.connectHost())
      : JSON.parse(new SessionBridge().readLocalHostTicket()));
    try {
      await adapter.subscribeShell(() => {});
      const transport = adapter.domainTransport;
      const state = transport.getConnectionState();
      if (!state.domainsV1Negotiated || state.nativeParent !== native || !state.connectionId)
        throw Error("Unexpected connection surface");
      const register = (connectionId: string) => transport.call<Record<string,unknown>, Ack>({
        kind:"query", scope:{kind:"host"}, domain:NSH_BROWSER_DOMAIN,
        method:NSH_BROWSER_METHODS.register.method, params:{connectionId},
      });
      for (const connection of ["other-parent",state.connectionId]) {
        let accepted = false;
        try { accepted = (await register(connection)).accepted; }
        catch (error) {
          if (native && connection === state.connectionId) throw error;
          if (!/forbidden|not.*allowed|not.*found|not.*available|unknown.*method|denied|unsupported|invalid/i.test(String(error)))
            throw error;
        }
        if (accepted !== (native && connection === state.connectionId)) throw Error("Unexpected provider binding");
      }
      if (native) {
        stage("concurrent page-free create");
        const { projectId } = JSON.parse(new SessionBridge().readLocalHostTicket());
        const { serviceGeneration } = await adapter.activateProject!(projectId);
        const create = (commandId: string) => adapter.command!<{admissionState:string;threadId?:string;error?:{code:string}}>(
          "session.create",{projectId,serviceGeneration,commandId,requestId:commandId});
        const [a,b] = await Promise.all([
          create("bc0080d3-f6ec-43d3-b7ec-1fb580cc0eba"),
          create("9ec21066-e7ac-4147-a4e8-1b9ffed437af"),
        ]);
        if (!a.threadId || !b.threadId || a.threadId === b.threadId ||
            a.admissionState !== "accepted" || b.admissionState !== "accepted")
          throw Error("Admission failure " + [a.error?.code ?? a.admissionState,b.error?.code ?? b.admissionState].join(","));
        const pending = await transport.call<Record<string,unknown>,{request:unknown}>({
          kind:"query", scope:{kind:"host"}, domain:NSH_BROWSER_DOMAIN,
          method:NSH_BROWSER_METHODS.next.method, params:{connectionId:state.connectionId},
        });
        if (pending.request) throw Error("Chat creation allocated a WebView");
      }
    } finally {
      adapter.close();
    }
  }
}

function Probe() {
  const result = signal("connect");
  void check((s) => result.set(s)).then(
    () => result.set("Browser verified"),
    (e) => result.set("Browser failed " + result() + " " + String(e)),
  );
  return <Text>{result()}</Text>;
}
mount(() => <Window id="main">{Probe}</Window>);
