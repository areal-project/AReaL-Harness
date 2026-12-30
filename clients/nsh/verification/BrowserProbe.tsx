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
