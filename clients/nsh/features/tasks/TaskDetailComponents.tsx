import { isOlderManagementHost } from "../../shared/managementHost";
import { statusText, tr } from "../../shared/i18n";
import { Text, View, cleanup, colorScheme, signal } from "nsh";
import { TextView } from "nsh/base";
import { Icon } from "nsh-icon";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  MessageSquare,
  Play,
  RefreshCw,
  Send,
  Users,
} from "nsh-icon-lucide";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Select,
  Separator,
  Spinner,
  Textarea,
} from "nsh-longbridge";
import type {
  WorkbenchManagedChannelMessage,
  WorkbenchManagedGoalUsage,
  WorkbenchManagedTaskWorker,
} from "../../../gui/packages/client/generated/host-protocol";
import { RunStatusBadge, SettingsNotice, type SettingsLocale } from "../../components/settings-kit";
import { iconClassFor, markdownViewStyles } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { Rows } from "../chat/rows";
import type { ReadingSnapshot, ShellHostAdapter } from "../chat/types";
import { tasksCopy } from "./copy";
import {
  TaskConversation,
  checkTaskAction,
  effectiveTaskStatus,
  formatScheduleSummary,
  formatTimestampShort,
  pendingTaskAction,
  readTaskQuestion,
  replyTaskQuestion,
  subscribeTaskSubmissions,
  taskConversationThread,
  taskTarget,
  validTaskAnswers,
  type NativeTaskRecord,
  type NativeTaskRunItem,
  type TaskConversationSnapshot,
  type TaskQuestion,
} from "./tasksController";

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatNum(value: number | null | undefined, unknownLabel: string): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return unknownLabel;
  return new Intl.NumberFormat().format(value);
}

/**
 * 运行用量汇总与可折叠明细（1:1 对齐 Electron GoalUsageSummary）：
 * 缺失字段绝不补零，显式展示“Unknown / 未知”及未结算完整告警。
 */
export function GoalUsageCard(props: {
  usage: WorkbenchManagedGoalUsage;
  locale: SettingsLocale;
  runId: string;
}) {
  const palette = () => surfacePalette(colorScheme());
  const copy = () => tasksCopy(props.locale);
  const expanded = signal(false);

  const u = props.usage;
  const zh = props.locale === "zh-CN";
  const turnsUnit = zh ? "轮" : "turns";
  const settlingTag = zh ? " · 结算中" : " · settling";
  const summaryLine = `${formatNum(u.tokensUsed, copy().usageUnknownValue)} tokens · ${formatNum(u.turnsStarted, copy().usageUnknownValue)} ${turnsUnit} · ${u.timeUsedSeconds != null && Number.isFinite(u.timeUsedSeconds) ? `${u.timeUsedSeconds.toFixed(1)}s` : copy().usageUnknownValue}${!u.accountingComplete ? settlingTag : ""}`;

  const fields: ReadonlyArray<readonly [string, string, number | null | undefined]> = [
    ["inputTokens", copy().usageInput, u.inputTokens],
    ["cachedInputTokens", copy().usageCached, u.cachedInputTokens],
    ["outputTokens", copy().usageOutput, u.outputTokens],
    ["tokensUsed", copy().usageConfirmed, u.tokensUsed],
    ["reservedTokens", copy().usageReserved, u.reservedTokens],
    ["unknownRequests", copy().usageUnknownRequests, u.unknownRequests],
  ];

  return (
    <View testID={`tasks.run.usage.${props.runId}`} style={{ gap: 4 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: tokens.spacing.xs,
        }}
      >
        <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
          {summaryLine}
        </Text>
        <Button
          testID={`tasks.run.usageToggle.${props.runId}`}
          variant="ghost"
          size="xs"
          onPress={() => expanded.set(!expanded())}
        >
          <Icon
            icon={expanded() ? ChevronDown : ChevronRight}
            size={12}
            class={iconClassFor(colorScheme(), "muted")}
          />
          {expanded() ? copy().usageDetailsHide : copy().usageDetailsShow}
        </Button>
      </View>

      {() =>
        expanded() ? (
          <Card
            testID={`tasks.run.usageDetails.${props.runId}`}
            style={{
              backgroundColor: palette().surfaceElevated,
              borderColor: palette().border,
              borderWidth: 1,
              borderRadius: tokens.radius.sm,
            }}
          >
            <CardContent style={{ padding: tokens.spacing.sm, gap: 4 }}>
              {fields.map(([key, label, value]) => (
                <View
                  testID={`tasks.run.usageField.${props.runId}.${key}`}
                  style={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    alignItems: "center",
                  }}
                >
                  <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
                    {label}
                  </Text>
                  <Text style={{ fontSize: tokens.typography.micro, fontWeight: "500", color: palette().text }}>
                    {formatNum(value, copy().usageUnknownValue)}
                  </Text>
                </View>
              ))}
              {!u.accountingComplete || (u.unknownRequests ?? 0) > 0 ? (
                <Text
                  testID={`tasks.run.usageIncomplete.${props.runId}`}
                  style={{ fontSize: tokens.typography.micro, color: palette().warningText, paddingTop: 2 }}
                >
                  {copy().usageIncompleteNotice}
                </Text>
              ) : null}
            </CardContent>
          </Card>
        ) : null
      }
    </View>
  );
}

