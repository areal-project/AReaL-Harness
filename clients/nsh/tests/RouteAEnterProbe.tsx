import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { BrowserPane } from "../features/browser/BrowserPane";
import { Viewport, type Preview, type Request } from "../features/browser/viewport";
import { SurfaceButton } from "../ui-kit/SurfacePrimitives";

const target = { projectId: "proj-ra", threadId: "thread-ra", serviceGeneration: "svc-ra" };
const page = { target, sessionId: "session-ra", providerGeneration: "prov-ra", pageId: "page-ra" };
const fence = { page, pageGeneration: 1, documentGeneration: 1, controlEpoch: 1 };

export function mountRouteAEnterProbe() {
  const rpcLog = signal<string[]>([]);
  const phase = signal<"missing" | "ready">("missing");
  const rpc: Request = async <T,>(
    method: string,
    params: Record<string, unknown>,
    commandId?: string,
  ) => {
    rpcLog.set([...rpcLog(), `${method}:${String(params.op ?? params.url ?? "")}`]);
    if (method === "browser.runtime.status") {
      return {
        phase: phase(),
        canManage: true,
        recoveryAction: phase() === "missing" ? "provisionStore" : undefined,
        digest: "pinned-digest",
        installedVersions: [],
      } as T;
    }
    if (method === "browser.session.subscribe") {
      return {
        subscriptionId: "sub-ra-1",
        sequence: 0,
        state: {
          fence,
          revision: 2,
          owner: "human",
          phase: "ready",
          cleanupConfirmed: false,
        },
        stream: { streamId: "stream-ra", codec: "jpeg", maxBytes: 524288, maxFps: params.maxFps },
      } as T;
    }
    return {
      commandId,
      method,
      op: params.op,
      state: {
        fence,
        revision: 2,
        owner: "human",
        phase: "ready",
        cleanupConfirmed: false,
      },
      submissionUnknown: false,
      admissionState: "accepted",
    } as T;
  };

  const vp = new Viewport(target, rpc, undefined, undefined, true, false);
  const emitPreview = (next: Preview) => {
    vp.onChange?.(next);
  };

  mount(() => (
    <Window id="main" title="RouteA Enter Probe" defaultSize={{ width: 640, height: 640 }}>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row", gap: 6, padding: 6 }}>
          <SurfaceButton
            testID="probe.set.human.frozen"
            label="Freeze human"
            onPress={() => {
              phase.set("ready");
              void vp.open("https://example.org").then(() => {
                emitPreview({
                  ...vp.view,
                  picture: {
                    src: "data:image/png;base64,iVBORw0KGgo=",
                    width: 800,
                    height: 600,
                    captureId: "cap-1",
                  },
                });
              });
            }}
          />
          <SurfaceButton
            testID="probe.set.human.live"
            label="Unfreeze human"
            onPress={() => {
              phase.set("ready");
              emitPreview({
                ...vp.view,
                picture: undefined,
              });
            }}
          />
          <Text testID="probe.rpc.log">{() => rpcLog().join("|")}</Text>
        </View>
        <BrowserPane browser={vp} close={() => {}} />
      </View>
    </Window>
  ));
}

mountRouteAEnterProbe();
