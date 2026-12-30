import { Text, View, cleanup, colorScheme, host, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Badge, Button, Card, CardContent, ScrollArea, Separator } from "nsh-longbridge";
import { WINDOW_BACKDROP } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { createAdvancedChat, type AdvancedSnapshot } from "../../features/chat/advancedController";
import {
  advancedFixtures,
  fixtureFeedback,
  fixtureTranscript,
  fixtureTurn,
} from "../../features/chat/advancedFixtures";
import { promptText } from "../../features/chat/advancedProjection";
import type { ShellHostAdapter } from "../../features/chat/types";
import {
  ForkActionButton,
  ForkErrorNotice,
  ForkUnknownNotice,
  InheritedTurnsHeader,
} from "../../features/chat/ForkActionAndInheritedHeader";
import { ModelTrajectoryInspector } from "../../features/chat/ModelTrajectoryInspector";
import {
  ComposerQuoteReferences,
  SelectionQuoteBar,
} from "../../features/chat/SelectionQuoteBar";
import { TurnNavigationRail } from "../../features/chat/TurnNavigationRail";
import { TurnUsagePopover } from "../../features/chat/TurnUsagePopover";
import { UserFeedbackBar } from "../../features/chat/UserFeedbackBar";
import {
  UserPromptEditPanel,
  UserPromptEditTrigger,
} from "../../features/chat/UserPromptEditPanel";

export type ChatAdvancedSceneId =
  | "chat-advanced-edit-fork"
  | "chat-advanced-usage-feedback-rail"
  | "chat-advanced-trajectory-quote";

const noop = () => {};

/**
 * 场景 1：`chat-advanced-edit-fork`
 * 复用 Stage A `advancedFixtures`：顶部冻结继承轮次只读区 + 分隔线 + 用户消息编辑态与 UNKNOWN 核对横幅 + 分叉入口。
 */
export function ChatAdvancedEditForkScene() {
  const inherited = fixtureTranscript.turns.filter((turn) => Boolean(turn.inheritedFrom));
  const ownTurn = fixtureTurn;
  const userItem = ownTurn.items.find((item) => item.type === "userMessage");
  const answerItem = ownTurn.items.find((item) => item.type === "agentMessage");

  return (
    <View
      testID="scene.chat-advanced-edit-fork"
      style={{
        flex: 1,
        backgroundColor: surfacePalette(colorScheme()).bg,
        padding: tokens.spacing.lg,
      }}
    >
      <ScrollArea style={{ flex: 1 }}>
        <View style={{ maxWidth: 768, width: "100%", alignSelf: "center", gap: tokens.spacing.md }}>
          <InheritedTurnsHeader turns={() => inherited} defaultExpanded />

          <UserPromptEditPanel
            item={userItem}
            snapshot={() => advancedFixtures.snapshot}
            onChange={noop}
            onCancel={noop}
            onSubmit={noop}
            onCheckStatus={noop}
          />

          <Card
            style={{
              backgroundColor: surfacePalette(colorScheme()).surface,
              borderColor: surfacePalette(colorScheme()).border,
              borderWidth: 1,
              borderRadius: tokens.radius.md,
            }}
          >
            <CardContent style={{ padding: tokens.spacing.md, gap: tokens.spacing.sm }}>
              <Text style={{ fontSize: tokens.typography.body, color: surfacePalette(colorScheme()).text }}>
                {answerItem?.text ?? ""}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
                <ForkActionButton
                  turnId={ownTurn.id}
                  snapshot={() => advancedFixtures.snapshot}
                  onFork={noop}
                />
                <Badge variant="outline">Own turn · completed</Badge>
              </View>
            </CardContent>
          </Card>
        </View>
      </ScrollArea>
    </View>
  );
}

/**
 * 场景 2：`chat-advanced-usage-feedback-rail`
 * 复用 Stage A `advancedFixtures`：单轮用量弹层（模型/Token/缓存/耗时/tok/s）+ 反馈点赞/理由草稿 + 右侧轮次导轨。
 */