/** 子 Worker 参与者列表（1:1 对齐 Electron RunParticipants）。 */
export function RunParticipantsList(props: {
  runId: string;
  participants: ReadonlyArray<{
    worker: WorkbenchManagedTaskWorker;
    label: string;
    report: string;
  }>;
  locale: SettingsLocale;
  onOpenWorkerThread?: (threadId: string) => void;
}) {
  const palette = () => surfacePalette(colorScheme());
  const copy = () => tasksCopy(props.locale);

  if (props.participants.length === 0) return null;

  return (
    <View testID={`tasks.run.participants.${props.runId}`} style={{ gap: 6, paddingTop: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon icon={Users} size={13} class={iconClassFor(colorScheme(), "muted")} />
        <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette().muted }}>
          {`${copy().workersHeading} (${props.participants.length})`}
        </Text>
      </View>
      {props.participants.map((p) => {
        const variant =
          p.label === "Completed"
            ? "success"
            : p.label === "Failed"
              ? "destructive"
              : p.label === "Settling" || p.label === "Running"
                ? "info"
                : "secondary";
        return (
          <Card
            testID={`tasks.run.worker.${p.worker.threadId}`}
            style={{
              backgroundColor: palette().surfaceElevated,
              borderColor: palette().border,
              borderWidth: 1,
              borderRadius: tokens.radius.sm,
            }}
          >
            <CardContent style={{ padding: tokens.spacing.sm, gap: 4 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: tokens.spacing.xs,
                }}
              >
                <Text
                  style={{
                    fontSize: tokens.typography.micro,
                    fontWeight: "600",
                    color: palette().text,
                  }}
                >
                  {statusText(p.worker.threadId ?? "")}
                </Text>
                <Badge variant={variant}>{statusText(p.label)}</Badge>
              </View>
              <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
                {p.report || copy().workerNoReport}
              </Text>
              {props.onOpenWorkerThread && p.worker.threadId ? (
                <View style={{ flexDirection: "row", justifyContent: "flex-start" }}>
                  <Button
                    testID={`tasks.run.worker.open.${p.worker.threadId}`}
                    variant="ghost"
                    size="xs"
                    onPress={() => {
                      if (p.worker.threadId) props.onOpenWorkerThread?.(p.worker.threadId);
                    }}
                  >
                    <Icon icon={ExternalLink} size={11} class={iconClassFor(colorScheme(), "muted")} />
                    {copy().openWorkerThread}
                  </Button>
                </View>
              ) : null}
            </CardContent>
          </Card>
        );
      })}
    </View>
  );
}

/**
 * 行内通道问答表单（1:1 对齐 Electron ChannelQuestionForm）：
 * - 接入 readTaskQuestion / validTaskAnswers / replyTaskQuestion；
 * - 严格按 canAnswerTask 与 readOnly 门控；
 * - UNKNOWN 锁显式锁死重复提交并提供 Check 按钮，绝不把题目状态当成本人提交确认。
 */
