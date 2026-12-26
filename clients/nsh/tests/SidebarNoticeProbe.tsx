import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { createMockWorkbenchHost } from "./NativeSettingsTasksProbe";

const host = createMockWorkbenchHost();
const owner = host.authority!()!;
host.authority = () => ({
  ...owner,
  capabilities: {
    ...owner.capabilities,
    diagnostic: "Earlier project startup unresolved. Check its service. d38a50dc-847 · 27303dff",
  },
});
mount(() => (
  <Window id="main" title="Sidebar" defaultSize={{ width: 1120, height: 680 }}>
    <AppShell adapter={host} demo={false} />
  </Window>
));