export function ChatAdvancedUsageFeedbackRailScene() {
  const ownTurn = fixtureTurn;
  const userItem = ownTurn.items.find((item) => item.type === "userMessage");
  const answerItem = ownTurn.items.find((item) => item.type === "agentMessage");

  return (
    <View
      testID="scene.chat-advanced-usage-feedback-rail"
      style={{
        flex: 1,
        flexDirection: "row",
        backgroundColor: surfacePalette(colorScheme()).bg,
      }}
    >
      <View style={{ flex: 1, padding: tokens.spacing.lg }}>
        <ScrollArea style={{ flex: 1 }}>
          <View style={{ maxWidth: 720, width: "100%", alignSelf: "center", gap: tokens.spacing.md }}>
            <View style={{ alignItems: "flex-end", width: "100%" }}>
              <View
                style={{
                  borderRadius: 18,
                  backgroundColor: surfacePalette(colorScheme()).userBubble,
                  paddingLeft: 14,
                  paddingRight: 14,
                  paddingTop: 10,
                  paddingBottom: 10,
                }}
              >
                <Text
                  style={{
                    fontSize: tokens.typography.body,
                    color: surfacePalette(colorScheme()).text,
                  }}
                >
                  {promptText(userItem)}
                </Text>
              </View>
            </View>

            <View style={{ gap: tokens.spacing.sm }}>
              <Text
                style={{
                  fontSize: tokens.typography.body,
                  lineHeight: 22,
                  color: surfacePalette(colorScheme()).text,
                }}
              >
                {answerItem?.text ?? ""}
              </Text>

              <View
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  flexWrap: "wrap",
                  gap: tokens.spacing.md,
                }}
              >
                <TurnUsagePopover
                  turnId={ownTurn.id}
                  usage={() =>
                    advancedFixtures.snapshot.usage.find((entry) => entry.turnId === ownTurn.id)
                      ?.usage
                  }
                  defaultOpen
                />
                <UserFeedbackBar
                  target={{ turnId: ownTurn.id, itemId: answerItem?.id ?? "answer" }}
                  snapshot={() => advancedFixtures.snapshot}
                  onRate={noop}
                  onReasonChange={noop}
                  onSubmit={noop}
                  onCheckStatus={noop}
                />
              </View>
            </View>
          </View>
        </ScrollArea>
      </View>

      <TurnNavigationRail
        rail={() => advancedFixtures.snapshot.rail}
        activeTurnId={() => advancedFixtures.snapshot.active}
        onJump={noop}
      />
    </View>
  );
}

/**
 * 场景 3：`chat-advanced-trajectory-quote`
 * 复用 Stage A `advancedFixtures`：划词引用浮层 + Composer 引用芯片 + 模型轨迹检查器（思考/工具调用与结果/上传状态）。
 */
export function ChatAdvancedTrajectoryQuoteScene() {
  const quotePart = advancedFixtures.snapshot.quote?.part;
  const attachedRefs = quotePart ? [{ ...quotePart, id: "fixture-ref-1" }] : [];

  return (
    <View
      testID="scene.chat-advanced-trajectory-quote"
      style={{
        flex: 1,
        flexDirection: "row",
        backgroundColor: surfacePalette(colorScheme()).bg,
        padding: tokens.spacing.md,
        gap: tokens.spacing.md,
      }}
    >
      <View style={{ flex: 1, gap: tokens.spacing.md }}>
        <SelectionQuoteBar
          quote={() => advancedFixtures.snapshot.quote}
          onAddReference={noop}
          onAskInSide={noop}
          onDismiss={noop}
        />

        <Card
          style={{
            backgroundColor: surfacePalette(colorScheme()).surface,
            borderColor: surfacePalette(colorScheme()).border,
            borderWidth: 1,
            borderRadius: tokens.radius.md,
          }}
        >
          <CardContent style={{ padding: tokens.spacing.md, gap: tokens.spacing.sm }}>
            <Text
              style={{
                fontSize: tokens.typography.body,
                lineHeight: 22,
                color: surfacePalette(colorScheme()).text,
              }}
            >
              {fixtureTurn.items[3]?.text ?? ""}
            </Text>
          </CardContent>
        </Card>

        <Separator />

        <ComposerQuoteReferences
          references={() => attachedRefs}
          defaultExpanded
          onRemove={noop}
        />
      </View>

      <ModelTrajectoryInspector
        trajectory={() => advancedFixtures.trajectory}
        records={() => advancedFixtures.snapshot.trajectory}
        onRefresh={noop}
        onClose={noop}
      />
    </View>
  );
}

export const CHAT_ADVANCED_SCENES = [
  {
    id: "chat-advanced-edit-fork" as const,
    title: "Chat Advanced · Edit & Fork",
    component: ChatAdvancedEditForkScene,
  },
  {
    id: "chat-advanced-usage-feedback-rail" as const,
    title: "Chat Advanced · Usage, Feedback & Rail",
    component: ChatAdvancedUsageFeedbackRailScene,
  },
  {
    id: "chat-advanced-trajectory-quote" as const,
    title: "Chat Advanced · Trajectory & Quote",
    component: ChatAdvancedTrajectoryQuoteScene,
  },
] as const;

