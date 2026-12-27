import { statusText, tr } from "../../shared/i18n";
import { Scroll, Text, View, colorScheme, computed, effect, signal, untracked } from "nsh";
import { windowState } from "nsh/desktop";
import { DiffView } from "nsh/base";
import { Icon } from "nsh-icon";
import {
  AlertCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileDiff,
  Globe,
  MessageCircleQuestion,
  Pencil,
  RefreshCw,
  Shield,
  SquareTerminal,
} from "nsh-icon-lucide";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  Input,
  Separator,
  Spinner,
} from "nsh-longbridge";
import { calmNoticeColors, iconClassFor, l2CardStyle } from "../../ui-kit/design";
import { hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { estimateDiffViewHeight, safeOwnGet, safeOwnSet } from "./chatFormat";
import type { ApprovalCard, DecisionCard, QuestionCard } from "./decisions";
import type { Decision, ReadingSnapshot, SessionCapabilities } from "./types";
import type { ExistingThreadWorkflow } from "./workflows";

export type DecisionCardsProps = {
  snapshot: () => ReadingSnapshot;
  workflow: ExistingThreadWorkflow;
  caps: SessionCapabilities;
  fail: (message: string) => void;
};

const DECISION_LABELS: Record<Decision, string> = {
  get allowOnce() { return tr("Allow once"); },
  get allowSession() { return tr("Allow for session"); },
  get allowProject() { return tr("Allow for project"); },
  get deny() { return tr("Deny"); },
};

function approvalHeaderMeta(card: ApprovalCard) {
  switch (card.payload.kind) {
    case "commandExecution":
      return { title: tr("Terminal approval"), icon: SquareTerminal };
    case "fileChange":
      return { title: tr("File change approval"), icon: FileDiff };
    case "browserAction":
      return { title: tr("Browser action approval"), icon: Globe };
    default:
      return { title: tr("Tool approval"), icon: Shield };
  }
}

function reviewFallbackCopy(fallback: string): { badge: string; detail: string; icon: typeof Clock } {
  if (fallback === "timeout") {
    return {
      badge: tr("Auto review timed out"),
      detail: tr("Automatic review timed out. Review the arguments below and choose manually."),
      icon: Clock,
    };
  }
  return {
    badge: tr("Auto review unavailable"),
    detail: tr("Automatic review is unavailable for this request. Confirm manually before continuing."),
    icon: AlertCircle,
  };
}

/**
 * 结构化审批与多题问答决策卡（彻底替代原始 JSON 审批弹窗）：
 * - 严格绑定每线程 `workflow.decisions`（`DecisionController`）；
 * - 同步修改及异步起止后立即重读 `snapshot()` 驱动视图；
 * - 多待办队列提供 1/N（1-based）切换条（`select(index)`）；
 * - UNKNOWN 状态锁死重复提交，仅提供 `Refresh` 按钮查原 `commandId` 的 `command.read`。
 */
export function DecisionCards(props: DecisionCardsProps) {
  const { workflow, caps } = props;
  const decisions = workflow.decisions;
  const snap = signal(decisions.snapshot());
  const submitError = signal("");
  const contextOpen = signal(false);
  const customModeByQuestion = signal<Record<string, boolean>>(
    Object.create(null) as Record<string, boolean>,
  );
  let lastQueueSig = "";
  let autoRequestedKey = "";
  let unknownCheckedKey = "";

  const sync = () => {
    snap.set(decisions.snapshot());
  };

  const activeKey = () => {
    const cur = snap();
    const item = cur.queue[cur.selected];
    return item ? `${item.turnId}:${item.requestId}:${item.argumentsDigest ?? ""}` : "";
  };

  const runRefresh = async () => {
    submitError.set("");
    const pending = decisions.refresh();
    sync();
    try {
      await pending;
    } catch (error) {
      submitError.set(error instanceof Error ? error.message : String(error));
    } finally {
      sync();
    }
  };

  const runSelect = async (index: number) => {
    submitError.set("");
    contextOpen.set(false);
    const pending = decisions.select(index);
    sync();
    try {
      await pending;
    } catch (error) {
      submitError.set(error instanceof Error ? error.message : String(error));
    } finally {
      sync();
    }
  };

  const runSubmit = async (card: DecisionCard, decision?: Decision) => {
    submitError.set("");
    const pending = decisions.submit(card, decision);
    sync();
    try {
      await pending;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      submitError.set(message);
      props.fail(message);
    } finally {
      sync();
    }
  };

  effect(() => {
    const s = props.snapshot();
    const pending = s.desktop?.interactions?.filter((i) => i.status === "pending") ?? [];
    const queueSig = JSON.stringify([s.generation, s.freshness, pending]);
    untracked(() => {
      const changed = queueSig !== lastQueueSig;
      if (changed) {
        lastQueueSig = queueSig;
        decisions.update(pending, s.generation ?? 0);
      }
      const cur = decisions.snapshot();
      const item = cur.queue[cur.selected];
      const key = item
        ? `${s.generation ?? 0}:${item.turnId}:${item.requestId}:${item.argumentsDigest ?? ""}`
        : "";
      const shouldAutoLoad =
        cur.count > 0 &&
        caps.canApprove !== false &&
        Boolean(workflow.actions()) &&
        !cur.detail &&
        !cur.submission &&
        Boolean(key) &&
        autoRequestedKey !== key;
      const shouldCheckUnknownOnMount =
        cur.count > 0 &&
        caps.canApprove !== false &&
        Boolean(workflow.actions()) &&
        cur.submission?.kind === "unknown" &&
        !cur.detail &&
        Boolean(key) &&
        unknownCheckedKey !== `${key}:${cur.submission.commandId}`;
      if (shouldAutoLoad) autoRequestedKey = key;
      else if (cur.count === 0) autoRequestedKey = "";
      if (shouldCheckUnknownOnMount && cur.submission) {
        unknownCheckedKey = `${key}:${cur.submission.commandId}`;
      } else if (cur.count === 0) {
        unknownCheckedKey = "";
      }

      if (changed || shouldAutoLoad || shouldCheckUnknownOnMount || cur.count === 0) {
        queueMicrotask(() => {
          if (changed) sync();
          if (cur.count === 0) submitError.set("");
          if (shouldAutoLoad || shouldCheckUnknownOnMount) void runRefresh();
        });
      }
    });
  });

  const hasPending = computed(() => snap().count > 0);
  // 返回原始字符串键：只有提交状态/详情状态/当前卡片令牌变化时才切换正文组件，
  // 提问步进与每次按键输入期间严格保持 <QuestionCardView> 与 <Input> 挂载不丢焦。
  const bodyKey = computed(() => {
    const cur = snap();
    const sub = cur.submission;
    if (sub?.kind === "unknown") return `unknown:${sub.commandId}`;
    if (sub?.kind === "accepted") return "accepted";
    const detail = cur.detail;
    if (!detail) return `idle:${cur.selected}`;
    if (detail.kind === "loading") return `loading:${cur.selected}`;
    if (detail.kind === "error") return `error:${detail.code}:${detail.message}`;
    return `ready:${detail.value.kind}:${detail.value.review.interactionId}:${detail.value.review.reviewToken}`;
  });

  const isLocked = () => {
    const sub = snap().submission;
    return (
      sub?.kind === "submitting" ||
      sub?.kind === "unknown" ||
      sub?.kind === "accepted" ||
      caps.canApprove === false
    );
  };
  const isSubmitting = () => snap().submission?.kind === "submitting";

  return (
    <>
      {() => {
        if (!hasPending()) return null;

        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const notice = calmNoticeColors(scheme);

        return (
          <Card
            testID="decision.card"
            style={l2CardStyle(scheme, { expanded: true })}
          >
            {/* 多待办队列 1/N 切换栏 */}
            {() => {
              const cur = snap();
              if (cur.count <= 1) return null;
              const s = colorScheme();
              const p = surfacePalette(s);
              const line = hairlineTokens(s);
              const busy = cur.submission?.kind === "submitting";
              return (
                <View
                  testID="decision.queue"
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    paddingLeft: tokens.spacing.md,
                    paddingRight: tokens.spacing.sm,
                    paddingTop: 8,
                    paddingBottom: 8,
                    borderBottomWidth: line.width,
                    borderColor: line.resting,
                    gap: tokens.spacing.xs,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Badge variant="warning">{`${cur.selected + 1} / ${cur.count}`}</Badge>
                    <Text style={{ fontSize: tokens.typography.meta, color: p.muted }}>
                      {tr("Pending decisions")}
                    </Text>
                  </View>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <Button
                      variant="ghost"
                      size="xs"
                      iconOnly
                      testID="decision.queue.prev"
                      accessibilityLabel={tr("Previous pending decision")}
                      disabled={busy || cur.selected <= 0}
                      onPress={() => void runSelect(cur.selected - 1)}
                    >
                      <Icon icon={ChevronLeft} size={14} class={iconClassFor(s, "default")} />
                    </Button>
                    <Text
                      testID="decision.queue.indicator"
                      style={{ fontSize: tokens.typography.meta, fontWeight: "500", color: p.text }}
                    >
                      {`${cur.selected + 1} / ${cur.count}`}
                    </Text>
                    <Button
                      variant="ghost"
                      size="xs"
                      iconOnly
                      testID="decision.queue.next"
                      accessibilityLabel={tr("Next pending decision")}
                      disabled={busy || cur.selected >= cur.count - 1}
                      onPress={() => void runSelect(cur.selected + 1)}
                    >
                      <Icon icon={ChevronRight} size={14} class={iconClassFor(s, "default")} />
                    </Button>
                  </View>
                </View>
              );
            }}

            {/* 细粒度正文槽位：提问输入和切题时保持卡片与输入框挂载不丢焦 */}
            {() => {
              const mode = bodyKey();
              const cur = untracked(() => snap());
              const s = colorScheme();
              const p = surfacePalette(s);

              if (mode.startsWith("unknown:") && cur.submission?.kind === "unknown") {
                const sub = cur.submission;
                return (
                  <CardContent style={{ padding: tokens.spacing.md, gap: tokens.spacing.sm }}>
                    {() => {
                      const liveDetail = snap().detail;
                      const liveScheme = colorScheme();
                      const refreshErr = liveDetail?.kind === "error" ? liveDetail : undefined;
                      const refreshing = liveDetail?.kind === "loading";
                      return (
                        <View style={{ gap: tokens.spacing.sm }}>
                          <Alert variant="warning" testID="decision.unknown">
                            <AlertTitle>{tr("Submission status unconfirmed")}</AlertTitle>
                            <AlertDescription>
                              {tr("The decision was not resent automatically. Refresh to check the original receipt.")}
                            </AlertDescription>
                            <AlertAction>
                              <Button
                                variant="outline"
                                size="xs"
                                testID="decision.refresh"
                                disabled={refreshing}
                                onPress={() => void runRefresh()}
                              >
                                <Icon icon={RefreshCw} size={12} class={iconClassFor(liveScheme, "default")} />
                                {tr("Refresh")}
                              </Button>
                            </AlertAction>
                          </Alert>
                          {refreshErr ? (
                            <Alert variant="destructive" testID="decision.unknown.refreshError">
                              <AlertTitle>{tr("Receipt refresh failed · {0}", statusText(refreshErr.code))}</AlertTitle>
                              <AlertDescription>{statusText(refreshErr.message)}</AlertDescription>
                            </Alert>
                          ) : null}
                        </View>
                      );
                    }}
                  </CardContent>
                );
              }

              if (mode === "accepted") {
                return (
                  <CardContent style={{ padding: tokens.spacing.md }}>
                    <View
                      testID="decision.accepted"
                      role="status"
                      style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
                    >
                      <Spinner size="xs" />
                      <Text style={{ fontSize: tokens.typography.meta, color: p.muted }}>
                        {tr("Decision submitted · waiting for execution update…")}
                      </Text>
                    </View>
                  </CardContent>
                );
              }

              if (mode.startsWith("idle:") || mode.startsWith("loading:")) {
                const label = cur.queue[cur.selected]?.tool ?? cur.queue[cur.selected]?.kind ?? tr("decision");
                return (
                  <CardContent style={{ padding: tokens.spacing.md }}>
                    <View
                      testID="decision.loading"
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <Spinner size="xs" />
                        <Text style={{ fontSize: tokens.typography.meta, color: p.muted }}>
                          {tr("Loading {0} details…", label)}
                        </Text>
                      </View>
                      {mode.startsWith("idle:") ? (
                        <Button
                          variant="outline"
                          size="xs"
                          testID="decision.load"
                          onPress={() => void runRefresh()}
                        >
                          {tr("Load")}
                        </Button>
                      ) : null}
                    </View>
                  </CardContent>
                );
              }

              if (mode.startsWith("error:") && cur.detail?.kind === "error") {
                const err = cur.detail;
                return (
                  <CardContent style={{ padding: tokens.spacing.md, gap: tokens.spacing.sm }}>
                    <Alert variant="destructive" testID="decision.error">
                      <AlertTitle>{tr("Decision unavailable · {0}", statusText(err.code))}</AlertTitle>
                      <AlertDescription>{statusText(err.message)}</AlertDescription>
                      <AlertAction>
                        <Button
                          variant="outline"
                          size="xs"
                          testID="decision.retry"
                          onPress={() => void runRefresh()}
                        >
                          <Icon icon={RefreshCw} size={12} class={iconClassFor(s, "default")} />
                          {tr("Retry")}
                        </Button>
                      </AlertAction>
                    </Alert>
                  </CardContent>
                );
              }

              if (cur.detail?.kind === "ready" && cur.detail.value.kind === "approval") {
                const approvalCard = cur.detail.value;
                return (
                  <ApprovalCardView
                    card={approvalCard}
                    locked={isLocked}
                    submitting={isSubmitting}
                    errorMessage={() => submitError()}
                    contextOpen={() => contextOpen()}
                    onToggleContext={() => contextOpen.set(!contextOpen())}
                    onDecide={(decision) => void runSubmit(approvalCard, decision)}
                  />
                );
              }

              if (cur.detail?.kind === "ready" && cur.detail.value.kind === "question") {
                const questionCard = cur.detail.value;
                return (
                  <QuestionCardView
                    keyId={untracked(() => activeKey())}
                    card={questionCard}
                    stepIndex={() => snap().step}
                    answers={() => snap().answers}
                    locked={isLocked}
                    submitting={isSubmitting}
                    errorMessage={() => submitError()}
                    customModes={() => customModeByQuestion()}
                    onToggleCustom={(qId, next) =>
                      customModeByQuestion.set(safeOwnSet(customModeByQuestion(), qId, next))
                    }
                    onStep={(nextIndex) => {
                      decisions.step(nextIndex);
                      sync();
                    }}
                    onAnswer={(text, index) => {
                      submitError.set("");
                      decisions.answer(text, index);
                      sync();
                    }}
                    onSubmit={() => void runSubmit(questionCard)}
                  />
                );
              }

              return null;
            }}

            {caps.canApprove === false ? (
              <View
                style={{
                  paddingLeft: tokens.spacing.md,
                  paddingRight: tokens.spacing.md,
                  paddingBottom: tokens.spacing.sm,
                }}
              >
                <Text style={{ fontSize: tokens.typography.micro, color: notice.text }}>
                  {tr("Approval actions are unavailable in this session.")}
                </Text>
              </View>
            ) : null}
          </Card>
        );
      }}
    </>
  );
}

function approvalPreview(payload: ApprovalCard["payload"]) {
  switch (payload.kind) {
    case "commandExecution": return "$ " + (payload.command || tr("(command)"));
    case "fileChange": return payload.files[0]?.path || tr("Workspace file");
    case "browserAction":
      return formatBrowserStepLine(payload.steps[0] ?? payload.plan, 0);
    case "generic": return JSON.stringify(payload.args);
  }
}

function ApprovalCardView(props: {
  card: ApprovalCard;
  locked: () => boolean;
  submitting: () => boolean;
  errorMessage: () => string;
  contextOpen: () => boolean;
  onToggleContext: () => void;
  onDecide: (decision: Decision) => void;
}) {
  const { card } = props;
  const collapsed = signal(false);
  const meta = approvalHeaderMeta(card);
  const fallback = card.reviewFallback ? reviewFallbackCopy(card.reviewFallback) : null;
  const body = card.review.body;
  const reason =
    typeof body.reason === "string"
      ? body.reason
      : typeof body.justification === "string"
        ? body.justification
        : typeof body.effectiveArguments?.purpose === "string"
          ? body.effectiveArguments.purpose
          : "";

  return (
    <View
      testID="decision.approval"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !props.locked() && card.decisions.includes("deny")) {
          props.onDecide("deny");
        }
      }}
    >
      {() => {
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const notice = calmNoticeColors(scheme);
        const isLocked = props.locked();
        const isSubmitting = props.submitting();
        const isContextOpen = props.contextOpen();
        const err = props.errorMessage();

        function header() {
          return (
            <CardHeader
              style={{
                paddingLeft: tokens.spacing.md,
                paddingRight: tokens.spacing.md,
                paddingTop: tokens.spacing.sm,
                paddingBottom: tokens.spacing.xs,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: tokens.spacing.xs,
                  flexWrap: "wrap",
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Icon icon={meta.icon} size={15} class={iconClassFor(scheme, "default")} />
                  <Text style={{ fontSize: tokens.typography.body, fontWeight: "600", color: palette.text }}>
                    {meta.title}
                  </Text>
                  {body.tool ? <Badge variant="secondary">{body.tool}</Badge> : null}
                </View>
                {fallback ? (
                  <Badge variant="warning" testID="decision.approval.fallbackBadge">
                    {fallback.badge}
                  </Badge>
                ) : null}
                <Button
                  variant="ghost"
                  size="xs"
                  expandable
                  expanded={!collapsed()}
                  testID="decision.approval.toggle"
                  onPress={() => collapsed.set(!collapsed())}
                >
                  <Icon icon={collapsed() ? ChevronRight : ChevronDown} size={12} class={iconClassFor(scheme, "muted")} />
                  {collapsed() ? tr("Show details") : tr("Hide details")}
                </Button>
              </View>
            </CardHeader>
          );
        }

        const details = () => collapsed() ? (
          <Text style={{ numberOfLines: 1, textOverflow: "ellipsis", fontSize: tokens.typography.meta, color: palette.text }}>
            {approvalPreview(card.payload)}
          </Text>
        ) : (
          <Scroll
            testID="decision.approval.details"
            style={{ maxHeight: Math.min(200, Math.max(64, (windowState()?.contentBounds.size.height ?? 720) - 440)) }}
          >
            <View style={{ gap: tokens.spacing.sm }}>
              {/* reviewFallback 面板 */}
              {fallback ? (
                <View
                  testID="decision.approval.fallback"
                  role="status"
                  style={{
                    borderRadius: tokens.radius.sm,
                    borderWidth: 1,
                    borderColor: notice.border,
                    backgroundColor: notice.bg,
                    padding: tokens.spacing.xs,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  <Icon icon={fallback.icon} size={13} class={iconClassFor(scheme, "muted")} />
                  <Text style={{ flex: 1, fontSize: tokens.typography.micro, color: notice.text }}>
                    {fallback.detail}
                  </Text>
                </View>
              ) : null}

              {reason ? (
                <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>{reason}</Text>
              ) : null}

              {/* 结构化载荷预览：命令 / 文件更改 / 浏览器步骤 / 通用工具 */}
              {card.payload.kind === "commandExecution" ? (
                <View
                  style={{
                    borderRadius: tokens.radius.sm,
                    borderWidth: 1,
                    borderColor: palette.border,
                    backgroundColor: palette.surfaceElevated,
                    padding: tokens.spacing.sm,
                    gap: 4,
                  }}
                >
                  <Text style={{ fontSize: tokens.typography.meta, fontWeight: "600", color: palette.text }}>
                    {`$ ${card.payload.command || tr("(command)")}`}
                  </Text>
                  {card.payload.cwd ? (
                    <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                      {tr("Working directory: {0}", card.payload.cwd)}
                    </Text>
                  ) : null}
                </View>
              ) : card.payload.kind === "fileChange" ? (
                <View style={{ gap: 6 }}>
                  {card.payload.files.map((file) => (
                    <View
                      style={{
                        borderRadius: tokens.radius.sm,
                        borderWidth: 1,
                        borderColor: palette.border,
                        backgroundColor: palette.surfaceElevated,
                        overflow: "hidden",
                      }}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          paddingLeft: tokens.spacing.sm,
                          paddingRight: tokens.spacing.sm,
                          paddingTop: 5,
                          paddingBottom: 5,
                          gap: 6,
                        }}
                      >
                        <Text style={{ flex: 1, fontSize: tokens.typography.meta, fontWeight: "500", color: palette.text }}>
                          {file.path || tr("Workspace file")}
                        </Text>
                        <Badge variant="outline">
                          {file.patches.length === 1 ? tr("1 patch") : tr("{0} patches", file.patches.length)}
                        </Badge>
                      </View>
                      {file.diff ? (
                        <DiffView
                          layout="unified"
                          fontSize={tokens.typography.meta}
                          patch={file.diff}
                          style={{ height: estimateDiffViewHeight(file.diff, 180) }}
                        />
                      ) : null}
                    </View>
                  ))}
                </View>
              ) : card.payload.kind === "browserAction" ? (
                <BrowserApprovalPreview plan={card.payload.plan} steps={card.payload.steps} />
              ) : (
                <View
                  style={{
                    borderRadius: tokens.radius.sm,
                    borderWidth: 1,
                    borderColor: palette.border,
                    backgroundColor: palette.surfaceElevated,
                    padding: tokens.spacing.sm,
                    gap: 4,
                  }}
                >
                  {Object.keys(card.payload.args).length > 0 ? (
                    Object.entries(card.payload.args)
                      .slice(0, 6)
                      .map(([k, v]) => (
                        <Text style={{ fontSize: tokens.typography.micro, color: palette.text }}>
                          {`${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`}
                        </Text>
                      ))
                  ) : (
                    <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                      {tr("No extra arguments")}
                    </Text>
                  )}
                </View>
              )}

              {/* 可折叠请求上下文详情 */}
              <View style={{ gap: 4 }}>
                <View style={{ flexDirection: "row", alignItems: "center" }}>
                  <Button
                    variant="ghost"
                    size="xs"
                    expandable
                    expanded={isContextOpen}
                    testID="decision.approval.contextToggle"
                    onPress={props.onToggleContext}
                  >
                    <Icon
                      icon={isContextOpen ? ChevronDown : ChevronRight}
                      size={12}
                      class={iconClassFor(scheme, "muted")}
                    />
                    {isContextOpen ? tr("Hide request context") : tr("Request context")}
                  </Button>
                </View>
                {isContextOpen ? (
                  <View
                    style={{
                      borderRadius: tokens.radius.sm,
                      borderWidth: 1,
                      borderColor: palette.border,
                      backgroundColor: palette.bg,
                      padding: tokens.spacing.xs,
                    }}
                  >
                    <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                      {JSON.stringify(card.review.body.effectiveArguments ?? {}, null, 2)}
                    </Text>
                  </View>
                ) : null}
              </View>
            </View>
          </Scroll>
        );

        return (
          <>
            {header}

            <CardContent
              style={{
                paddingLeft: tokens.spacing.md,
                paddingRight: tokens.spacing.md,
                paddingBottom: tokens.spacing.md,
                gap: tokens.spacing.sm,
              }}
            >
              {details}

              {err ? (
                <Alert variant="destructive" testID="decision.submitError">
                  <AlertTitle>{tr("Could not submit decision")}</AlertTitle>
                  <AlertDescription>{statusText(err)}</AlertDescription>
                </Alert>
              ) : null}

              <Separator />

              {/* 仅渲染 card.decisions 允许的按钮；Esc 触发 deny */}
              <View
                testID="decision.approval.actions"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: tokens.spacing.xs,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: tokens.spacing.xs }}>
                  {card.decisions.map((decision) => (
                    <Button
                      variant={
                        decision === "allowOnce"
                          ? "default"
                          : decision === "deny"
                            ? "destructive"
                            : "outline"
                      }
                      size="sm"
                      loading={isSubmitting}
                      disabled={isLocked}
                      testID={`decision.approval.${decision}`}
                      onPress={() => props.onDecide(decision)}
                    >
                      {DECISION_LABELS[decision]}
                    </Button>
                  ))}
                </View>
                {card.decisions.includes("deny") ? (
                  <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                    {tr("Esc to deny")}
                  </Text>
                ) : null}
              </View>
            </CardContent>
          </>
        );
      }}
    </View>
  );
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function formatBrowserTarget(target: Record<string, unknown> | undefined): string {
  if (!target) return "";
  const role = typeof target.role === "string" ? target.role : "";
  const name = typeof target.name === "string" ? target.name : "";
  const ref = typeof target.ref === "string" ? `[${target.ref}]` : "";
  const selector = typeof target.selector === "string" ? target.selector : "";
  return [role, name, ref, selector].filter(Boolean).join(" ");
}