export function ChannelQuestionCard(props: {
  host: ShellHostAdapter;
  owner: { projectId: string; serviceGeneration: string } | null;
  task: NativeTaskRecord;
  message: WorkbenchManagedChannelMessage;
  locale: SettingsLocale;
  readOnly?: boolean;
  onReplied: () => void;
}) {
  const palette = () => surfacePalette(colorScheme());
  const copy = () => tasksCopy(props.locale);
  const actionTarget = () => ({
    projectId: taskTarget(props.task).projectId,
    taskId: props.task.id,
  });

  const question = signal<TaskQuestion | null>(null);
  const loading = signal(Boolean(props.owner));
  const loadError = signal("");
  const answers = signal<Record<string, string>>(Object.create(null));
  const submitError = signal("");
  const submitted = signal(false);
  const busy = signal(false);
  const tick = signal(0);

  let disposed = false;
  let epoch = 0;

  const bump = () => {
    if (!disposed) tick.set(tick() + 1);
  };

  const unsubscribeSubmissions = subscribeTaskSubmissions(() => bump());

  cleanup(() => {
    disposed = true;
    epoch += 1;
    unsubscribeSubmissions();
  });

  const canAnswer = () => {
    if (props.readOnly) return false;
    const caps = props.host.authority?.()?.capabilities;
    return Boolean(caps?.canAnswerTask && !caps.scopedSettingsCapabilities && !isOlderManagementHost(caps));
  };

  const loadAuthoritativeQuestion = async () => {
    if (!props.owner) {
      loading.set(false);
      return;
    }
    const myEpoch = ++epoch;
    loading.set(true);
    loadError.set("");
    try {
      const q = await readTaskQuestion(props.host, {
        projectId: props.owner.projectId,
        serviceGeneration: props.owner.serviceGeneration,
        taskId: props.task.id,
        runId: props.message.runId,
        questionId: props.message.id,
      });
      if (disposed || myEpoch !== epoch) return;
      question.set(q);
    } catch (error) {
      if (!disposed && myEpoch === epoch) loadError.set(errMsg(error));
    } finally {
      if (!disposed && myEpoch === epoch) loading.set(false);
    }
  };

  queueMicrotask(() => {
    if (!disposed) void loadAuthoritativeQuestion();
  });

  const setAnswer = (qId: string, val: string) => {
    const next: Record<string, string> = Object.assign(Object.create(null), answers());
    next[qId] = val;
    answers.set(next);
    submitError.set("");
  };

  const handleSubmit = async () => {
    const q = question();
    if (!q || busy() || submitted() || !canAnswer()) return;
    if (pendingTaskAction(props.host, actionTarget(), props.message.id)) return;
    const currentAnswers = answers();
    if (!validTaskAnswers(q, currentAnswers)) {
      submitError.set(tr("Complete all required answers within allowed options and size limits."));
      return;
    }
    busy.set(true);
    submitError.set("");
    try {
      const res = await replyTaskQuestion(props.host, q, currentAnswers, props.readOnly);
      if (disposed) return;
      if (res.status === "accepted") {
        submitted.set(true);
        props.onReplied();
      } else if (res.status === "unknown") {
        submitError.set(copy().questionUnknownNotice);
      } else if (res.status === "rejected" || res.status === "blocked") {
        submitError.set(res.error);
      }
    } catch (error) {
      if (!disposed) submitError.set(errMsg(error));
    } finally {
      if (!disposed) {
        busy.set(false);
        bump();
      }
    }
  };

  const handleCheck = async () => {
    if (busy()) return;
    busy.set(true);
    submitError.set("");
    try {
      const res = await checkTaskAction(props.host, actionTarget(), props.message.id);
      if (disposed) return;
      if (res.status === "accepted") {
        submitted.set(true);
        props.onReplied();
      } else if (res.status === "rejected" || res.status === "blocked") {
        submitError.set(res.error);
      } else {
        submitError.set(copy().questionUnknownNotice);
      }
    } catch (error) {
      if (!disposed) submitError.set(errMsg(error));
    } finally {
      if (!disposed) {
        busy.set(false);
        bump();
      }
    }
  };

  return (
    <Card
      testID={`tasks.question.${props.message.id}`}
      style={{
        backgroundColor: palette().surfaceElevated,
        borderColor: palette().border,
        borderWidth: 1,
        borderRadius: tokens.radius.sm,
      }}
    >
      <CardContent style={{ padding: tokens.spacing.sm, gap: tokens.spacing.xs }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: tokens.spacing.xs,
          }}
        >
          <Badge variant={props.message.required ? "warning" : "secondary"}>
            {props.message.required ? copy().questionRequired : copy().questionOptional}
          </Badge>
          <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
            {props.message.expiresAt
              ? copy().questionExpiresAt(formatTimestampShort(props.message.expiresAt, props.locale))
              : copy().questionNoExpiry}
          </Text>
        </View>

        {props.message.text ? (
          <Text style={{ fontSize: tokens.typography.meta, color: palette().text }}>
            {props.message.text}
          </Text>
        ) : null}

        {() => {
          void tick();
          const pending = pendingTaskAction(props.host, actionTarget(), props.message.id);
          if (pending) {
            return (
              <SettingsNotice
                testID={`tasks.question.pending.${props.message.id}`}
                tone="warning"
                compact
                message={copy().questionUnknownNotice}
                action={
                  <Button
                    testID={`tasks.question.check.${props.message.id}`}
                    variant="outline"
                    size="xs"
                    disabled={pending.phase === "sending" || pending.phase === "checking" || busy()}
                    onPress={() => void handleCheck()}
                  >
                    <Icon icon={RefreshCw} size={11} class={iconClassFor(colorScheme(), "default")} />
                    {copy().checkActionStatus}
                  </Button>
                }
              />
            );
          }
          return null;
        }}

        {() =>
          loadError() ? (
            <SettingsNotice
              testID={`tasks.question.loadError.${props.message.id}`}
              tone="error"
              compact
              message={loadError()}
              action={
                <Button variant="outline" size="xs" onPress={() => void loadAuthoritativeQuestion()}>
                  {copy().retryProject}
                </Button>
              }
            />
          ) : null
        }

        {() =>
          submitError() ? (
            <SettingsNotice
              testID={`tasks.question.error.${props.message.id}`}
              tone="error"
              compact
              message={submitError()}
            />
          ) : null
        }

        {() => {
          if (loading() && !question()) {
            return (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Spinner size="sm" />
                <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
                  {copy().questionLoading}
                </Text>
              </View>
            );
          }
          const q = question();
          if (!q) return null;
          const isLocked = () => {
            void tick();
            const pending = pendingTaskAction(props.host, actionTarget(), props.message.id);
            return (
              busy() ||
              submitted() ||
              Boolean(pending) ||
              !canAnswer() ||
              q.status !== "pending"
            );
          };
          const answerFor = (id: string) => {
            const current = answers();
            return Object.hasOwn(current, id) ? current[id] : "";
          };

          return (
            <View style={{ gap: tokens.spacing.sm }}>
              {q.questions.map((item) => {
                const opts = item.options ?? [];
                return (
                  <View
                    testID={`tasks.question.item.${props.message.id}.${item.id}`}
                    style={{ gap: 4 }}
                  >
                    <Text
                      style={{
                        fontSize: tokens.typography.micro,
                        fontWeight: "600",
                        color: palette().text,
                      }}
                    >
                      {item.title}
                    </Text>
                    {opts.length > 0 ? (
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                        {opts.map((opt) => (
                          <Button
                            testID={`tasks.question.opt.${props.message.id}.${item.id}.${opt}`}
                            variant={answerFor(item.id) === opt ? "default" : "outline"}
                            size="xs"
                            disabled={isLocked()}
                            onPress={() => setAnswer(item.id, opt)}
                          >
                            {opt}
                          </Button>
                        ))}
                      </View>
                    ) : null}
                    {item.allowFreeText ? (
                      <Textarea
                        testID={`tasks.question.input.${props.message.id}.${item.id}`}
                        size="sm"
                        value={answerFor(item.id)}
                        placeholder={opts.length > 0 ? opts.join(" / ") : tr("Type your answer…")}
                        disabled={isLocked()}
                        onChange={(e) => setAnswer(item.id, e.value)}
                        style={{ maxHeight: 80 }}
                      />
                    ) : opts.length === 0 ? (
                      <Select
                        size="sm"
                        value={answerFor(item.id) || null}
                        disabled={isLocked()}
                        items={opts.map((o) => ({ value: o, title: o }))}
                        onChange={(e) => {
                          if (e.value) setAnswer(item.id, e.value);
                        }}
                      />
                    ) : null}
                  </View>
                );
              })}

              <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                <Button
                  testID={`tasks.question.submit.${props.message.id}`}
                  variant="default"
                  size="xs"
                  loading={busy()}
                  disabled={isLocked() || !validTaskAnswers(q, answers())}
                  onPress={() => void handleSubmit()}
                >
                  <Icon icon={Send} size={11} class={iconClassFor(colorScheme(), "inverted")} />
                  {busy() ? copy().questionSubmitting : copy().questionSubmit}
                </Button>
              </View>
            </View>
          );
        }}
      </CardContent>
    </Card>
  );
}

