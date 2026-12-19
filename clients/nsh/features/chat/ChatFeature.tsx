import { SessionBridge } from "areal-nsh-native";
import { SessionControls } from "./SessionControls";
import { Transcript } from "./Transcript";
import { RichComposer } from "./RichComposer";
import type { Anchor } from "./rows";
import type { Attachment, Upload } from "./types";
import { Send } from "nsh-icon-lucide";
import { computed, effect, type InputRef, Text, View, cleanup, colorScheme, signal } from "nsh";
import { Input } from "nsh/base";
import { ActionButton, StatusPill } from "../../ui-kit/SurfacePrimitives";
import { surfacePalette, tokens } from "../../ui-kit/tokens";
import {
  buildStreamingChunks64KiB,
  buildSyntheticTurns,
  type BenchmarkMetrics,
} from "./benchmarkFixtures";
import { ComposerController } from "./composerState";
import type {
  ChatHostAdapter,
  ReadingSnapshot,
  SessionCapabilities,
  ThreadPersistenceStore,
} from "./types";
import { ExistingThreadWorkflow } from "./workflows";

export type ChatFeatureProps = {
  adapter: ChatHostAdapter;
  projectId: string;
  threadId: string;
  capabilities: SessionCapabilities;
  demo?: boolean;
  richEditorProbe?: boolean;
  findOpen?: boolean;
  onFindClose?: () => void;
  findStepSignal?: { seq: number; direction: "next" | "prev" };
  focusComposerSignal?: number;
  onAnchorChange?: (anchor: Anchor) => void;
  restoreAnchor?: (Anchor & { threadId: string }) | null;
  initialDraft?: string;
  store?: ThreadPersistenceStore;
  onBenchmarkMetrics?: (metrics: BenchmarkMetrics) => void;
};

/**
 * `features/chat` 核心视图：只消费 `timeline + readingState + editor + availableActions`。
 * 禁止直接导入 `app-shell`、传输实现、Electron 或 `core/host`。
 */
