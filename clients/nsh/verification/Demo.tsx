import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { createDeterministicTestAdapter } from "../transports/localHostTransport";

mount(() => (
  <Window id="main" title="AReaL Harness NSH" defaultSize={{ width: 1120, height: 740 }}>
    <AppShell adapter={createDeterministicTestAdapter()} demo={true} />
  </Window>
));
