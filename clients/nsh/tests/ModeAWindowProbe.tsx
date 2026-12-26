import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import type { ModeAPolicy } from "../ext/areal-nsh-native/modeA";
import {
  ManageWindow,
  ManageWindowSession,
  type ModeABinding,
  type ParentConnectionState,
} from "../features/surfaces/ManageWindow";
import {
  onExternalUrlAttempt,
  type ManageSurface,
  type ManageSurfaceTarget,
} from "../features/surfaces/launch";

const ORIGIN = "http://127.0.0.1:41901";

function makeSession(
  target: ManageSurfaceTarget,
  uuid: string,
  onClosed: () => void,
): ManageWindowSession {
  const parent: ParentConnectionState = {
    connectionId: "conn-probe",
    generation: "gen-probe",
    origin: ORIGIN,
  };
  return ManageWindowSession.create({
    target,
    origin: ORIGIN,
    parentConnectionId: parent.connectionId,
    parentGeneration: parent.generation,
    getParentState: () => parent,
    bootstrap: {
      mint: async () => ({ bootstrapGrant: "grant-probe", expiresAt: Date.now() + 15_000 }),
      redeem: async () => ({
        version: 1,
        hostId: "host-probe",
        generation: "gen-probe",
        origin: ORIGIN,
        websocketUrl: "ws://127.0.0.1:41901/host/socket",
        expiresAt: Date.now() + 15_000,
        scopedWsTicket: "ticket-probe",
      }),
      revoke: async () => ({ revoked: true }),
    },
    onRefreshHint: () => {},
    onClosed,
    registerPolicy: (policy: ModeAPolicy): ModeABinding => ({
      props: { incognito: true, allowNavigation: [`${policy.surface}.mode-a.invalid`] },
      revoke: () => {},
    }),
    generateUuid: () => uuid,
  });
}

let seq = 0;
function nextUuid(): string {
  seq += 1;
  return `11111111-1111-4111-8111-${String(seq).padStart(12, "0")}`;
}

export function mountModeAWindowProbe() {
  const externalCount = signal(0);
  const folderCalls = signal(0);
  onExternalUrlAttempt(() => externalCount.set(externalCount() + 1));

  const session = signal<ManageWindowSession | null>(null);
  const openSurface = (surface: ManageSurface) => {
    const prev = session();
    if (prev) void prev.terminate("surface_switch");
    const target: ManageSurfaceTarget =
      surface === "trajectory"
        ? { surface: "trajectory", projectId: "proj-1", threadId: "thread-1" }
        : { surface };
    session.set(
      makeSession(target, nextUuid(), () => {
        // closed
      }),
    );
  };
  openSurface("tasks");

  mount(() => (
    <Window id="main" title="Mode A Window Probe" defaultSize={{ width: 980, height: 700 }}>
      <View style={{ flex: 1 }}>
        <Text testID="probe.external.count">{() => `external=${externalCount()}`}</Text>
        <Text testID="probe.active.surface">
          {() => `surface=${session()?.target.surface ?? "closed"}`}
        </Text>
        <Text testID="probe.folder.calls">{() => `folderCalls=${folderCalls()}`}</Text>
        {() => {
          const current = session();
          if (!current) return null;
          return (
            <ManageWindow
              session={current}
              canTrajectory={true}
              onSwitchSurface={openSurface}
              onChooseProjectlessDirectory={
                current.target.surface === "settings"
                  ? async () => {
                      folderCalls.set(folderCalls() + 1);
                    }
                  : undefined
              }
              onRequestClose={(reason) => {
                void current.terminate(reason);
                session.set(null);
              }}
            />
          );
        }}
      </View>
    </Window>
  ));
}

mountModeAWindowProbe();