export function ChatFeature(props: ChatFeatureProps) {
  const workflow = new ExistingThreadWorkflow(
    props.adapter,
    props.projectId,
    props.threadId,
    undefined,
    props.store,
  );
  const composer = new ComposerController(
    props.initialDraft ?? (props.demo ? "Hello from NSH Stage 1" : ""),
  );
  const snapshot = signal<ReadingSnapshot>(workflow.readSnapshot());
  const composerState = signal(composer.snapshot());
  const error = signal("");
  let input: InputRef | undefined;
  effect(() => {
    if (props.focusComposerSignal) input?.focus();
  });
  const attachments = signal<Attachment[]>([]);
  const picking = signal(false),
    configuring = signal(false);
  const sending = signal(false);
  const benchmark = signal<BenchmarkMetrics>({
    turnCount: 0,
    streaming: false,
  });
  // 仅在流式开关切换时触发按钮挂载/卸载，避免每 16ms 进度更新重建 composer.stop 导致按压事件落到已销毁节点。
  const streaming = computed(() => benchmark().streaming);
  let streamTimer: ReturnType<typeof setInterval> | undefined;
  let demoReplySeq = 0;

  const stopStream = () => {
    if (streamTimer !== undefined) {
      clearInterval(streamTimer);
      streamTimer = undefined;
    }
  };

  const publishBenchmark = (next: BenchmarkMetrics) => {
    benchmark.set(next);
    props.onBenchmarkMetrics?.(next);
  };

  const syncSnapshot = (next: ReadingSnapshot) => {
    snapshot.set(next);
    const prev = benchmark();
    if (prev.turnCount !== next.turns.length) {
      publishBenchmark({ ...prev, turnCount: next.turns.length });
    }
  };

  const persistDraft = (text: string) => {
    void Promise.resolve(
      props.store?.saveDraft(props.projectId, props.threadId, {
        text,
        revision: workflow.currentDraftRevision(),
        attachments: attachments(),
      }),
    ).catch(() => error.set("Could not save draft"));
  };

  let disposed = false;
  const restore = async () => {
    const saved = await props.store?.loadDraft(props.projectId, props.threadId);
    if (!disposed && saved && workflow.currentDraftRevision() === 1) {
      workflow.setDraftRevision(saved.revision);
      attachments.set(saved.attachments ?? []);
      composerState.set(composer.setDraft(saved.text));
    }
    if (disposed) return;
    const state = await workflow.open(syncSnapshot);
    if (!disposed && state.pendingUnknownCount && props.capabilities.canCheckReceipt)
      await workflow.reconcileUnknown(() => {
        composerState.set(composer.setDraft(""));
        attachments.set([]);
        persistDraft("");
      }, syncSnapshot);
  };
  void restore().catch(() => error.set("Could not open conversation"));
  cleanup(() => {
    disposed = true;
    stopStream();
    workflow.dispose();
  });

  const handleLoad1500 = () => {
    stopStream();
    error.set("");
    const turns = buildSyntheticTurns(1500);
    const result = workflow.installSyntheticBenchmark(turns, syncSnapshot);
    publishBenchmark({
      ...benchmark(),
      turnCount: result.turnCount,
      installMs: result.installMs,
      streaming: false,
    });
  };

  const runStream64KiB = (mode: "live" | "burst") => {
    stopStream();
    error.set("");
    const chunks = buildStreamingChunks64KiB(200);
    demoReplySeq += 1;
    const turnId = `bench-stream-turn-${demoReplySeq}`;
    const itemId = `bench-stream-item-${demoReplySeq}`;
    const started = Date.now();
    let wireBytes = 0;
    let chars = 0;

    const userItemId = `${itemId}-u`;
    const first = workflow.applySyntheticPatch(
      {
        turns: [
          {
            id: turnId,
            head: { id: turnId, status: "inProgress" },
            order: [userItemId, itemId],
            items: [
              {
                id: userItemId,
                value: {
                  id: userItemId,
                  type: "userMessage",
                  text:
                    mode === "live"
                      ? "启动 64 KiB (200 步) 实时流式压测，请在输出期间上下滚动或切中文输入法。"
                      : "启动 64 KiB (200 步) 突发吞吐压测。",
                },
              },
              {
                id: itemId,
                value: {
                  id: itemId,
                  type: "agentMessage",
                  text: chunks[0],
                },
              },
            ],
          },
        ],
      },
      syncSnapshot,
    );
    wireBytes += first.wireBytes;
    chars += chunks[0].length;

    if (mode === "burst") {
      for (let i = 1; i < chunks.length; i += 1) {
        const isLast = i === chunks.length - 1;
        const step = workflow.applySyntheticPatch(
          {
            turns: [{ id: turnId, items: [{ id: itemId, textAppend: chunks[i] }] }],
          },
          isLast ? syncSnapshot : undefined,
        );
        wireBytes += step.wireBytes;
        chars += chunks[i].length;
      }
      publishBenchmark({
        ...benchmark(),
        turnCount: snapshot().turns.length,
        streamSteps: chunks.length,
        streamTotalSteps: chunks.length,
        streamMs: Math.max(0, Date.now() - started),
        streamWireBytes: wireBytes,
        streamChars: chars,
        streaming: false,
      });
      return;
    }

    let stepIndex = 1;
    publishBenchmark({
      ...benchmark(),
      turnCount: snapshot().turns.length,
      streamSteps: 1,
      streamTotalSteps: chunks.length,
      streamMs: 0,
      streamWireBytes: wireBytes,
      streamChars: chars,
      streaming: true,
    });
    streamTimer = setInterval(() => {
      if (disposed || streamTimer === undefined) return;
      if (stepIndex >= chunks.length) {
        stopStream();
        syncSnapshot(workflow.readSnapshot());
        publishBenchmark({
          ...benchmark(),
          turnCount: snapshot().turns.length,
          streamSteps: chunks.length,
          streamTotalSteps: chunks.length,
          streamMs: Math.max(0, Date.now() - started),
          streamWireBytes: wireBytes,
          streamChars: chars,
          streaming: false,
        });
        return;
      }
      const chunk = chunks[stepIndex];
      const applied = workflow.applySyntheticPatch({
        turns: [{ id: turnId, items: [{ id: itemId, textAppend: chunk }] }],
      });
      wireBytes += applied.wireBytes;
      chars += chunk.length;
      stepIndex += 1;
      const done = stepIndex >= chunks.length;
      if (done) {
        stopStream();
        syncSnapshot(workflow.readSnapshot());
      } else {
        // 实时流式帧 O(1) 增量更新末尾项，避免每 16ms 跨 FFI 重序列化全部 1,500 轮；结束时与 Rust 权威快照全量对账。
        const current = snapshot();
        const updatedTurns = current.turns.slice();
        const lastTurn = updatedTurns[updatedTurns.length - 1];
        if (lastTurn && lastTurn.id === turnId) {
          updatedTurns[updatedTurns.length - 1] = {
            ...lastTurn,
            items: lastTurn.items.map((entry) =>
              entry.id === itemId ? { ...entry, text: entry.text + chunk } : entry,
            ),
          };
          snapshot.set({ ...current, turns: updatedTurns });
        }
      }
      publishBenchmark({
        ...benchmark(),
        turnCount: snapshot().turns.length,
        streamSteps: stepIndex,
        streamTotalSteps: chunks.length,
        streamMs: Math.max(0, Date.now() - started),
        streamWireBytes: wireBytes,
        streamChars: chars,
        streaming: !done,
      });
    }, 16);
  };

  const handleResetDemo = () => {
    stopStream();
    error.set("");
    void workflow.open((next) => {
      syncSnapshot(next);
      publishBenchmark({ turnCount: next.turns.length, streaming: false });
    });
  };

  const handleSend = () => {
    if (
      !props.capabilities.canSend ||
      !snapshot().canSend ||
      sending() ||
      picking() ||
      configuring() ||
      snapshot().pendingUnknownCount
    )
      return;
    const state = composer.snapshot();
    if (state.isComposing) return;
    const text = state.draft.trim();
    if (!text) return;

    sending.set(true);
    void workflow
      .submit(
        crypto.randomUUID(),
        text,
        () => {
          composerState.set(composer.setDraft(""));
          attachments.set([]);
          persistDraft("");
          if (props.demo) {
            demoReplySeq += 1;
            const turnId = `demo-sent-${demoReplySeq}`;
            workflow.applySyntheticPatch(
              {
                turns: [
                  {
                    id: turnId,
                    head: { id: turnId, status: "completed" },
                    order: [`${turnId}-u`, `${turnId}-a`],
                    items: [
                      {
                        id: `${turnId}-u`,
                        value: {
                          id: `${turnId}-u`,
                          type: "userMessage",
                          text,
                        },
                      },
                      {
                        id: `${turnId}-a`,
                        value: {
                          id: `${turnId}-a`,
                          type: "agentMessage",
                          text: `已收到离线演示消息（共 ${text.length} 字）：\n\n> ${text}\n\n如需连接真实 Host 与流式模型，请运行 \`node clients/nsh/scripts/dev-with-isolated-host.mjs\`。`,
                        },
                      },
                    ],
                  },
                ],
              },
              syncSnapshot,
            );
          }
        },
        syncSnapshot,
        attachments(),
      )
      .catch((e) => error.set(String(e)))
      .finally(() => sending.set(false));
  };

  const handleDraftChange = (nextValue: string) => {
    if (nextValue === composer.snapshot().draft) return;
    workflow.noteDraftEdited();
    composerState.set(composer.setDraft(nextValue));
    persistDraft(nextValue);
  };

  function saveFiles(next: Attachment[]) {
    attachments.set(next);
    workflow.noteDraftEdited();
    persistDraft(composer.snapshot().draft);
  }
  async function pick() {
    if (picking() || sending() || composer.snapshot().isComposing) return;
    const actions = workflow.actions();
    picking.set(true);
    error.set("");
    try {
      const raw = await SessionBridge.pickUploads();
      if (!raw || disposed) return;
      const files: Upload[] = JSON.parse(raw);
      if (files.length + attachments().length > 16) throw Error("Select up to 16 files");
      if (!actions) {
        error.set("Offline selection: " + files.map((f) => f.name).join(", ") + " · not uploaded");
        return;
      }
      for (const file of files) {
        if (disposed) return;
        const attachment = await actions.upload(file);
        if (!disposed) saveFiles([...attachments(), attachment]);
      }
    } catch (e) {
      if (!disposed) error.set(String(e));
    } finally {
      picking.set(false);
    }
  }
  const handleEditDraft = () => {
    handleDraftChange(`${composer.snapshot().draft} (edited)`);
  };

  const handleInsertNewline = () => {
    workflow.noteDraftEdited();
    const { snapshot: next } = composer.handleKeyDown({ key: "Enter", shiftKey: true });
    composerState.set(next);
    persistDraft(next.draft);
  };

  const handleReconcile = () => {
    if (!props.capabilities.canCheckReceipt) return;
    void workflow
      .reconcileUnknown(() => {
        composerState.set(composer.setDraft(""));
        attachments.set([]);
        persistDraft("");
      }, syncSnapshot)
      .catch(() => error.set("Could not check receipt"));
  };

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: surfacePalette(colorScheme()).bg,
      }}
    >
      {/* 顶部会话状态与压测控制栏 */}
      <View
        style={{
          paddingLeft: tokens.spacing.lg,
          paddingRight: tokens.spacing.lg,
          paddingTop: tokens.spacing.md,
          paddingBottom: tokens.spacing.md,
          borderBottomWidth: 1,
          borderColor: surfacePalette(colorScheme()).border,
          backgroundColor: surfacePalette(colorScheme()).surface,
          gap: tokens.spacing.sm,
        }}
      >
        {() =>
          error() ? (
            <Text
              style={{
                fontSize: tokens.typography.meta,
                color: surfacePalette(colorScheme()).warningText,
              }}
            >
              {error()}
            </Text>
          ) : null
        }
        <Text
          style={{
            fontSize: tokens.typography.title,
            color: surfacePalette(colorScheme()).text,
          }}
        >
          {`Thread: ${snapshot().threadId}`}
        </Text>
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: tokens.spacing.xs,
          }}
        >
          <StatusPill
            label={`State: ${snapshot().freshness}`}
            tone={snapshot().freshness === "fresh" ? "success" : "warning"}
          />
          <StatusPill
            label={`Unknown: ${snapshot().pendingUnknownCount}`}
            tone={snapshot().pendingUnknownCount > 0 ? "warning" : "neutral"}
          />
          <StatusPill
            label={`IME: ${composerState().isComposing ? "composing" : "idle"}`}
            tone={composerState().isComposing ? "warning" : "neutral"}
          />
          <StatusPill label={`Turns: ${snapshot().turns.length}`} tone="accent" />
        </View>

        {props.demo ? (
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: tokens.spacing.xs,
            }}
          >
            <ActionButton label="Load 1,500 Turns" onPress={handleLoad1500} />
            <ActionButton
              label={streaming() ? "Streaming 64 KiB…" : "Stream 64 KiB (Live)"}
              disabled={streaming()}
              onPress={() => runStream64KiB("live")}
            />
            <ActionButton
              label="Burst 64 KiB"
              disabled={streaming()}
              onPress={() => runStream64KiB("burst")}
            />
            <ActionButton label="Reset Demo" variant="ghost" onPress={handleResetDemo} />
            {() => {
              const m = benchmark();
              if (m.installMs === undefined && m.streamMs === undefined) return null;
              const parts: string[] = [];
              if (m.installMs !== undefined) parts.push(`Install ${m.installMs}ms`);
              if (m.streamSteps !== undefined) {
                const kb = ((m.streamWireBytes ?? 0) / 1024).toFixed(1);
                parts.push(
                  `Stream ${m.streamSteps}/${m.streamTotalSteps ?? 200} · ${kb} KB · ${m.streamMs ?? 0}ms`,
                );
              }
              return <StatusPill label={parts.join(" | ")} tone="accent" />;
            }}
          </View>
        ) : null}
      </View>

      <Transcript
        chat={props}
        workflow={workflow}
        snapshot={snapshot}
        publish={syncSnapshot}
        fail={(message) => error.set(message)}
      />
      <SessionControls
        snapshot={snapshot}
        workflow={workflow}
        caps={props.capabilities}
        fail={(message) => error.set(message)}
        pending={(value) => configuring.set(value)}
      />

      {/* 底部输入卡片（支持系统中文 IME 组合态守卫） */}
      <View
        style={{
          padding: tokens.spacing.md,
          borderTopWidth: 1,
          borderColor: surfacePalette(colorScheme()).border,
          backgroundColor: surfacePalette(colorScheme()).surface,
          gap: tokens.spacing.sm,
        }}
      >
        <Text
          style={{
            fontSize: tokens.typography.meta,
            color: surfacePalette(colorScheme()).muted,
          }}
        >
          {props.demo
            ? `Draft (${composerState().lineCount}L): ${composerState().draft}`
            : "Enter to send · Shift+Enter for a new line"}
        </Text>
        <View
          style={{
            borderRadius: tokens.radius.md,
            borderWidth: 1,
            borderColor: composerState().isComposing
              ? surfacePalette(colorScheme()).warningText
              : surfacePalette(colorScheme()).borderStrong,
            backgroundColor: surfacePalette(colorScheme()).surfaceElevated,
            padding: tokens.spacing.xs,
          }}
        >
          {props.richEditorProbe ? (
            <RichComposer
              value={() => composerState().draft}
              change={handleDraftChange}
              composing={(active) =>
                composerState.set(
                  active ? composer.compositionStart() : composer.compositionEnd(""),
                )
              }
              focus={props.focusComposerSignal}
              submit={handleSend}
              pick={() => void pick()}
            />
          ) : (
            <Input
              ref={(node) => {
                input = node;
              }}
              testID="composer.input"
              role="textbox"
              accessibilityLabel="Message"
              multiline
              submitBehavior="submit"
              placeholder="输入消息（支持 macOS 中文拼音输入法，Enter 发送，Shift+Enter 换行）…"
              value={composerState().draft}
              onChange={(event) => handleDraftChange(event.value)}
              onCompositionChange={(event) => {
                if (event.composing) {
                  composerState.set(composer.compositionUpdate(event.text));
                } else {
                  composerState.set(composer.compositionEnd(""));
                }
              }}
              onSubmit={handleSend}
              style={{
                minHeight: 60,
                padding: tokens.spacing.sm,
                color: surfacePalette(colorScheme()).text,
              }}
            />
          )}
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          {() =>
            !props.richEditorProbe
              ? composerState().tokens.map((token) => (
                  <ActionButton
                    label={token.label}
                    disabled={composerState().isComposing}
                    onPress={() => {
                      input?.focus();
                      input?.setSelection(token.start, token.end);
                    }}
                  />
                ))
              : null
          }
          {() =>
            attachments().map((file, i) => (
              <ActionButton
                label={"@" + file.name + " ×"}
                onPress={() => saveFiles(attachments().filter((_, index) => index !== i))}
              />
            ))
          }
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.sm }}>
          <ActionButton
            testID="composer.send"
            icon={Send}
            label="Send"
            variant="primary"
            disabled={
              !props.capabilities.canSend ||
              composerState().isComposing ||
              !snapshot().canSend ||
              sending() ||
              picking() ||
              configuring() ||
              snapshot().pendingUnknownCount > 0
            }
            onPress={handleSend}
          />
          {() =>
            props.demo && streaming() ? (
              <ActionButton
                testID="composer.stop"
                label="Stop Demo"
                onPress={() => {
                  stopStream();
                  syncSnapshot(workflow.readSnapshot());
                  publishBenchmark({ ...benchmark(), streaming: false });
                }}
              />
            ) : null
          }
          <ActionButton
            label="Attach"
            testID="composer.attach"
            disabled={
              picking() ||
              sending() ||
              composerState().isComposing ||
              (!props.demo && !snapshot().canSend)
            }
            onPress={() => void pick()}
          />
          {props.demo ? <ActionButton label="Newline" onPress={handleInsertNewline} /> : null}
          {props.demo ? <ActionButton label="Edit Draft" onPress={handleEditDraft} /> : null}
          <ActionButton
            label="Check Receipt"
            disabled={!props.capabilities.canCheckReceipt}
            onPress={handleReconcile}
          />
        </View>
      </View>
    </View>
  );
}