function formatBrowserStepLine(step: Record<string, unknown>, index: number): string {
  const action = asRecord(step.action);
  const kind = String(action?.kind ?? step.operation ?? "step");
  const parts: string[] = [`${index + 1}. ${kind}`];
  const target = formatBrowserTarget(asRecord(step.target));
  if (target) parts.push(target);
  if (typeof step.url === "string" && step.url) parts.push(tr("URL: {0}", step.url));
  if (action) {
    if (action.kind === "fill" && typeof action.value === "string") {
      parts.push(`Fill: ${action.value}`);
    } else if (action.kind === "selectOption" && typeof action.value === "string") {
      parts.push(`Option: ${action.value}`);
    } else if (action.kind === "setChecked" && typeof action.checked === "boolean") {
      parts.push(`Checked: ${action.checked ? "yes" : "no"}`);
    } else if ((action.kind === "press" || action.kind === "pressAt") && typeof action.key === "string") {
      parts.push(`Key: ${action.key}`);
    }
    if ((action.kind === "clickAt" || action.kind === "pressAt") && action.x != null && action.y != null) {
      parts.push(`Coords: ${action.x}, ${action.y}`);
    }
    if (action.kind === "drag" && action.fromX != null && action.toX != null) {
      parts.push(`Drag: ${action.fromX}, ${action.fromY} -> ${action.toX}, ${action.toY}`);
    }
    if (action.kind === "scroll" && (action.deltaX != null || action.deltaY != null)) {
      parts.push(`Scroll: ${action.deltaX ?? 0}, ${action.deltaY ?? 0}`);
    }
    if (action.kind === "wait" && action.timeoutMs != null) {
      parts.push(
        `${action.timeoutMs}ms · ${action.condition ? JSON.stringify(action.condition) : "delay"}`,
      );
    }
  }
  return parts.join(" · ");
}

