import { Text, View, cleanup, host, keymap, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import {
  ComposerEffortPopoverPanel,
  ComposerModeMenuPanel,
  ComposerModelPopoverPanel,
  ComposerPermissionPanel,
} from "../features/chat/ComposerControls";
import { DecisionCards } from "../features/chat/DecisionCards";
import { ToolEventCard, type ToolEventStores } from "../features/chat/ToolEventCard";
import { Transcript } from "../features/chat/Transcript";
import { UserPromptEditPanel } from "../features/chat/UserPromptEditPanel";
import type { AdvancedSnapshot } from "../features/chat/advancedController";
import { KeyedStore } from "../features/chat/chatFormat";
import { permissionMenu, type Catalog, type Effort } from "../features/chat/composer/catalog";
import { toolEvent } from "../features/chat/projection";
import type { ReadingSnapshot, TimelineItem } from "../features/chat/types";
import { ExistingThreadWorkflow } from "../features/chat/workflows";
import { Sidebar } from "../features/sidebar/Sidebar";
import { projectIndex } from "../features/sidebar/index";
import { DECISION_OWNER, createDecisionFixture, createRichChatFixture } from "./visual/chatStreamFixtures";

function SkeletonScene() {
  const { adapter } = createRichChatFixture();
  const snapshot = signal<ReadingSnapshot>({
    threadId: "cold-thread",
    freshness: "idle",
    canSend: false,
    pendingUnknownCount: 0,
    turns: [],
  });
  return (
    <View class="flex-1 bg-background">
      <View class="flex-row gap-2 p-2">
        <Button
          testID="probe.loadHistory"
          size="xs"
          onPress={() =>
            snapshot.set({
              threadId: "cold-thread",
              freshness: "fresh",
              canSend: true,
              pendingUnknownCount: 0,
              turns: [
                {
                  id: "t1",
                  status: "completed",
                  items: [
                    { id: "u1", type: "userMessage", text: "Loaded prompt" },
                    { id: "a1", type: "agentMessage", text: "Loaded reply" },
                  ],
                },
              ],
            })
          }
        >
          Load
        </Button>
      </View>
      <Transcript
        snapshot={snapshot}
        publish={snapshot.set}
        fail={(msg) => { throw Error(msg); }}
        workflow={new ExistingThreadWorkflow(adapter, "p", "cold-thread")}
        chat={{
          adapter,
          projectId: "p",
          threadId: "cold-thread",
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

function DecisionDockScene() {
  const fixture = createDecisionFixture({ rememberAllowed: true });
  const pendingApproval = {
    requestId: "req-approve-1",
    turnId: "turn-dec-1",
    kind: "approval" as const,
    status: "pending" as const,
    tool: "run_command",
  };
  const pendingQuestion = {
    requestId: "req-question-2",
    turnId: "turn-dec-1",
    kind: "question" as const,
    status: "pending" as const,
  };
  const snapshot = signal<ReadingSnapshot>({
    threadId: DECISION_OWNER.threadId,
    freshness: "idle",
    canSend: true,
    pendingUnknownCount: 0,
    generation: 1,
    turns: [],
    desktop: { interactions: [pendingApproval] },
  });
  const workflow = new ExistingThreadWorkflow(
    fixture.adapter,
    DECISION_OWNER.projectId,
    DECISION_OWNER.threadId,
  );
  let includeSecond = false;
  void workflow.open((next) =>
    snapshot.set({
      ...next,
      desktop: {
        ...next.desktop,
        interactions: includeSecond ? [pendingApproval, pendingQuestion] : [pendingApproval],
      },
    }),
  );
  return (
    <View class="flex-1 p-4 gap-3 bg-background">
      <Button
        testID="probe.addDecision"
        size="xs"
        onPress={() => {
          includeSecond = true;
          snapshot.set({
            ...snapshot(),
            desktop: { ...snapshot().desktop, interactions: [pendingApproval, pendingQuestion] },
          });
        }}
      >
        Add pending decision
      </Button>
      <DecisionCards
        snapshot={snapshot}
        workflow={workflow}
        caps={{
          canSend: true,
          canApprove: true,
          canInterrupt: true,
          canCheckReceipt: true,
          canLoadHistory: false,
        }}
        fail={(msg) => { throw Error(msg); }}
      />
    </View>
  );
}

function PopoversScene() {
  const activePopover = signal<"none" | "model" | "effort" | "permission" | "mode">("none");
  const selectedModel = signal({ providerId: "anthropic", modelId: "claude-opus-4-6" });
  const selectedEffort = signal<Effort | "default">("medium");
  const selectedPerm = signal<"ask" | "autoReview" | "fullAccess">("ask");
  const planActive = signal(false);
  const goalActive = signal(false);
  const log = signal<string[]>([]);
  const push = (entry: string) => log.set([...log(), entry]);

  const supportedParams = {
    temperature: false,
    maxOutputTokens: true,
    contextWindowTokens: true,
    reasoningEffort: true,
    reasoningSummary: true,
    serviceTier: false,
  };
  const models: Catalog["models"] = [
    {
      providerId: "openai",
      providerName: "OpenAI",
      modelId: "gpt-5.4",
      displayName: "GPT-5.4",
      reasoningEffortOptions: ["low", "medium", "high"],
      supportedParams: { ...supportedParams, serviceTier: true },
      available: true,
    },
    {
      providerId: "openai",
      providerName: "OpenAI",
      modelId: "gpt-5.4-mini",
      displayName: "GPT-5.4 Mini",
      reasoningEffortOptions: ["low", "medium", "high"],
      supportedParams,
      available: true,
    },
    {
      providerId: "openai",
      providerName: "OpenAI",
      modelId: "gpt-disabled",
      displayName: "GPT Disabled",
      reasoningEffortOptions: [],
      supportedParams,
      available: false,
      unavailableReason: "missingKey",
    },
    ...Array.from({ length: 12 }, (_, idx) => ({
      providerId: "google",
      providerName: "Google",
      modelId: `gemini-2-${idx}`,
      displayName: `Gemini 2.${idx}`,
      reasoningEffortOptions: ["low", "medium", "high"],
      supportedParams,
      available: true,
    })),
    {
      providerId: "anthropic",
      providerName: "Anthropic",
      modelId: "claude-sonnet-4-6",
      displayName: "Claude Sonnet 4.6",
      reasoningEffortOptions: ["low", "medium", "high"],
      supportedParams,
      available: true,
    },
    {
      providerId: "anthropic",
      providerName: "Anthropic",
      modelId: "claude-opus-4-6",
      displayName: "Claude Opus 4.6",
      reasoningEffortOptions: ["low", "medium", "high"],
      supportedParams,
      available: true,
    },
  ];
  const catalog: Catalog = {
    projectId: "proj-popover",
    gatewayGeneration: "gw-1",
    grantRevision: 1,
    models,
  };

  return (
    <View class="flex-1 p-4 gap-3 bg-background">
      <View class="flex-row gap-2">
        <Button testID="open.model" size="xs" onPress={() => activePopover.set("model")}>Model</Button>
        <Button testID="open.effort" size="xs" onPress={() => activePopover.set("effort")}>Effort</Button>
        <Button testID="open.permission" size="xs" onPress={() => activePopover.set("permission")}>Permission</Button>
        <Button testID="open.mode" size="xs" onPress={() => activePopover.set("mode")}>Mode</Button>
      </View>
      <Text testID="popover.log">{log().join("|")}</Text>

      <ComposerModelPopoverPanel
        open={() => activePopover() === "model"}
        catalogState={() => ({ kind: "ready", catalog })}
        selection={() => ({
          model: selectedModel(),
          effort: selectedEffort(),
          tier: "default",
        })}
        onRetry={() => {}}
        onSelect={(row) => {
          selectedModel.set({ providerId: row.providerId, modelId: row.modelId });
          push(`model:${row.providerId}.${row.modelId}`);
          activePopover.set("none");
        }}
        onClose={() => activePopover.set("none")}
      />

      <ComposerEffortPopoverPanel
        open={() => activePopover() === "effort"}
        catalog={() => catalog}
        selection={() => ({
          model: selectedModel(),
          effort: selectedEffort(),
          tier: "default",
        })}
        onSelect={(_row, effort) => {
          selectedEffort.set(effort);
          push(`effort:${effort}`);
        }}
        onClose={() => activePopover.set("none")}
      />

      <ComposerPermissionPanel
        open={() => activePopover() === "permission"}
        value={() => selectedPerm()}
        menu={() =>
          permissionMenu(
            undefined,
            { permissions: { fullAccessAvailable: true } },
            false,
          )
        }
        onSelect={(preset) => {
          selectedPerm.set(preset);
          push(`perm:${preset}`);
          activePopover.set("none");
        }}
        onClose={() => activePopover.set("none")}
      />

      <ComposerModeMenuPanel
        open={() => activePopover() === "mode"}
        planActive={() => planActive()}
        goalActive={() => goalActive()}
        restrictions={() => ({})}
        entries={() => [
          { kind: "command", id: "compact", label: "Compact" },
          { kind: "skill", id: "review", label: "Code Review", description: "Audit changes" },
        ]}
        choose={(item) => push(`mode:${item.kind}:${item.id}`)}
        onTogglePlan={(next) => {
          planActive.set(next);
          push(`plan:${next}`);
        }}
        onToggleGoal={(next) => {
          goalActive.set(next);
          push(`goal:${next}`);
        }}
        onClose={() => activePopover.set("none")}
      />
    </View>
  );
}

function EditAndToolScene() {
  const { adapter } = createRichChatFixture();
  const workflow = new ExistingThreadWorkflow(adapter, "p", "t");
  const stores: ToolEventStores = {
    expandedTools: new KeyedStore<boolean>(),
    toolDetails: new KeyedStore(),
    toolDiffs: new KeyedStore(),
    rawRecords: new KeyedStore<boolean>(),
  };
  const draftText = signal("");
  const withAttachment = signal(true);
  const submitted = signal(0);

  const itemWithAttachment = {
    id: "u-att",
    type: "userMessage",
    text: "",
    content: [
      { type: "image", url: "file:///tmp/photo.png", name: "photo.png" },
    ],
  } as unknown as TimelineItem;

  const itemPlain = {
    id: "u-plain",
    type: "userMessage",
    text: "",
    content: [{ type: "text", text: "" }],
  } as unknown as TimelineItem;

  const editSnapshot = (): AdvancedSnapshot =>
    ({
      editableItemId: withAttachment() ? "u-att" : "u-plain",
      editDisabled: false,
      edit: {
        itemId: withAttachment() ? "u-att" : "u-plain",
        text: draftText(),
        expectedTurnId: "t1",
        expectedConfigRevision: 1,
      },
      operations: [],
      forkable: [],
      feedback: [],
      reads: {},
      usage: [],
      references: [],
      trajectoryTurns: new Set<string>(),
      rail: [],
    }) as unknown as AdvancedSnapshot;

  const tool404 = toolEvent({
    id: "tool-404",
    callId: "call-404",
    type: "dynamicToolCall",
    tool: "web_fetch",
    status: "completed",
    success: false,
    text: "",
    arguments: { url: "https://example.com/missing" },
    contentItems: [{ type: "text", text: JSON.stringify({ status: 404, error: "Not Found" }) }],
  });

  const tool429 = toolEvent({
    id: "tool-429",
    callId: "call-429",
    type: "dynamicToolCall",
    tool: "http_request",
    status: "failed",
    success: false,
    text: "",
    arguments: { url: "https://api.example.com/v1" },
    execution: { outcome: "failed", error: { statusCode: 429, message: "Too Many Requests" } },
  });

  return (
    <View class="flex-1 p-4 gap-4 bg-background">
      <View class="flex-row gap-2">
        <Button testID="probe.toggleAttachment" size="xs" onPress={() => withAttachment.set(!withAttachment())}>
          Toggle attachment
        </Button>
        <Text testID="probe.editSubmitted">{`submitted=${submitted()}`}</Text>
      </View>
      {() => (
        <UserPromptEditPanel
          item={withAttachment() ? itemWithAttachment : itemPlain}
          snapshot={editSnapshot}
          onChange={(value) => draftText.set(value)}
          onCancel={() => {}}
          onSubmit={() => submitted.set(submitted() + 1)}
          onCheckStatus={() => {}}
        />
      )}
      <ToolEventCard turnId="t1" tool={tool404} workflow={workflow} stores={stores} />
      <ToolEventCard turnId="t1" tool={tool429} workflow={workflow} stores={stores} />
    </View>
  );
}

function TranscriptGuardsScene() {
  const { adapter } = createRichChatFixture();
  const popupOpen = signal(false);
  const snapshot = signal<ReadingSnapshot>({
    threadId: "thread-guards",
    freshness: "fresh",
    pendingUnknownCount: 0,
    canSend: true,
    turns: Array.from({ length: 18 }, (_, i) => ({
      id: String(i),
      status: "completed",
      items: [{ id: `m-${i}`, type: "agentMessage", text: `Line ${i}` }],
    })),
  });

  const appendLocal = () => {
    const s = snapshot();
    snapshot.set({
      ...s,
      turns: [
        ...s.turns,
        {
          id: "18",
          status: "inProgress",
          items: [
            { id: "u-18", type: "userMessage", text: "Prompt 18" },
            { id: "local", type: "agentMessage", text: "Hi" },
          ],
        },
      ],
    });
  };

  const promoteServer = () => {
    const s = snapshot();
    const turns = s.turns.slice();
    const tail = turns[turns.length - 1];
    turns[turns.length - 1] = {
      ...tail,
      status: "completed",
      items: [
        { id: "u-18", type: "userMessage", text: "Prompt 18" },
        { id: "server", type: "agentMessage", text: "Hi there" },
      ],
    };
    snapshot.set({ ...s, turns });
  };

  const appendSecondReply = () => {
    const s = snapshot();
    snapshot.set({
      ...s,
      turns: [
        ...s.turns,
        {
          id: "19",
          status: "completed",
          items: [
            { id: "u-19", type: "userMessage", text: "Prompt 19" },
            { id: "server-2", type: "agentMessage", text: "Second reply" },
          ],
        },
      ],
    });
  };

  return (
    <View class="flex-1 bg-background">
      <View class="flex-row gap-2 p-2">
        <Button testID="probe.local" size="xs" onPress={appendLocal}>Local</Button>
        <Button testID="probe.promote" size="xs" onPress={promoteServer}>Promote</Button>
        <Button testID="probe.second" size="xs" onPress={appendSecondReply}>Second</Button>
        <Button testID="probe.togglePopup" size="xs" onPress={() => popupOpen.set(!popupOpen())}>Popup</Button>
      </View>
      <Transcript
        snapshot={snapshot}
        publish={snapshot.set}
        fail={(msg) => { throw Error(msg); }}
        composerPopup={() => popupOpen()}
        workflow={new ExistingThreadWorkflow(adapter, "p", "thread-guards")}
        chat={{
          adapter,
          projectId: "p",
          threadId: "thread-guards",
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

function StaleRenameScene() {
  const title = signal("Before");
  const result = signal("idle");
  const groups = () =>
    projectIndex(
      [
        {
          projectId: "p",
          alias: { sourceId: "src", projectId: "owner" },
          summaries: { items: [{ id: "t", name: title() }] },
        },
      ],
      [],
    );
  cleanup(keymap.bind("mod+u", () => title.set("Updated"), { when: "always" }));
  return (
    <View class="flex-1 bg-background">
      <Text testID="probe.renameResult">{result()}</Text>
      <Sidebar
        groups={groups()}
        nativeRowMenu
        active={{ projectId: "p", threadId: "t" }}
        select={() => {}}
        actions={["Search", "New"].map((label) => ({ label, shortcut: "", onSelect: () => {} }))}
        open={false}
        close={() => {}}
        manage
        busy=""
        change={(change) => {
          if (change.operation === "renameThread") result.set("Submitted:" + change.title);
        }}
      />
    </View>
  );
}

mount(() => {
  const scene = String(host.params?.scene ?? "skeleton");
  return (
    <Window id="main" title="A3 Polish Probe" defaultSize={{ width: 920, height: 640 }}>
      {scene === "skeleton" ? (
        <SkeletonScene />
      ) : scene === "decision" ? (
        <DecisionDockScene />
      ) : scene === "popovers" ? (
        <PopoversScene />
      ) : scene === "edit-and-tool" ? (
        <EditAndToolScene />
      ) : scene === "transcript-guards" ? (
        <TranscriptGuardsScene />
      ) : (
        <StaleRenameScene />
      )}
    </Window>
  );
});