/**
 * 嵌入式任务对话视图（1:1 对齐 Electron ScheduledTaskConversation）：
 * - 接入 Stage A `TaskConversation`，严格串行化 open / invalidate / dispose，绝不并发建多条 watch；
 * - delivery="thread" 置顶状态摘要条 + 只读实时对话流 + Load earlier；
 * - delivery="newThread" 按运行折叠只读回放对话；
 * - 保留权威“Open in Chat”回跳主对话入口。
 */
export function EmbeddedTaskConversationView(props: {
  host: ShellHostAdapter;
  task: NativeTaskRecord;
  runs: readonly NativeTaskRunItem[];
  owner: { projectId: string; serviceGeneration: string } | null;
  locale: SettingsLocale;
  onOpenInChat: (run?: NativeTaskRunItem) => void;
}) {
  const palette = () => surfacePalette(colorScheme());
  const copy = () => tasksCopy(props.locale);

  const conv = new TaskConversation(props.host);
  const convState = signal<TaskConversationSnapshot | null>(null);
  const loading = signal(false);
  const loadingOlder = signal(false);
  const errorText = signal("");
  const expandedRunId = signal<string | null>(
    props.task.delivery === "newThread" ? (props.runs.find((r) => Boolean(r.threadId))?.id ?? null) : null,
  );

  let disposed = false;
  let openEpoch = 0;

  cleanup(() => {
    disposed = true;
    openEpoch += 1;
    void conv.dispose();
  });

  const openForRun = async (run?: NativeTaskRunItem) => {
    const myEpoch = ++openEpoch;
    errorText.set("");
    convState.set(null);
    const tid = taskConversationThread(props.task, run);
    if (!props.owner || !tid) {
      await conv.invalidate();
      return;
    }
    loading.set(true);
    try {
      await conv.open(props.owner, props.task, run, (snap) => {
        if (!disposed && myEpoch === openEpoch) {
          convState.set(snap);
        }
      });
    } catch (error) {
      if (!disposed && myEpoch === openEpoch) {
        errorText.set(errMsg(error));
      }
    } finally {
      if (!disposed && myEpoch === openEpoch) {
        loading.set(false);
      }
    }
  };

  const handleLoadEarlier = async () => {
    if (loadingOlder()) return;
    const myEpoch = openEpoch;
    loadingOlder.set(true);
    errorText.set("");
    try {
      await conv.older();
    } catch (error) {
      if (!disposed && myEpoch === openEpoch) errorText.set(errMsg(error));
    } finally {
      if (!disposed && myEpoch === openEpoch) loadingOlder.set(false);
    }
  };

  queueMicrotask(() => {
    if (disposed) return;
    if (props.task.delivery === "newThread") {
      const initialRun = props.runs.find((r) => r.id === expandedRunId());
      if (initialRun) void openForRun(initialRun);
    } else {
      void openForRun(undefined);
    }
  });

  const renderSnapshotBody = (snap: ReadingSnapshot) => {
    const scheme = colorScheme();
    const rows = new Rows(snap).rows;
    if (rows.length === 0) {
      return (
        <Text
          testID="tasks.conversation.empty"
          style={{ fontSize: tokens.typography.meta, color: palette().muted }}
        >
          {copy().conversationEmpty}
        </Text>
      );
    }
    return (
      <View testID="tasks.conversation.timeline" style={{ gap: tokens.spacing.sm }}>
        {!snap.historyComplete ? (
          <View style={{ alignItems: "center" }}>
            <Button
              testID="tasks.conversation.loadEarlier"
              variant="outline"
              size="xs"
              loading={loadingOlder()}
              disabled={loadingOlder()}
              onPress={() => void handleLoadEarlier()}
            >
              {copy().conversationLoadEarlier}
            </Button>
          </View>
        ) : null}

        {rows.map((row) => {
          if (row.view.kind === "userMessage") {
            return (
              <Card
                testID={`tasks.conversation.row.${row.key}`}
                style={{
                  backgroundColor: palette().surfaceElevated,
                  borderColor: palette().border,
                  borderWidth: 1,
                  borderRadius: tokens.radius.sm,
                }}
              >
                <CardContent style={{ padding: tokens.spacing.sm, gap: 4 }}>
                  <Badge variant="secondary">{tr("User")}</Badge>
                  <Text style={{ fontSize: tokens.typography.meta, color: palette().text }}>
                    {row.view.text}
                  </Text>
                </CardContent>
              </Card>
            );
          }
          if (row.view.kind === "agentMessage") {
            const doc = row.document();
            return (
              <Card
                testID={`tasks.conversation.row.${row.key}`}
                style={{
                  backgroundColor: palette().surface,
                  borderColor: palette().border,
                  borderWidth: 1,
                  borderRadius: tokens.radius.sm,
                }}
              >
                <CardContent style={{ padding: tokens.spacing.sm, gap: 4 }}>
                  <Badge variant="outline">{tr("Assistant")}</Badge>
                  {doc ? (
                    <TextView
                      document={doc}
                      selectable
                      style={{ width: "100%" }}
                      styles={markdownViewStyles(scheme)}
                    />
                  ) : (
                    <Text style={{ fontSize: tokens.typography.meta, color: palette().text }}>
                      {row.view.text}
                    </Text>
                  )}
                </CardContent>
              </Card>
            );
          }
          if (row.view.kind === "executionGroup") {
            return (
              <View
                testID={`tasks.conversation.row.${row.key}`}
                style={{
                  padding: tokens.spacing.xs,
                  borderRadius: tokens.radius.sm,
                  borderWidth: 1,
                  borderColor: palette().border,
                  backgroundColor: palette().surface,
                }}
              >
                <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
                  {row.view.text}
                </Text>
              </View>
            );
          }
          const summaryText = row.searchableText().trim();
          if (!summaryText) return null;
          return (
            <View
              testID={`tasks.conversation.row.${row.key}`}
              style={{
                padding: tokens.spacing.xs,
                borderRadius: tokens.radius.sm,
                borderWidth: 1,
                borderColor: palette().border,
                backgroundColor: palette().surface,
              }}
            >
              <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
                {summaryText.slice(0, 240)}
              </Text>
            </View>
          );
        })}
      </View>
    );
  };

  const isNewThread = props.task.delivery === "newThread";
  const status = effectiveTaskStatus(props.task);

  return (
    <View testID="tasks.conversation.panel" style={{ gap: tokens.spacing.md }}>
      {/* 置顶状态摘要条 */}
      <Card
        testID="tasks.conversation.pinnedSummary"
        style={{
          backgroundColor: palette().surfaceElevated,
          borderColor: palette().border,
          borderWidth: 1,
          borderRadius: tokens.radius.sm,
        }}
      >
        <CardContent style={{ padding: tokens.spacing.sm, gap: 6 }}>
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: tokens.spacing.xs,
            }}
          >
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, flex: 1 }}>
              <Icon icon={MessageSquare} size={13} class={iconClassFor(colorScheme(), "default")} />
              <RunStatusBadge status={status} label={copy().statusLabel[status]} />
              <Badge variant="outline">
                {isNewThread ? copy().conversationHistoryLabel : copy().conversationLiveLabel}
              </Badge>
            </View>
            <Button
              testID="tasks.conversation.openInChat"
              variant="outline"
              size="xs"
              onPress={() =>
                props.onOpenInChat(
                  isNewThread
                    ? props.runs.find((r) => r.id === expandedRunId())
                    : undefined,
                )
              }
            >
              <Icon icon={ExternalLink} size={11} class={iconClassFor(colorScheme(), "default")} />
              {copy().openInChat}
            </Button>
          </View>
          <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
            {formatScheduleSummary(props.task, props.locale)}
          </Text>
        </CardContent>
      </Card>

      {() =>
        errorText() ? (
          <SettingsNotice
            testID="tasks.conversation.error"
            tone="error"
            compact
            message={errorText()}
          />
        ) : null
      }

      {isNewThread ? (
        <View testID="tasks.conversation.runList" style={{ gap: tokens.spacing.sm }}>
          <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
            {copy().conversationSelectRunHint}
          </Text>
          {props.runs.length === 0 ? (
            <Text style={{ fontSize: tokens.typography.meta, color: palette().muted }}>
              {copy().noRunsYet}
            </Text>
          ) : (
            props.runs.map((run) => {
              const isOpen = () => expandedRunId() === run.id;
              return (
                <Card
                  testID={`tasks.conversation.run.${run.id}`}
                  style={{
                    backgroundColor: palette().surface,
                    borderColor: palette().border,
                    borderWidth: 1,
                    borderRadius: tokens.radius.sm,
                  }}
                >
                  <CardContent style={{ padding: tokens.spacing.sm, gap: tokens.spacing.xs }}>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: tokens.spacing.xs,
                      }}
                    >
                      <Button
                        testID={`tasks.conversation.runToggle.${run.id}`}
                        variant="ghost"
                        size="xs"
                        disabled={!run.threadId}
                        onPress={() => {
                          if (isOpen()) {
                            expandedRunId.set(null);
                            void conv.invalidate();
                            convState.set(null);
                          } else {
                            expandedRunId.set(run.id);
                            void openForRun(run);
                          }
                        }}
                      >
                        <Icon
                          icon={isOpen() ? ChevronDown : ChevronRight}
                          size={12}
                          class={iconClassFor(colorScheme(), "muted")}
                        />
                        <RunStatusBadge status={run.status} label={copy().statusLabel[run.status]} />
                        <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
                          {formatTimestampShort(run.startedAt ?? run.scheduledAt, props.locale)}
                        </Text>
                      </Button>
                      <Button
                        testID={`tasks.conversation.runJump.${run.id}`}
                        variant="outline"
                        size="xs"
                        onPress={() => props.onOpenInChat(run)}
                      >
                        <Icon icon={Play} size={10} class={iconClassFor(colorScheme(), "default")} />
                        {copy().openInChat}
                      </Button>
                    </View>
                    {() => {
                      if (!isOpen()) return null;
                      if (loading() && !convState()) {
                        return (
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <Spinner size="sm" />
                            <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
                              {copy().conversationLoading}
                            </Text>
                          </View>
                        );
                      }
                      const cs = convState();
                      return cs ? renderSnapshotBody(cs.snapshot) : null;
                    }}
                  </CardContent>
                </Card>
              );
            })
          )}
        </View>
      ) : (
        <View style={{ gap: tokens.spacing.sm }}>
          {() => {
            if (!taskConversationThread(props.task)) {
              return (
                <SettingsNotice
                  testID="tasks.conversation.unavailable"
                  tone="info"
                  compact
                  message={copy().conversationUnavailable}
                />
              );
            }
            if (loading() && !convState()) {
              return (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Spinner size="sm" />
                  <Text style={{ fontSize: tokens.typography.meta, color: palette().muted }}>
                    {copy().conversationLoading}
                  </Text>
                </View>
              );
            }
            const cs = convState();
            return cs ? renderSnapshotBody(cs.snapshot) : null;
          }}
        </View>
      )}
    </View>
  );
}