function BrowserApprovalPreview(props: {
  plan: Record<string, unknown>;
  steps: Record<string, unknown>[];
}) {
  const scheme = colorScheme();
  const palette = surfacePalette(scheme);
  const { plan, steps } = props;
  const url = typeof plan.url === "string" ? plan.url : "";
  const origin =
    typeof plan.targetOrigin === "string"
      ? plan.targetOrigin
      : typeof plan.origin === "string"
        ? plan.origin
        : "";
  const topAction = asRecord(plan.action);
  const topOp = String(topAction?.kind ?? plan.operation ?? "");
  const topTarget = formatBrowserTarget(asRecord(plan.target));
  const docScope = asRecord(asRecord(plan.document)?.scope);
  const canonicalFile = typeof docScope?.canonicalFile === "string" ? docScope.canonicalFile : "";

  return (
    <View
      testID="decision.approval.browserPreview"
      style={{
        borderRadius: tokens.radius.sm,
        borderWidth: 1,
        borderColor: palette.border,
        backgroundColor: palette.surfaceElevated,
        padding: tokens.spacing.sm,
        gap: 4,
      }}
    >
      {url || origin ? (
        <Text style={{ fontSize: tokens.typography.meta, fontWeight: "500", color: palette.text }}>
          {url ? (origin ? tr("URL: {0} ({1})", url, origin) : tr("URL: {0}", url)) : tr("Origin: {0}", origin)}
        </Text>
      ) : null}
      {topOp || topTarget ? (
        <Text style={{ fontSize: tokens.typography.micro, color: palette.text }}>
          {tr("Action: {0}", [topOp, topTarget].filter(Boolean).join(" · "))}
        </Text>
      ) : null}
      {canonicalFile ? (
        <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
          {tr("Document: {0}", canonicalFile)}
        </Text>
      ) : null}
      {steps.map((step, i) => (
        <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
          {formatBrowserStepLine(step, i)}
        </Text>
      ))}
    </View>
  );
}