/** 供纯 TS UI 回归测试驱动的真实 `createAdvancedChat` 交互探针（零 `areal-nsh-native` 依赖）。 */
function InteractiveAdvancedProbe(props: { mode: string }) {
  const identity = {
    threadId: "thread",
    projectId: "project",
    subscriptionId: "sub",
    gatewayGeneration: `g-${props.mode}`,
    serviceGeneration: "s",
    connectionId: "c",
    sequence: 0,
  };
  const owner = {
    identity,
    hostId: `probe-${props.mode}`,
    principal: "local",
    alias: { projectId: "alias", sourceId: "source" },
  };
  const writeCount = signal(0);
  const reconcileCount = signal(0);
  const lastJumpText = signal("");
  const lastHandoffText = signal("");
  const lastSideQuoteText = signal("");
  const quoteFeedback = signal<string | undefined>(undefined);
  const inspectedTurn = signal<string | null>(props.mode === "probe-trajectory" ? "turn" : null);

  let lastCommandId = "";
  const isFeedbackUnavailable = props.mode === "probe-feedback-unavailable";

  const mockHost = {
    authority: () => owner,
    composerLive: (ref: typeof identity) => ref === identity,
    request: async () => ({
      ...identity,
      view: "conversation",
      page: {
        snapshotId: "seed-1",
        complete: true,
        nextCursor: null,
        data: [
          {
            sourceThreadId: "parent-thread",
            sourceTurnId: "previous",
            sourceItemId: "initial",
            sourceTurnStatus: "completed",
            turn: { status: "completed" },
            item: { id: "initial", type: "userMessage", text: "Explore the repo" },
          },
        ],
      },
    }),
    workbenchRead: async (method: string, params: Record<string, unknown>) => {
      if (method === "feedback.read" && params.operation === "status") {
        return isFeedbackUnavailable
          ? {
              enabled: true,
              connected: true,
              opted_in: false,
              installation: null,
              account: null,
              destination: null,
            }
          : advancedFixtures.snapshot.availability;
      }
      if (method === "trajectory.read") {
        return {
          records: [
            {
              id: "rec-upload-1",
              turn_id: "turn",
              status: "uploaded",
            },
          ],
        };
      }
      if (method === "desktop.command" && params.command === "reconcile") {
        const nextReconcile = reconcileCount() + 1;
        reconcileCount.set(nextReconcile);
        // editMessage 丢响应后控制器会自动核对一次；首次模拟回执尚未落盘以验证 UI 停留在 UNKNOWN 锁并等待用户点击“检查状态”。
        if (props.mode === "probe-edit-unknown" && nextReconcile === 1) {
          return { outcomes: {} };
        }
        const reqId = String((params.request as Record<string, unknown>).requestId ?? "");
        const isFork =
          props.mode === "probe-fork-inherited" ||
          props.mode === "probe-fork-rejected" ||
          props.mode === "probe-fork-unknown";
        const rpcMethod = isFork ? "areal/thread/fork" : "areal/turn/submit";
        const targetThread = isFork ? "forked-child-thread" : "thread";
        return {
          outcomes: {
            [reqId]: {
              method: rpcMethod,
              threadId: targetThread,
              turnId: "turn-edited-confirmed",
              sourceThreadId: "thread",
              status: "completed",
              accepted: true,
              operation: {
                requestId: reqId,
                method: rpcMethod,
                target: { kind: "thread", threadId: targetThread },
              },
            },
          },
        };
      }
      if (method === "command.read") {
        reconcileCount.set(reconcileCount() + 1);
        const cmdId = String(params.commandId ?? "");
        return {
          commandId: cmdId,
          method: "feedback.command",
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: {
            ...fixtureFeedback,
            rating: "down",
            reason: "Needs cleaner docs",
            state: "submitted",
            receipt: { feedback_id: fixtureFeedback.id, rating: "down" },
          },
        };
      }
      return {};
    },
    workbenchWrite: async (
      method: string,
      params: Record<string, unknown>,
      options: { commandId: string },
    ) => {
      writeCount.set(writeCount() + 1);
      lastCommandId = options.commandId;
      if (method === "desktop.command" && params.command === "editMessage") {
        // 首次模拟丢响应 -> 进入 UNKNOWN 锁（不重发）
        throw Error("transport lost");
      }
      if (method === "desktop.command" && params.command === "fork") {
        if (props.mode === "probe-fork-rejected") {
          throw Object.assign(new Error("COMMAND_FAILED"), {
            code: "COMMAND_FAILED",
            submissionUnknown: false,
            commandId: options.commandId,
            method: "desktop.command",
          });
        }
        if (props.mode === "probe-fork-unknown") {
          throw Error("fork transport lost");
        }
        return {
          commandId: options.commandId,
          method: "desktop.command",
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: { requestId: options.commandId, threadId: "forked-child-thread" },
        };
      }
      if (method === "feedback.command" && params.operation === "prepare") {
        return {
          commandId: options.commandId,
          method: "feedback.command",
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: {
            ...fixtureFeedback,
            rating: params.rating,
            reason: "",
          },
        };
      }
      if (method === "feedback.command" && params.operation === "submit") {
        throw Error("feedback transport lost");
      }
      throw Error(`unexpected write: ${method}`);
    },
  } as unknown as ShellHostAdapter;

  const initial = {
    ...fixtureTranscript,
    conversationKind: props.mode === "probe-fork-inherited" ? "fork" : undefined,
  };
  const controller = createAdvancedChat(mockHost, owner, initial);
  const snap = signal<AdvancedSnapshot>(controller.snapshot());
  const off = controller.subscribe(() => {
    const next = controller.snapshot();
    snap.set(next);
    if (next.handoff) {
      const taken = controller.takeHandoff();
      if (taken) lastHandoffText.set(`handoff:${taken.threadId}`);
    }
  });
  cleanup(() => {
    off();
    controller.dispose();
  });

  if (props.mode === "probe-fork-inherited") {
    void controller.readInherited("seed-1");
  }
  if (props.mode === "probe-feedback" || props.mode === "probe-feedback-unavailable") {
    void controller.readAvailability();
  }
  if (props.mode === "probe-rail") {
    controller.visible(1, true);
  }
  if (props.mode === "probe-quote") {
    controller.select(
      {
        sourceSessionId: "thread",
        sourceRowId: "chat.turn/turn/answer",
        contentType: "assistant",
        text: fixtureTurn.items[3].text,
        startUtf16: 0,
        endUtf16: 14,
      },
      "composer",
    );
  }
  if (props.mode === "probe-trajectory") {
    void controller.readTrajectory("turn");
  }

  return (
    <View
      testID={`probe.root.${props.mode}`}
      style={{
        flex: 1,
        backgroundColor: surfacePalette(colorScheme()).bg,
        padding: tokens.spacing.md,
        gap: tokens.spacing.sm,
      }}
    >
      <Text testID="probe.metrics">
        {() =>
          `writes=${writeCount()};reconciles=${reconcileCount()};edited=${snap().editedTurnId ?? ""};cmd=${lastCommandId ? "yes" : "no"};handoff=${lastHandoffText()};jump=${lastJumpText()};side=${lastSideQuoteText()}`
        }
      </Text>

      {props.mode === "probe-edit-unknown" ? (
        <View style={{ gap: tokens.spacing.sm }}>
          <UserPromptEditTrigger
            itemId="question"
            disabled={() => snap().editDisabled}
            onBeginEdit={() => controller.beginEdit()}
          />
          <UserPromptEditPanel
            item={fixtureTurn.items[0]}
            snapshot={snap}
            onChange={(text) => controller.changeEdit(text)}
            onCancel={() => controller.cancelEdit()}
            onSubmit={() => void controller.submitEdit()}
            onCheckStatus={() => void controller.check("editMessage")}
          />
        </View>
      ) : null}

      {props.mode === "probe-fork-inherited" ||
      props.mode === "probe-fork-rejected" ||
      props.mode === "probe-fork-unknown" ? (
        <View style={{ gap: tokens.spacing.sm }}>
          {props.mode === "probe-fork-inherited" ? (
            <InheritedTurnsHeader
              turns={() => snap().history?.turns ?? []}
              readState={() => snap().reads.history}
              defaultExpanded
            />
          ) : null}
          <ForkUnknownNotice
            snapshot={snap}
            onCheckStatus={() => void controller.check("fork")}
          />
          <ForkErrorNotice
            snapshot={snap}
            onDismiss={() => controller.dismissForkError()}
          />
          <ForkActionButton
            turnId="previous"
            inherited
            snapshot={snap}
            onFork={(id) => void controller.fork(id)}
          />
          <ForkActionButton
            turnId="turn"
            snapshot={snap}
            onFork={(id) => void controller.fork(id)}
          />
        </View>
      ) : null}

      {props.mode === "probe-feedback" || props.mode === "probe-feedback-unavailable" ? (
        <View style={{ gap: tokens.spacing.sm }}>
          <UserFeedbackBar
            target={{ turnId: "previous", itemId: "initial" }}
            inherited
            snapshot={snap}
            onRate={(t, r) => void controller.rate(t, r)}
            onReasonChange={(t, text) => controller.reason(t, text)}
            onSubmit={(t) => void controller.submitFeedback(t)}
            onCheckStatus={() => void controller.check("feedback")}
          />
          <UserFeedbackBar
            target={{ turnId: "turn", itemId: "answer" }}
            snapshot={snap}
            onRate={(t, r) => void controller.rate(t, r)}
            onReasonChange={(t, text) => controller.reason(t, text)}
            onSubmit={(t) => void controller.submitFeedback(t)}
            onCheckStatus={() => void controller.check("feedback")}
          />
        </View>
      ) : null}

      {props.mode === "probe-rail" ? (
        <View style={{ flex: 1, flexDirection: "row", gap: tokens.spacing.md }}>
          <View style={{ flex: 1, gap: tokens.spacing.sm }}>
            <TurnUsagePopover
              turnId="turn"
              usage={() => snap().usage.find((u) => u.turnId === "turn")?.usage}
            />
          </View>
          <TurnNavigationRail
            rail={() => snap().rail}
            activeTurnId={() => snap().active}
            onJump={(id) => {
              const target = controller.jump(id);
              if (target && target.row !== undefined) {
                lastJumpText.set(`${target.turnId}@${target.firstVisibleKey}`);
                controller.visible(target.row, false);
              }
            }}
          />
        </View>
      ) : null}

      {props.mode === "probe-quote" ? (
        <View style={{ gap: tokens.spacing.sm }}>
          <Button
            variant="outline"
            size="xs"
            testID="probe.reselect"
            onPress={() => {
              controller.select(
                {
                  sourceSessionId: "thread",
                  sourceRowId: "chat.turn/turn/answer",
                  contentType: "assistant",
                  text: fixtureTurn.items[3].text,
                  startUtf16: 0,
                  endUtf16: 14,
                },
                "composer",
              );
            }}
          >
            Reselect same text
          </Button>
          <SelectionQuoteBar
            quote={() => snap().quote}
            feedbackCode={quoteFeedback}
            onAddReference={() => {
              const res = controller.addReference();
              quoteFeedback.set(res === "added" ? undefined : res);
            }}
            onAskInSide={() => {
              controller.select(
                {
                  sourceSessionId: "thread",
                  sourceRowId: "chat.turn/turn/answer",
                  contentType: "assistant",
                  text: fixtureTurn.items[3].text,
                  startUtf16: 0,
                  endUtf16: 14,
                },
                "side",
              );
              const q = controller.takeQuote();
              if (q?.firstInput?.text) lastSideQuoteText.set(q.firstInput.text.trim());
            }}
            onDismiss={() => {
              controller.takeQuote();
              quoteFeedback.set(undefined);
            }}
          />
          <ComposerQuoteReferences
            references={() => snap().references}
            defaultExpanded
            onRemove={(ids) => controller.consumeReferences(ids)}
          />
        </View>
      ) : null}

      {props.mode === "probe-trajectory" ? (
        <View style={{ flex: 1 }}>
          <ModelTrajectoryInspector
            trajectory={() => {
              snap();
              const id = inspectedTurn();
              return id ? controller.inspect(id) : undefined;
            }}
            records={() => snap().trajectory}
            readState={() => snap().reads.trajectory}
            onRefresh={() => {
              const id = inspectedTurn();
              if (id) void controller.readTrajectory(id);
            }}
            onClose={() => inspectedTurn.set(null)}
          />
        </View>
      ) : null}
    </View>
  );
}

function ChatAdvancedEntryApp(props: { scene: string }) {
  return (
    <Window
      id="main"
      title={`AReaL Harness · ${props.scene}`}
      backdrop={WINDOW_BACKDROP}
      defaultSize={{ width: 1120, height: 860 }}
    >
      {props.scene === "chat-advanced-edit-fork" ? (
        <ChatAdvancedEditForkScene />
      ) : props.scene === "chat-advanced-usage-feedback-rail" ? (
        <ChatAdvancedUsageFeedbackRailScene />
      ) : props.scene === "chat-advanced-trajectory-quote" ? (
        <ChatAdvancedTrajectoryQuoteScene />
      ) : (
        <InteractiveAdvancedProbe mode={props.scene} />
      )}
    </Window>
  );
}

// 仅在经 `open(..., { host: { params: { scene } } })` 直接启动时挂载；被模块导入时零副作用。
let entryScene: string | undefined;
try {
  const param = host?.params?.scene;
  if (typeof param === "string" && param.length > 0) entryScene = param;
} catch {
  entryScene = undefined;
}
if (entryScene) {
  const activeScene = entryScene;
  mount(() => <ChatAdvancedEntryApp scene={activeScene} />);
}
