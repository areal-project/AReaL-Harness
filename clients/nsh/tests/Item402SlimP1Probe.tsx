import { effect, host, mount, signal, Text, View } from "nsh";
import { Button } from "nsh-longbridge";
import { showsWorking } from "../../client-ts/src/composer-session/index.ts";
import { ChatFeature, type ChatComposerHandle } from "../features/chat/ChatFeature";
import { RichComposer } from "../features/chat/RichComposer";
import { Transcript } from "../features/chat/Transcript";
import { advancedFixtures, fixtureFeedback } from "../features/chat/advancedFixtures";
import type { AdvancedSnapshot } from "../features/chat/advancedController";
import type { ReadingSnapshot } from "../features/chat/types";
import { ExistingThreadWorkflow } from "../features/chat/workflows";
import { createRichChatFixture } from "./visual/chatStreamFixtures";
import { COMPOSER_PROJECT, createActiveComposerFixture } from "./visual/composerFixtures";

function readScene(): string {
  return String(host.params?.scene ?? "footer-calm");
}

function FooterCalmScene() {
  const { adapter, clipboardWriter } = createRichChatFixture();
  const baseAvailability = advancedFixtures.snapshot.availability!;
  const advanced = signal<AdvancedSnapshot>({
    ...advancedFixtures.snapshot,
    availability: { ...baseAvailability, enabled: true, connected: true, opted_in: true },
    feedback: [],
    forkable: ["turn-completed"],
    trajectoryTurns: new Set(["turn-completed", "turn-failed", "turn-interrupted"]),
    usage: [
      {
        turnId: "turn-completed",
        usage: {
          model: { providerId: "openai", modelId: "gpt-6.1-terra" },
          totalTokens: 1450,
          inputTokens: 980,
          cachedInputTokens: 320,
          outputTokens: 470,
          durationMs: 2400,
          generationMs: 2200,
          tokensPerSecond: 61.2,
          partial: false,
          inherited: false,
        },
      },
      {
        turnId: "turn-failed",
        usage: {
          model: { providerId: "openai", modelId: "gpt-6.1-terra" },
          totalTokens: 620,
          inputTokens: 500,
          cachedInputTokens: 0,
          outputTokens: 120,
          durationMs: 1200,
          generationMs: 1100,
          tokensPerSecond: 38.0,
          partial: true,
          inherited: false,
        },
      },
      {
        turnId: "turn-interrupted",
        usage: {
          model: { providerId: "openai", modelId: "gpt-6.1-terra" },
          totalTokens: 410,
          inputTokens: 350,
          cachedInputTokens: 0,
          outputTokens: 60,
          durationMs: 800,
          generationMs: 750,
          tokensPerSecond: 40.5,
          partial: true,
          inherited: false,
        },
      },
    ],
  });
  const snapshot = signal<ReadingSnapshot>({
    threadId: "t-footer-calm",
    freshness: "fresh",
    generation: 1,
    writable: true,
    pendingUnknownCount: 0,
    canSend: true,
    turns: [
      {
        id: "turn-completed",
        status: "completed",
        durationMs: 2400,
        items: [
          { id: "u-completed", type: "userMessage", text: "Summarize the Slim P1 hover footer design." },
          {
            id: "a-completed",
            type: "agentMessage",
            text: "Muted duration and token metadata stay calmly visible at rest while Copy, Fork, Trajectory, and Feedback reveal smoothly on hover or keyboard focus without shifting layout.",
          },
        ],
      },
      {
        id: "turn-failed",
        status: "failed",
        durationMs: 1200,
        error: {
          message: "Upstream request timed out",
          outcome: { code: "timeout" },
        },
        items: [
          { id: "u-failed", type: "userMessage", text: "Run verification check." },
          {
            id: "a-failed",
            type: "agentMessage",
            text: "Partial answer before the upstream timeout.",
          },
        ],
      },
      {
        id: "turn-interrupted",
        status: "interrupted",
        durationMs: 800,
        interruption: "userPause",
        items: [
          { id: "u-interrupted", type: "userMessage", text: "Continue analysis." },
          {
            id: "a-interrupted",
            type: "agentMessage",
            text: "Paused mid-response at your request.",
          },
        ],
      },
    ],
  });

  const noop = () => {};
  return (
    <View class="flex-1 bg-background">
      <View class="flex-row items-center justify-between px-4 py-2 border-b border-border">
        <Text testID="probe.away" class="text-xs text-muted-foreground">
          Slim P1 Assistant Footer Calm Probe
        </Text>
      </View>
      <Transcript
        snapshot={snapshot}
        advanced={{
          snapshot: advanced,
          onBeginEdit: noop,
          onChangeEdit: noop,
          onCancelEdit: noop,
          onSubmitEdit: noop,
          onCheckEditStatus: noop,
          onFork: noop,
          onReadUsage: noop,
          onRate: (target, rating) => {
            advanced.set({
              ...advanced(),
              feedback: [
                ...advanced().feedback.filter(
                  (entry) => !(entry.turnId === target.turnId && entry.itemId === target.itemId),
                ),
                {
                  turnId: target.turnId,
                  itemId: target.itemId,
                  rating,
                  reason: "",
                  draft: {
                    ...fixtureFeedback,
                    turnId: target.turnId,
                    itemId: target.itemId,
                    rating,
                    reason: "",
                    state: "draft",
                    closed: false,
                  },
                },
              ],
            });
          },
          onReasonChange: noop,
          onSubmitFeedback: noop,
          onCheckFeedbackStatus: noop,
          onRetryAvailability: noop,
          onInspectTrajectory: noop,
          onSelectText: noop,
          clearQuote: noop,
          onRowsChange: noop,
          onVisibleRowChange: noop,
          onRetryInherited: noop,
        }}
        publish={snapshot.set}
        fail={noop}
        workflow={new ExistingThreadWorkflow(adapter, "p-calm", "t-footer-calm")}
        chat={{
          adapter,
          projectId: "p-calm",
          threadId: "t-footer-calm",
          clipboardWriter,
          capabilities: {
            canSend: true,
            canInterrupt: true,
            canApprove: true,
            canCheckReceipt: true,
            canLoadHistory: false,
          },
        }}
      />
    </View>
  );
}

