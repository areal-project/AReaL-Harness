import { tr } from "../../shared/i18n";
import { Scroll, Text, View, cleanup, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import { ArrowLeft, CalendarClock, Check, RefreshCw, Send, Sparkles } from "nsh-icon-lucide";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Select,
  Separator,
  Spinner,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
} from "nsh-longbridge";
import { SettingsNotice, type SettingsLocale } from "../../components/settings-kit";
import { iconClassFor } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { ShellHostAdapter } from "../chat/types";
import { tasksCopy } from "./copy";
import {
  TaskDraft,
  formatScheduleWarning,
  formatTimestampShort,
  pendingIndependentDraft,
  prepareIndependentDraft,
  rememberTaskBinding,
  selectTaskModel,
  subscribeTaskDrafts,
  taskModels,
  type NativeTaskProjectRef,
  type PreparedIndependentDraft,
  type TaskBinding,
  type TaskDraftView,
  type TaskModelOption,
  type TaskTarget,
} from "./tasksController";

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function describeProposalSchedule(
  proposal: NonNullable<TaskDraftView["proposal"]>,
  locale: SettingsLocale,
): string {
  const rule = proposal.scheduleV2?.rule;
  if (!rule) {
    return proposal.action
      ? `${locale === "zh-CN" ? "操作" : tr("Action")}: ${proposal.action}`
      : locale === "zh-CN"
        ? "计划待确认"
        : "Schedule pending";
  }
  if (rule.kind === "once") {
    return `${locale === "zh-CN" ? "单次 · " : "Once at "}${formatTimestampShort(rule.at, locale)}`;
  }
  if (rule.kind === "onceLocal") {
    const d =
      rule.date.kind === "date"
        ? rule.date.date
        : rule.date.kind === "relative"
          ? `+${rule.date.days}d`
          : locale === "zh-CN"
            ? "下次触发"
            : "Next occurrence";
    return `${locale === "zh-CN" ? "单次" : "Once"} · ${d} ${rule.localTime} (${rule.timeZone})`;
  }
  if (rule.kind === "interval") {
    const mins = Math.max(1, Math.round(rule.intervalSeconds / 60));
    if (locale === "zh-CN") {
      return mins % 60 === 0 ? `每 ${mins / 60} 小时` : `每 ${mins} 分钟`;
    }
    return mins % 60 === 0 ? `Every ${mins / 60}h` : `Every ${mins}m`;
  }
  if (rule.kind === "calendar") {
    const freq =
      locale === "zh-CN"
        ? rule.frequency === "daily"
          ? "每天"
          : rule.frequency === "weekly"
            ? "每周"
            : "每月"
        : rule.frequency === "daily"
          ? "Daily"
          : rule.frequency === "weekly"
            ? "Weekly"
            : "Monthly";
    return `${freq} · ${rule.localTime} (${rule.timeZone})`;
  }
  return locale === "zh-CN" ? "自定义计划" : "Custom schedule";
}

export type TaskDraftPanelProps = {
  host: ShellHostAdapter;
  projects: readonly NativeTaskProjectRef[];
  locale: SettingsLocale;
  readOnly?: boolean;
  initialPrompt?: string;
  initialView?: TaskDraftView | null;
  onCreated: () => void;
  onClose: () => void;
};

/**
 * 对话式定时任务创建视图（接入 Stage A `TaskDraft`）：
 * - 选择独立工作区时显式 prepare 独立 scratch 并冻结返回的 owner/cwd，失败时阻断写且绝不回退普通项目；
 * - 切走/切换项目/卸载立即停止轮询、重置全部局部忙态与旧模型，并丢弃迟到响应；
 * - 订阅 `subscribeTaskDrafts` 跨重挂载同步 UNKNOWN/sending 锁状态，支持显式 Check 核对。
 */
