import { Text, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { createProductionAdapter } from "./visual/ProductionMatrixApp";

mount(() => {
  const adapter = createProductionAdapter("empty");
  const calls = signal(0);
  let count = 0;
  adapter.refreshShell = async () => { await Promise.resolve(); calls.set(++count); };
  return (
    <Window id="main" title="Wake probe">
      <Text>{"Refreshes " + calls()}</Text>
      <AppShell adapter={adapter} demo={false} />
    </Window>
  );
});
