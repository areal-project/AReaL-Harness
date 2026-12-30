import { statusText, tr } from "../../shared/i18n";
import { Text, View, colorScheme, effect, signal, untracked } from "nsh";
import { SurfaceButton } from "../../ui-kit/SurfacePrimitives";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { DecisionCards } from "./DecisionCards";
import type { ExistingThreadWorkflow } from "./workflows";
import type {
  Model,
  Permission,
  ReadingSnapshot,
  SessionCapabilities,
} from "./types";

export {
  ComposerModelTrigger,
  ComposerModelPopoverPanel,
  ComposerEffortTrigger,
  ComposerEffortPopoverPanel,
  ComposerPermissionTrigger,
  ComposerPermissionPanel,
  ComposerModeChips,
  ComposerModeMenuTrigger,
  ComposerModeMenuPanel,
  PlanApprovalBar,
  ContextMeterTrigger,
  ContextMeterPopoverPanel,
  computeContextRingArcs,
  type CatalogLoadState,
  type ContextRingArc,
  type ContextRingGeometry,
  type UsageViewState,
} from "./ComposerControls";

export function SessionControls(props: {
  snapshot: () => ReadingSnapshot;
  workflow: ExistingThreadWorkflow;
  caps: SessionCapabilities;
  fail: (message: string) => void;
  pending: (pending: boolean) => void;
  demo?: boolean;
  sendShortcut?: () => "enter" | "modifier";
  restoreFocus?: () => void;
}) {
  const { workflow, caps } = props;
  const busy = signal(false),
    stopping = signal("");
  const models = signal<Model[]>([]),
    configuring = signal<number | null>(null);
  const state = props.snapshot;
  const config = () => state().desktop?.configuration;
  const running = () => state().turns.find((t) => t.status === "inProgress");

  effect(() => {
    const s = state();
    untracked(() => {
      if (
        s.freshness === "fresh" &&
        s.turns.some(
          (t) =>
            t.id === stopping() &&
            ["completed", "failed", "interrupted", "cancelled"].includes(t.status),
        )
      )
        stopping.set("");
      if (configuring() !== null && (config()?.revision ?? -1) > configuring()!) {
        configuring.set(null);
        props.pending(false);
      }
    });
  });

  async function perform(run: () => Promise<void>) {
    if (busy()) return;
    busy.set(true);
    try {
      await run();
    } catch (e) {
      props.fail(e instanceof Error ? e.message : String(e));
    } finally {
      busy.set(false);
    }
  }

  function configure(values: { model: Model } | { options: { permissionPreset: Permission } }) {
    const revision = config()?.revision;
    if (revision === undefined || configuring() !== null) return;
    void perform(async () => {
      configuring.set(revision);
      props.pending(true);
      models.set([]);
      try {
        await workflow.actions()!.configure(revision, values);
      } catch (e) {
        configuring.set(null);
        props.pending(false);
        throw e;
      }
    });
  }

  return (
    <View style={{ gap: tokens.spacing.xs }}>
      {() => {
        const turn = running(),
          cfg = config(),
          receipt = state().receipt;
        const palette = surfacePalette(colorScheme());
        const showAccepted = Boolean(props.demo && receipt?.outcome === "accepted");
        const showRejected = receipt?.outcome === "rejected";
        const showUnknown = receipt?.outcome === "stillUnknown";
        if (!props.demo && !showRejected && !showUnknown && !stopping()) return null;
        return (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 6,
            }}
          >
            {showAccepted && receipt?.outcome === "accepted" ? (
              <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                {receipt.queueItemId
                  ? tr("Queued · ") + statusText(receipt.queueItemId)
                  : tr("Accepted · ") + statusText(receipt.turnId ?? "")}
              </Text>
            ) : null}
            {showRejected || showUnknown ? (
              <Text
                style={{
                  fontSize: tokens.typography.meta,
                  color: palette.warningText,
                }}
              >
                {showRejected && receipt?.outcome === "rejected"
                  ? statusText(receipt.message)
                  : tr("Previous submission status is unconfirmed. Reconciling before retrying.")}
              </Text>
            ) : null}
            {stopping() ? (
              <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                {tr("Interrupt requested · awaiting terminal state")}
              </Text>
            ) : props.demo && turn && caps.canInterrupt ? (
              <SurfaceButton
                label={tr("Interrupt")}
                disabled={!workflow.actions() || busy()}
                onPress={() =>
                  void perform(async () => {
                    stopping.set(turn.id);
                    try {
                      await workflow.actions()!.interrupt(turn.id);
                    } catch (e) {
                      props.fail(e instanceof Error ? e.message : String(e));
                    }
                  })
                }
              />
            ) : null}
            {props.demo && cfg && !cfg.readOnly && caps.canSend && workflow.actions() ? (
              <SurfaceButton
                label={
                  configuring() !== null
                    ? tr("Waiting for configuration…")
                    : (cfg.model?.modelId ?? tr("Model")) +
                      " · " +
                      (cfg.options?.permissionPreset ?? tr("Permissions"))
                }
                disabled={busy() || configuring() !== null}
                onPress={() =>
                  void perform(async () =>
                    models.set(models().length ? [] : await workflow.actions()!.models()),
                  )
                }
              />
            ) : null}
            {props.demo
              ? models().map((model) => (
                  <SurfaceButton
                    label={model.providerId + " / " + model.modelId}
                    onPress={() => configure({ model })}
                  />
                ))
              : null}
            {props.demo && models().length
              ? (["ask", "autoReview", "fullAccess"] as const).map((permissionPreset) => (
                  <SurfaceButton
                    label={permissionPreset}
                    onPress={() => configure({ options: { permissionPreset } })}
                  />
                ))
              : null}
          </View>
        );
      }}
      <DecisionCards
        snapshot={props.snapshot}
        workflow={workflow}
        caps={caps}
        fail={props.fail}
        sendShortcut={props.sendShortcut}
        restoreFocus={props.restoreFocus}
      />
    </View>
  );
}
