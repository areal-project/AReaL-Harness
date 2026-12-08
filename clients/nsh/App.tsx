import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { SessionBridge } from "areal-nsh-native";
import { AppShell } from "./app-shell/AppShell";
import {
  createDeterministicTestAdapter,
  createOrdinaryHostWsAdapter,
} from "./transports/localHostTransport";

function App() {
  const live = Boolean(process.env.AREAL_NSH_TICKET_FILE);
  const adapter = live
    ? createOrdinaryHostWsAdapter(() => JSON.parse(new SessionBridge().readLocalHostTicket()))
    : createDeterministicTestAdapter();
  return <AppShell adapter={adapter} demo={!live} />;
}

mount(() => (
  <Window id="main" title="AReaL Harness NSH" defaultSize={{ width: 1120, height: 740 }}>
    <App />
  </Window>
));