function SendKeyLiveScene() {
  const threadId = "thread-sendkey-live";
  const fix = createActiveComposerFixture({
    threadId,
    completedTurns: 1,
  });
  const sendCalls = signal(0);
  const observerHandle = signal<ChatComposerHandle | null>(null);
  const observedFrames: Array<{ draft: string; hasOptimistic: boolean; working: boolean }> = [];
  effect(() => {
    const h = observerHandle();
    if (!h) return;
    const draft = h.draft();
    const snap = h.transcript();
    const optimistic = snap.turns.find((t) => t.id.startsWith("local-"));
    observedFrames.push({
      draft,
      hasOptimistic: Boolean(optimistic),
      working: showsWorking(optimistic?.status),
    });
  });
  let releasePendingSend: (() => void) | null = null;

  const origSendTurn = fix.host.sendTurn;
  fix.host.sendTurn = async (request) => {
    sendCalls.set(sendCalls() + 1);
    await new Promise<void>((resolve) => {
      releasePendingSend = resolve;
    });
    return origSendTurn(request);
  };
  const origSend = fix.host.composerSend!;
  fix.host.composerSend = async (identity, commandId, params) => {
    sendCalls.set(sendCalls() + 1);
    await new Promise<void>((resolve) => {
      releasePendingSend = resolve;
    });
    return origSend(identity, commandId, params);
  };

  return (
    <View class="flex-1 bg-background">
      <View class="flex-row items-center gap-2 px-3 py-1.5 border-b border-border">
        <Button
          size="xs"
          variant="outline"
          testID="probe.releaseSend"
          onPress={() => {
            const fn = releasePendingSend;
            releasePendingSend = null;
            fn?.();
          }}
        >
          Release Send
        </Button>
        <Text testID="probe.counts" class="flex-1 min-w-0 text-xs text-muted-foreground">
          {() => {
            const h = observerHandle();
            if (h) {
              h.draft();
              h.transcript();
            }
            return JSON.stringify({ sends: sendCalls(), frames: observedFrames });
          }}
        </Text>
      </View>
      <View class="flex-1 min-h-0">
        <ChatFeature
          demo={false}
          adapter={fix.host}
          host={fix.host}
          projectId={COMPOSER_PROJECT.projectId}
          threadId={threadId}
          onComposerObserver={observerHandle.set}
          capabilities={{
            canSend: true,
            canInterrupt: true,
            canApprove: true,
            canLoadHistory: false,
            canCheckReceipt: true,
          }}
        />
      </View>
    </View>
  );
}

function SendKeyGuardOnlyScene() {
  const draft = signal("");
  const submits = signal<string[]>([]);
  const composing = signal(false);
  return (
    <View class="flex-1 bg-background p-4 gap-3">
      <Text testID="guard.stats" class="text-xs text-foreground">
        {() => JSON.stringify({ submits: submits(), draft: draft(), composing: composing() })}
      </Text>
      <RichComposer
        testID="guard.input"
        value={draft}
        change={(text) => draft.set(text)}
        composing={(active) => composing.set(active)}
        submit={() => {
          // Intentionally keep draft uncleared (simulates async path) to prove rapid double-Enter dedup!
          submits.set([...submits(), draft()]);
        }}
      />
    </View>
  );
}

mount(() => {
  const scene = readScene();
  if (scene === "sendkey-live") return <SendKeyLiveScene />;
  if (scene === "sendkey-guard") return <SendKeyGuardOnlyScene />;
  return <FooterCalmScene />;
});