export function TaskDraftPanel(props: TaskDraftPanelProps) {
  const palette = () => surfacePalette(colorScheme());
  const copy = () => tasksCopy(props.locale);

  const ordinaryProjects = () => props.projects.filter((p) => !p.projectless);
  const independentSourceId = () =>
    props.projects.find((p) => p.alias?.sourceId)?.alias?.sourceId;
  const initialOrdinary = ordinaryProjects()[0];
  const initialWorkspace = initialOrdinary?.projectId ?? "__independent__";
  const selectedWorkspace = signal(initialWorkspace);
  const preparedIndependent = signal<PreparedIndependentDraft | null>(
    initialWorkspace === "__independent__"
      ? (pendingIndependentDraft(props.host, independentSourceId()) ?? null)
      : null,
  );
  const input = signal(props.initialPrompt ?? "");
  const view = signal<TaskDraftView | null>(props.initialView ?? null);
  const threadId = signal<string | null>(props.initialView?.threadId ?? null);
  const starting = signal(false);
  const sending = signal(false);
  const confirming = signal(false);
  const checking = signal(false);
  const errorText = signal("");
  const noticeText = signal("");
  const models = signal<TaskModelOption[]>([]);
  const selectedModelKey = signal("");
  const selectedEffort = signal<string | null>(null);
  const pendingTick = signal(0);
  const tz = localTimeZone();

  let disposed = false;
  let epoch = 0;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;

  const currentOrdinaryProject = () =>
    selectedWorkspace() === "__independent__"
      ? undefined
      : ordinaryProjects().find((p) => p.projectId === selectedWorkspace());

  const activeTarget = (): TaskTarget | null => {
    if (selectedWorkspace() === "__independent__") {
      const prepared = preparedIndependent();
      return prepared
        ? { projectId: prepared.projectId, sourceId: prepared.sourceId }
        : null;
    }
    const p = currentOrdinaryProject();
    if (!p) return null;
    return {
      projectId: p.alias?.projectId ?? p.projectId,
      sourceId: p.alias?.sourceId,
    };
  };

  const makeDraft = (): TaskDraft | null => {
    const t = activeTarget();
    return t ? new TaskDraft(props.host, t, props.readOnly === true) : null;
  };

  let draft: TaskDraft | null = makeDraft();

  const clearPoll = () => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const bumpPending = () => {
    if (!disposed) pendingTick.set(pendingTick() + 1);
  };

  const unsubscribeDrafts = subscribeTaskDrafts(() => {
    if (!disposed && selectedWorkspace() === "__independent__" && !preparedIndependent()) {
      const restored = pendingIndependentDraft(props.host, independentSourceId());
      if (restored) {
        preparedIndependent.set(restored);
        draft = makeDraft();
      }
    }
    bumpPending();
  });

  cleanup(() => {
    disposed = true;
    epoch += 1;
    clearPoll();
    unsubscribeDrafts();
  });

  const loadModels = async () => {
    const myEpoch = epoch;
    const p = currentOrdinaryProject();
    const gen = p ? props.host.liveServiceGeneration?.(p.projectId) : undefined;
    try {
      const cat = await taskModels(
        props.host,
        p && gen
          ? { projectId: p.projectId, serviceGeneration: gen, sourceId: p.alias?.sourceId }
          : undefined,
      );
      if (disposed || myEpoch !== epoch) return;
      models.set(cat.models);
      if (cat.initial.model) {
        selectedModelKey.set(`${cat.initial.model.providerId}::${cat.initial.model.modelId}`);
        selectedEffort.set(cat.initial.reasoningEffort ?? null);
      } else if (cat.models[0]) {
        selectedModelKey.set(`${cat.models[0].providerId}::${cat.models[0].modelId}`);
        selectedEffort.set(cat.models[0].defaultEffort ?? null);
      } else {
        selectedModelKey.set("");
        selectedEffort.set(null);
      }
    } catch (error) {
      if (!disposed && myEpoch === epoch) errorText.set(errMsg(error));
    }
  };

  const currentBinding = (): TaskBinding => {
    const key = selectedModelKey();
    if (!key) return {};
    const found = models().find((m) => `${m.providerId}::${m.modelId}` === key);
    if (!found) return {};
    return selectTaskModel(
      models(),
      { providerId: found.providerId, modelId: found.modelId },
      selectedEffort(),
    );
  };

  const pollRead = async (tid: string, myEpoch: number, activeDraft: TaskDraft) => {
    clearPoll();
    if (disposed || myEpoch !== epoch) return;
    try {
      const next = await activeDraft.read(tid);
      if (disposed || myEpoch !== epoch) return;
      view.set(next);
      if (next.running) {
        pollTimer = setTimeout(() => {
          void pollRead(tid, myEpoch, activeDraft);
        }, 450);
      }
    } catch (error) {
      if (!disposed && myEpoch === epoch) errorText.set(errMsg(error));
    }
  };

  const handleProjectChange = (nextProjectId: string) => {
    if (nextProjectId === selectedWorkspace()) return;
    clearPoll();
    epoch += 1;
    selectedWorkspace.set(nextProjectId);
    // 切回独立工作区时优先恢复未决独立草稿的原 owner/cwd 与锁，禁止清空导致二次 prepare 绕锁
    const restoredIndependent =
      nextProjectId === "__independent__"
        ? (pendingIndependentDraft(props.host, independentSourceId()) ?? null)
        : null;
    preparedIndependent.set(restoredIndependent);
    // 切换项目立即重置所有局部忙态、旧模型与旧绑定，禁止遗留禁用或串用旧模型
    starting.set(false);
    sending.set(false);
    confirming.set(false);
    checking.set(false);
    models.set([]);
    selectedModelKey.set("");
    selectedEffort.set(null);
    view.set(null);
    threadId.set(null);
    errorText.set("");
    noticeText.set("");
    draft = makeDraft();
    bumpPending();
    void loadModels();
  };

  const ensureDraftReady = async (
    myEpoch: number,
  ): Promise<{ activeDraft: TaskDraft; cwd?: string } | null> => {
    if (selectedWorkspace() === "__independent__") {
      let prepared =
        preparedIndependent() ?? pendingIndependentDraft(props.host, independentSourceId()) ?? null;
      if (!prepared) {
        prepared = await prepareIndependentDraft(props.host, { sourceId: independentSourceId() });
        if (disposed || myEpoch !== epoch) return null;
      }
      if (preparedIndependent()?.projectId !== prepared.projectId) {
        preparedIndependent.set(prepared);
      }
      if (!draft) {
        draft = new TaskDraft(
          props.host,
          { projectId: prepared.projectId, sourceId: prepared.sourceId },
          props.readOnly === true,
        );
        bumpPending();
      }
      return { activeDraft: draft, cwd: prepared.cwd };
    }
    const activeDraft = draft ?? makeDraft();
    if (!activeDraft) {
      throw Error(tr("No target workspace available for scheduled task draft"));
    }
    draft = activeDraft;
    return { activeDraft };
  };

  const handleSend = async () => {
    const text = input().trim();
    if (!text || sending() || starting() || Boolean(draft?.pending) || props.readOnly) return;
    const myEpoch = epoch;
    errorText.set("");
    noticeText.set("");
    try {
      let tid = threadId();
      if (!tid) {
        starting.set(true);
        const ready = await ensureDraftReady(myEpoch);
        if (!ready || disposed || myEpoch !== epoch) return;
        if (ready.activeDraft.pending) {
          throw Error(tr("Check the previous draft submission"));
        }
        const started = await ready.activeDraft.start(tz, ready.cwd ? { cwd: ready.cwd } : {});
        if (disposed || myEpoch !== epoch) return;
        tid = started.threadId;
        threadId.set(tid);
        starting.set(false);
        bumpPending();
      }
      const activeDraft = draft;
      if (!activeDraft || disposed || myEpoch !== epoch) return;
      sending.set(true);
      const binding = currentBinding();
      await activeDraft.send(tid, text, tz, binding);
      if (disposed || myEpoch !== epoch) return;
      if (binding.model) rememberTaskBinding(props.host, binding);
      input.set("");
      await pollRead(tid, myEpoch, activeDraft);
    } catch (error) {
      if (!disposed && myEpoch === epoch) errorText.set(errMsg(error));
    } finally {
      if (!disposed && myEpoch === epoch) {
        starting.set(false);
        sending.set(false);
        bumpPending();
      }
    }
  };

  const handleConfirm = async () => {
    const current = view();
    const activeDraft = draft;
    if (
      !current ||
      !activeDraft ||
      current.running ||
      current.error ||
      !current.proposal ||
      confirming() ||
      Boolean(activeDraft.pending) ||
      props.readOnly
    ) {
      return;
    }
    const myEpoch = epoch;
    confirming.set(true);
    errorText.set("");
    try {
      await activeDraft.confirm(current);
      if (disposed || myEpoch !== epoch) return;
      if (selectedWorkspace() === "__independent__") {
        preparedIndependent.set(null);
        draft = null;
      }
      noticeText.set(copy().draft.confirmedNotice);
      props.onCreated();
    } catch (error) {
      if (!disposed && myEpoch === epoch) errorText.set(errMsg(error));
    } finally {
      if (!disposed && myEpoch === epoch) {
        confirming.set(false);
        bumpPending();
      }
    }
  };

  const handleCheckPending = async () => {
    const activeDraft = draft;
    if (!activeDraft || checking()) return;
    const myEpoch = epoch;
    checking.set(true);
    errorText.set("");
    try {
      const prevOp = activeDraft.pending?.operation;
      const receipt = await activeDraft.check();
      if (disposed || myEpoch !== epoch) return;
      if (!receipt) {
        errorText.set(copy().draft.pendingBody);
      } else if (prevOp === "taskDraftConfirm") {
        if (selectedWorkspace() === "__independent__") {
          preparedIndependent.set(null);
          draft = null;
        }
        noticeText.set(copy().draft.confirmedNotice);
        props.onCreated();
      } else if ("threadId" in receipt && typeof receipt.threadId === "string") {
        threadId.set(receipt.threadId);
        await pollRead(receipt.threadId, myEpoch, activeDraft);
      }
    } catch (error) {
      if (!disposed && myEpoch === epoch) errorText.set(errMsg(error));
    } finally {
      if (!disposed && myEpoch === epoch) {
        checking.set(false);
        bumpPending();
      }
    }
  };

  if (!props.initialView) {
    queueMicrotask(() => {
      if (!disposed) void loadModels();
    });
  }

  return (
    <View testID="tasks.draft.panel" style={{ flex: 1, gap: tokens.spacing.md }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: tokens.spacing.sm,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.sm }}>
          <Button
            testID="tasks.draft.back"
            variant="ghost"
            size="sm"
            onPress={() => {
              clearPoll();
              props.onClose();
            }}
          >
            <Icon icon={ArrowLeft} size={14} class={iconClassFor(colorScheme(), "muted")} />
            {copy().backToTasks}
          </Button>
          <View style={{ gap: 2 }}>
            <Text style={{ fontSize: tokens.typography.body, fontWeight: "600", color: palette().text }}>
              {copy().draft.title}
            </Text>
            <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
              {copy().draft.subtitle}
            </Text>
          </View>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
          <Select
            testID="tasks.draft.project"
            size="sm"
            value={selectedWorkspace()}
            items={[
              ...ordinaryProjects().map((p) => ({ value: p.projectId, title: p.name })),
              { value: "__independent__", title: copy().independentWorkspace },
            ]}
            onChange={(e) => {
              if (e.value) handleProjectChange(e.value);
            }}
          />
          {() => {
            const list = models();
            if (list.length === 0) return null;
            return (
              <Select
                testID="tasks.draft.model"
                size="sm"
                value={selectedModelKey() || null}
                items={list.map((m) => ({
                  value: `${m.providerId}::${m.modelId}`,
                  title: m.providerName ? `${m.providerName} / ${m.displayName}` : m.displayName,
                }))}
                onChange={(e) => {
                  if (!e.value) return;
                  selectedModelKey.set(e.value);
                  const found = list.find((m) => `${m.providerId}::${m.modelId}` === e.value);
                  if (found && selectedEffort() && !found.efforts.includes(selectedEffort()!)) {
                    selectedEffort.set(found.defaultEffort ?? null);
                  }
                }}
              />
            );
          }}
        </View>
      </View>

      {() => {
        const list = models();
        const found = list.find((m) => `${m.providerId}::${m.modelId}` === selectedModelKey());
        if (!found || found.efforts.length === 0) return null;
        return (
          <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.sm }}>
            <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
              {copy().editor.effortLabel}
            </Text>
            <ToggleGroup
              testID="tasks.draft.effort"
              variant="outline"
              size="xs"
              value={[selectedEffort() ?? "__default__"]}
              onChange={(e) => {
                const v = e.value?.[0];
                selectedEffort.set(!v || v === "__default__" ? null : v);
              }}
            >
              <ToggleGroupItem value="__default__">{copy().editor.effortDefault}</ToggleGroupItem>
              {found.efforts.map((eff) => (
                <ToggleGroupItem value={eff}>{eff}</ToggleGroupItem>
              ))}
            </ToggleGroup>
          </View>
        );
      }}

      {() => {
        void pendingTick();
        const pending = draft?.pending;
        if (!pending) return null;
        return (
          <SettingsNotice
            testID="tasks.draft.pendingLock"
            tone="warning"
            title={copy().draft.pendingTitle}
            message={copy().draft.pendingBody}
            action={
              <Button
                testID="tasks.draft.checkPending"
                variant="outline"
                size="xs"
                loading={checking()}
                disabled={pending.sending || checking()}
                onPress={() => void handleCheckPending()}
              >
                <Icon icon={RefreshCw} size={12} class={iconClassFor(colorScheme(), "default")} />
                {copy().draft.checkPending}
              </Button>
            }
          />
        );
      }}

      {() =>
        errorText() ? (
          <SettingsNotice testID="tasks.draft.error" tone="error" message={errorText()} />
        ) : null
      }
      {() =>
        noticeText() ? (
          <SettingsNotice testID="tasks.draft.notice" tone="success" compact message={noticeText()} />
        ) : null
      }

      <Scroll style={{ flex: 1 }}>
        <View style={{ gap: tokens.spacing.md, paddingBottom: tokens.spacing.lg }}>
          {() => {
            const current = view();
            if (!current || current.messages.length === 0) {
              return (
                <Card
                  style={{
                    backgroundColor: palette().surface,
                    borderColor: palette().border,
                    borderWidth: 1,
                    borderRadius: tokens.radius.md,
                  }}
                >
                  <CardContent style={{ padding: tokens.spacing.lg, gap: tokens.spacing.xs }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Icon icon={Sparkles} size={16} class={iconClassFor(colorScheme(), "default")} />
                      <Text style={{ fontSize: tokens.typography.body, fontWeight: "600", color: palette().text }}>
                        {copy().draft.title}
                      </Text>
                    </View>
                    <Text style={{ fontSize: tokens.typography.meta, color: palette().muted, lineHeight: 19 }}>
                      {copy().draft.emptyHint}
                    </Text>
                  </CardContent>
                </Card>
              );
            }
            return (
              <View testID="tasks.draft.messages" style={{ gap: tokens.spacing.sm }}>
                {current.messages.map((msg) => (
                  <Card
                    testID={`tasks.draft.msg.${msg.id}`}
                    style={{
                      backgroundColor:
                        msg.role === "user" ? palette().surfaceElevated : palette().surface,
                      borderColor: palette().border,
                      borderWidth: 1,
                      borderRadius: tokens.radius.md,
                    }}
                  >
                    <CardContent style={{ padding: tokens.spacing.md, gap: 4 }}>
                      <Badge variant={msg.role === "user" ? "secondary" : "outline"}>
                        {msg.role === "user" ? tr("You") : tr("Assistant")}
                      </Badge>
                      <Text
                        style={{
                          fontSize: tokens.typography.meta,
                          color: palette().text,
                          lineHeight: 19,
                        }}
                      >
                        {msg.text}
                      </Text>
                    </CardContent>
                  </Card>
                ))}
              </View>
            );
          }}

          {() =>
            view()?.running ? (
              <View
                testID="tasks.draft.running"
                style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.sm }}
              >
                <Spinner size="sm" />
                <Text style={{ fontSize: tokens.typography.meta, color: palette().muted }}>
                  {copy().draft.running}
                </Text>
              </View>
            ) : null
          }

          {() => {
            const current = view();
            if (!current?.error) return null;
            return (
              <SettingsNotice
                testID="tasks.draft.viewError"
                tone="error"
                message={current.error}
              />
            );
          }}

          {() => {
            void pendingTick();
            const current = view();
            if (!current?.proposal) return null;
            const proposal = current.proposal;
            const occurrences = current.preview?.occurrences ?? [];
            const warnings = (current.preview?.warnings ?? []).map((w) =>
              formatScheduleWarning(w, props.locale),
            );
            const canConfirm =
              !current.running &&
              !current.error &&
              Boolean(current.digest) &&
              Boolean(current.turnId) &&
              !confirming() &&
              !draft?.pending &&
              !props.readOnly;

            return (
              <Card
                testID="tasks.draft.proposal"
                style={{
                  backgroundColor: palette().surfaceElevated,
                  borderColor: palette().border,
                  borderWidth: 1,
                  borderRadius: tokens.radius.md,
                }}
              >
                <CardContent style={{ padding: tokens.spacing.md, gap: tokens.spacing.sm }}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: tokens.spacing.sm,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Icon icon={CalendarClock} size={15} class={iconClassFor(colorScheme(), "default")} />
                      <Text
                        style={{
                          fontSize: tokens.typography.body,
                          fontWeight: "600",
                          color: palette().text,
                        }}
                      >
                        {copy().draft.proposalTitle}
                      </Text>
                    </View>
                    {current.timeZone ? (
                      <Badge variant="info">{current.timeZone}</Badge>
                    ) : null}
                  </View>

                  <Separator />

                  {proposal.objective ? (
                    <View style={{ gap: 2 }}>
                      <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette().muted }}>
                        {copy().draft.proposalObjective}
                      </Text>
                      <Text style={{ fontSize: tokens.typography.meta, color: palette().text }}>
                        {proposal.objective}
                      </Text>
                    </View>
                  ) : null}

                  <View style={{ gap: 2 }}>
                    <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette().muted }}>
                      {copy().draft.proposalSchedule}
                    </Text>
                    <Text style={{ fontSize: tokens.typography.meta, color: palette().text }}>
                      {describeProposalSchedule(proposal, props.locale)}
                    </Text>
                  </View>

                  {occurrences.length > 0 ? (
                    <View testID="tasks.draft.preview" style={{ gap: 4 }}>
                      <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette().muted }}>
                        {copy().draft.proposalPreview}
                      </Text>
                      {occurrences.slice(0, 5).map((occ) => (
                        <Text style={{ fontSize: tokens.typography.micro, color: palette().text }}>
                          {`• ${occ.localTime || formatTimestampShort(occ.at, props.locale)}`}
                        </Text>
                      ))}
                    </View>
                  ) : null}

                  {warnings.length > 0 ? (
                    <SettingsNotice
                      testID="tasks.draft.previewWarnings"
                      tone="warning"
                      compact
                      message={warnings.join(" · ")}
                    />
                  ) : null}

                  <View style={{ flexDirection: "row", justifyContent: "flex-end", paddingTop: 4 }}>
                    <Button
                      testID="tasks.draft.confirm"
                      variant="default"
                      size="sm"
                      loading={confirming()}
                      disabled={!canConfirm}
                      onPress={() => void handleConfirm()}
                    >
                      <Icon icon={Check} size={13} class={iconClassFor(colorScheme(), "inverted")} />
                      {confirming() ? copy().draft.confirming : copy().draft.confirm}
                    </Button>
                  </View>
                </CardContent>
              </Card>
            );
          }}
        </View>
      </Scroll>

      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-end",
          gap: tokens.spacing.sm,
          borderTopWidth: 1,
          borderColor: palette().border,
          paddingTop: tokens.spacing.sm,
        }}
      >
        <View style={{ flex: 1 }}>
          <Textarea
            testID="tasks.draft.input"
            size="sm"
            value={input()}
            placeholder={copy().draft.placeholder}
            disabled={(() => {
              void pendingTick();
              return sending() || starting() || Boolean(draft?.pending) || props.readOnly;
            })()}
            onChange={(e) => input.set(e.value)}
            style={{ maxHeight: 110 }}
          />
        </View>
        <Button
          testID="tasks.draft.send"
          variant="default"
          size="sm"
          loading={sending() || starting()}
          disabled={(() => {
            void pendingTick();
            return (
              !input().trim() ||
              sending() ||
              starting() ||
              Boolean(draft?.pending) ||
              props.readOnly
            );
          })()}
          onPress={() => void handleSend()}
        >
          <Icon icon={Send} size={13} class={iconClassFor(colorScheme(), "inverted")} />
          {copy().draft.send}
        </Button>
      </View>
    </View>
  );
}