function QuestionCardView(props: {
  keyId: string;
  card: QuestionCard;
  stepIndex: () => number;
  answers: () => Record<string, string>;
  locked: () => boolean;
  submitting: () => boolean;
  errorMessage: () => string;
  customModes: () => Record<string, boolean>;
  onToggleCustom: (questionId: string, next: boolean) => void;
  onStep: (index: number) => void;
  onAnswer: (text: string, index?: number) => void;
  onSubmit: () => void;
}) {
  const { card } = props;
  const questions = card.questions;

  const safeIndex = () => Math.max(0, Math.min(props.stepIndex(), questions.length - 1));
  const currentQuestion = () => questions[safeIndex()];
  const currentValue = () => {
    const q = currentQuestion();
    const raw = q ? safeOwnGet(props.answers(), q.id) : undefined;
    return typeof raw === "string" ? raw : "";
  };
  const isCustomActive = () => {
    const q = currentQuestion();
    if (!q) return false;
    const hasOptions = q.options.length > 0;
    const val = currentValue();
    const matchesOption = hasOptions && q.options.includes(val);
    return (
      !hasOptions ||
      (q.allowCustomText &&
        (Boolean(safeOwnGet(props.customModes(), q.id)) || (val.length > 0 && !matchesOption)))
    );
  };

  const showCustomInput = computed(() => {
    const q = currentQuestion();
    if (!q || !isCustomActive()) return "";
    return `${safeIndex()}:${q.id}`;
  });

  return (
    <View testID="decision.question">
      {() => {
        const question = currentQuestion();
        if (!question) return null;
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const idx = safeIndex();
        const hasNext = idx < questions.length - 1;
        const isLocked = props.locked();
        return (
          <CardHeader
            style={{
              paddingLeft: tokens.spacing.md,
              paddingRight: tokens.spacing.md,
              paddingTop: tokens.spacing.sm,
              paddingBottom: tokens.spacing.xs,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: tokens.spacing.xs,
                flexWrap: "wrap",
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                <Icon icon={MessageCircleQuestion} size={15} class={iconClassFor(scheme, "default")} />
                <Text style={{ fontSize: tokens.typography.body, fontWeight: "600", color: palette.text }}>
                  {question.title}
                </Text>
              </View>
              {questions.length > 1 ? (
                <View
                  testID="decision.question.stepper"
                  style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
                >
                  <Button
                    variant="ghost"
                    size="xs"
                    iconOnly
                    testID="decision.question.prev"
                    accessibilityLabel={tr("Previous question")}
                    disabled={isLocked || idx <= 0}
                    onPress={() => props.onStep(idx - 1)}
                  >
                    <Icon icon={ChevronLeft} size={14} class={iconClassFor(scheme, "default")} />
                  </Button>
                  <Text
                    testID="decision.question.progress"
                    style={{ fontSize: tokens.typography.meta, fontWeight: "500", color: palette.text }}
                  >
                    {`${idx + 1} / ${questions.length}`}
                  </Text>
                  <Button
                    variant="ghost"
                    size="xs"
                    iconOnly
                    testID="decision.question.next"
                    accessibilityLabel={tr("Next question")}
                    disabled={isLocked || !hasNext}
                    onPress={() => props.onStep(idx + 1)}
                  >
                    <Icon icon={ChevronRight} size={14} class={iconClassFor(scheme, "default")} />
                  </Button>
                </View>
              ) : null}
            </View>
          </CardHeader>
        );
      }}

      <CardContent
        style={{
          paddingLeft: tokens.spacing.md,
          paddingRight: tokens.spacing.md,
          paddingBottom: tokens.spacing.md,
          gap: tokens.spacing.sm,
        }}
      >
        {/* 选项按钮组 */}
        {() => {
          const question = currentQuestion();
          if (!question || question.options.length === 0) return null;
          const scheme = colorScheme();
          const idx = safeIndex();
          const val = currentValue();
          const customActive = isCustomActive();
          const isLocked = props.locked();
          return (
            <View
              testID="decision.question.options"
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                gap: tokens.spacing.xs,
              }}
            >
              {question.options.map((option, optIdx) => {
                const selected = !customActive && val === option;
                return (
                  <Button
                    variant={selected ? "default" : "outline"}
                    size="sm"
                    selected={selected}
                    disabled={isLocked}
                    testID={`decision.question.option.${optIdx}`}
                    onPress={() => {
                      props.onToggleCustom(question.id, false);
                      props.onAnswer(option, idx);
                    }}
                  >
                    {option}
                  </Button>
                );
              })}
              {question.allowCustomText ? (
                <Button
                  variant={customActive ? "secondary" : "ghost"}
                  size="sm"
                  selected={customActive}
                  disabled={isLocked}
                  testID="decision.question.customToggle"
                  onPress={() => props.onToggleCustom(question.id, !customActive)}
                >
                  <Icon icon={Pencil} size={12} class={iconClassFor(scheme, "default")} />
                  {tr("Custom answer")}
                </Button>
              ) : null}
            </View>
          );
        }}

        {/* 自定义文本输入（仅在 showCustomInput 键切换时挂卸，输入期间保焦不重建） */}
        {() => {
          const inputSlot = showCustomInput();
          if (!inputSlot) return null;
          const question = untracked(() => currentQuestion());
          if (!question) return null;
          const idx = untracked(() => safeIndex());
          return (
            <Input
              testID="decision.question.customInput"
              accessibilityLabel={question.title}
              placeholder={tr("Type your answer…")}
              value={currentValue()}
              disabled={props.locked()}
              onChange={(e) => props.onAnswer(e.value, idx)}
            />
          );
        }}

        {() => {
          const err = props.errorMessage();
          if (!err) return null;
          return (
            <Alert variant="destructive" testID="decision.submitError">
              <AlertTitle>{tr("Could not submit answers")}</AlertTitle>
              <AlertDescription>{statusText(err)}</AlertDescription>
            </Alert>
          );
        }}

        <Separator />

        {() => {
          const scheme = colorScheme();
          const palette = surfacePalette(scheme);
          const idx = safeIndex();
          const hasNext = idx < questions.length - 1;
          const answers = props.answers();
          const answeredCount = questions.filter((q) => {
            const raw = safeOwnGet(answers, q.id);
            const val = typeof raw === "string" ? raw.trim() : "";
            if (!val) return false;
            return q.allowCustomText || q.options.includes(val);
          }).length;
          const allComplete = answeredCount === questions.length;
          const isLocked = props.locked();
          const isSubmitting = props.submitting();
          return (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: tokens.spacing.xs,
                flexWrap: "wrap",
              }}
            >
              <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                {tr("{0} / {1} answered", answeredCount, questions.length)}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
                {hasNext ? (
                  <Button
                    variant="outline"
                    size="sm"
                    testID="decision.question.nextStep"
                    disabled={isLocked}
                    onPress={() => props.onStep(idx + 1)}
                  >
                    {tr("Next")}
                  </Button>
                ) : null}
                <Button
                  variant="default"
                  size="sm"
                  loading={isSubmitting}
                  disabled={isLocked || !allComplete}
                  testID="decision.question.submit"
                  onPress={props.onSubmit}
                >
                  {tr("Submit")}
                </Button>
              </View>
            </View>
          );
        }}
      </CardContent>
    </View>
  );
}
