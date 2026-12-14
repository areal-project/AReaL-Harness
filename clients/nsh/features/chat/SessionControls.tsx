import { Scroll, Text, View, effect, signal, untracked } from "nsh";
import { Input } from "nsh/base";
import { ActionButton } from "../../ui-kit/SurfacePrimitives";
import type { ExistingThreadWorkflow } from "./workflows";
import type {
  Interaction,
  Model,
  Permission,
  ReadingSnapshot,
  Review,
  SessionCapabilities,
} from "./types";

export function SessionControls(props: {
  snapshot: () => ReadingSnapshot;
  workflow: ExistingThreadWorkflow;
  caps: SessionCapabilities;
  fail: (message: string) => void;
  pending: (pending: boolean) => void;
}) {
  const { workflow, caps } = props;
  const review = signal<Review | null>(null),
    busy = signal(false),
    stopping = signal("");
  const models = signal<Model[]>([]),
    configuring = signal<number | null>(null);
  const state = props.snapshot;
  const config = () => state().desktop?.configuration;
  const running = () => state().turns.find((t) => t.status === "inProgress");
  const pending = () => state().desktop?.interactions?.filter((i) => i.status === "pending") ?? [];
  let answers: Record<string, string> = {};
  let selection = "";
  effect(() => {
    const s = state();
    const key = JSON.stringify([s.generation, s.freshness, pending()]);
    untracked(() => {
      if (selection !== key) {
        selection = key;
        review.set(null);
        answers = {};
      }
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
      props.fail(String(e));
    } finally {
      busy.set(false);
    }
  }
  async function inspect(item: Interaction) {
    const key = selection;
    review.set(null);
    answers = {};
    const detail = await workflow
      .actions()
      ?.review({ turnId: item.turnId, interactionId: item.requestId });
    if (detail && selection === key) review.set(detail);
  }
  function respond(detail: Review, answer: "allowOnce" | "deny" | Record<string, string>) {
    void perform(async () => {
      const item = pending().find(
        (i) => i.requestId === detail.interactionId && i.turnId === detail.turnId,
      );
      if (!item || review() !== detail) return;
      review.set(null);
      try {
        await workflow.actions()?.respond(detail, answer);
      } catch (e) {
        if (String(e).includes("TARGET_CHANGED")) await inspect(item);
        throw e;
      }
    });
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
    <View>
      {() => {
        const turn = running(),
          cfg = config(),
          receipt = state().receipt;
        return (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 4,
            }}
          >
            {receipt?.outcome === "accepted" ? (
              <Text>
                {receipt.queueItemId
                  ? "Queued · " + receipt.queueItemId
                  : "Accepted · " + (receipt.turnId ?? "")}
              </Text>
            ) : null}
            {receipt?.outcome === "rejected" ? <Text>{receipt.message}</Text> : null}
            {stopping() ? (
              <Text>Interrupt requested · awaiting terminal state</Text>
            ) : turn && caps.canInterrupt ? (
              <ActionButton
                label="Interrupt"
                disabled={!workflow.actions() || busy()}
                onPress={() =>
                  void perform(async () => {
                    stopping.set(turn.id);
                    try {
                      await workflow.actions()!.interrupt(turn.id);
                    } catch (e) {
                      props.fail(String(e));
                    }
                  })
                }
              />
            ) : null}
            {cfg && !cfg.readOnly && caps.canSend && workflow.actions() ? (
              <ActionButton
                label={
                  configuring() !== null
                    ? "Waiting for configuration…"
                    : (cfg.model?.modelId ?? "Model") +
                      " · " +
                      (cfg.options?.permissionPreset ?? "Permissions")
                }
                disabled={busy() || configuring() !== null}
                onPress={() =>
                  void perform(async () =>
                    models.set(models().length ? [] : await workflow.actions()!.models()),
                  )
                }
              />
            ) : null}
            {models().map((model) => (
              <ActionButton
                label={model.providerId + " / " + model.modelId}
                onPress={() => configure({ model })}
              />
            ))}
            {models().length
              ? (["ask", "autoReview", "fullAccess"] as const).map((permissionPreset) => (
                  <ActionButton
                    label={permissionPreset}
                    onPress={() => configure({ options: { permissionPreset } })}
                  />
                ))
              : null}
            {pending().map((item) => (
              <ActionButton
                label={"Review " + (item.tool ?? item.kind)}
                disabled={!caps.canApprove || busy() || !workflow.actions()}
                onPress={() => void perform(() => inspect(item))}
              />
            ))}
          </View>
        );
      }}
      {() => {
        const detail = review();
        if (!detail) return null;
        const questions = detail.body.questions;
        return (
          <Scroll style={{ maxHeight: 180 }}>
            <View>
              <Text>{JSON.stringify(detail.body, null, 2)}</Text>
              {questions?.length ? (
                <View>
                  {questions.map((q) => (
                    <Input
                      placeholder={q.question}
                      onChange={(e) => {
                        answers[q.id] = e.value;
                      }}
                    />
                  ))}
                  <ActionButton label="Reply" onPress={() => respond(detail, answers)} />
                </View>
              ) : (
                <View style={{ flexDirection: "row" }}>
                  <ActionButton label="Allow once" onPress={() => respond(detail, "allowOnce")} />
                  <ActionButton label="Deny" onPress={() => respond(detail, "deny")} />
                </View>
              )}
            </View>
          </Scroll>
        );
      }}
    </View>
  );
}
