import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { DesktopShell } from "../app-shell/DesktopShell";
import { createProductionAdapter } from "./visual/ProductionMatrixApp";
import type { SwarmSnapshot } from "../../client-ts/generated/host-protocol.ts";
import type { SwarmTransport } from "../../client-ts/src/swarm/index.ts";

const host = createProductionAdapter("changes-diff");

const swarmSnapshot: SwarmSnapshot = {
  swarmId: "manifest-guardrail-swarm",
  logicalProjectId: "proj-areal",
  parentThreadId: "thread-chrome",
  title: "Pinned tab manifest probe",
  brief: "Verify exact default production right-pane workbench tabs.",
  plan: "Check canonical 5-tab manifest.",
  status: "open",
  metaRevision: 1,
  eventSeq: 0,
  boardSeq: 0,
  swarmGeneration: 1,
  truncated: false,
  members: [],
  openAsks: [],
};

const swarmTransport: SwarmTransport = {
  generation: "gen-manifest-1",
  allows: () => true,
  listen: () => () => {},
  call: async (method) => {
    if ((method as string) === "swarm.get") return swarmSnapshot as never;
    return { items: [], hasMore: false } as never;
  },
};

host.swarm = () => swarmTransport;

mount(() => (
  <Window id="main" title="ProductionWorkbenchTabManifestProbe" defaultSize={{ width: 1440, height: 900 }}>
    {/* Default production DesktopShell mount: no custom featureRegistryManifest or featureModules. */}
    <DesktopShell adapter={host} demo={false} />
  </Window>
));
