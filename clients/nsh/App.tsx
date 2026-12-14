import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { SessionBridge } from "areal-nsh-native";
import { AppShell } from "./app-shell/AppShell";
import { createOrdinaryHostWsAdapter } from "./transports/localHostTransport";

function App() {
  const adapter = createOrdinaryHostWsAdapter(async () => {
    if (process.env.AREAL_NSH_TICKET_FILE)
      return JSON.parse(new SessionBridge().readLocalHostTicket());
    const result = JSON.parse(await SessionBridge.connectHost());
    if (result.requestId && /^[a-f0-9-]{36}$/.test(result.requestId))
      throw Error(
        `Pair within 120s: areal host web approve ${result.requestId} --scope observe,submit`,
      );
    return result;
  });
  return <AppShell adapter={adapter} demo={false} />;
}

mount(() => (
  <Window id="main" title="AReaL Harness NSH" defaultSize={{ width: 1120, height: 740 }}>
    <App />
  </Window>
));
