import { isImeEvent } from "./shortcuts/bindings.js";
import {
  Badge,
  Callout,
  TitleTooltip,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@areal/ui-web";
import { useI18n } from "./i18n/IntlProvider.js";
import { editFileEntries, toolVerb } from "./conversationPresentation.js";
import { useEffect, useRef, useState } from "react";
import { DecisionCard } from "./DecisionCard.js";
import { AlertCircle, ChevronDown, Clock, Globe, SquareTerminal } from "lucide-react";
import type { Action, Data } from "./services.js";
import { usePlatformReads } from "./PlatformReadContext.js";
import { Disclosure } from "@areal/ui-web";
import { errorText } from "./errors/errorCopy.js";

/** Acknowledgement locks this request; only a Core projection removes it or advances execution. */
export function ApprovalRequest({
  item,
  projectId,
  action,
}: {
  item: Data;
  projectId: string;
  action: Action;
}) {
  const { t } = useI18n();
  const reads = usePlatformReads();
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [error, setError] = useState("");
  const argumentsDeferred =
    item.effectivePermissions?.argumentsDeferred === true && item.effectiveArguments == null;
  const [detailState, setDetailState] = useState<{
    key: string;
    status: "idle" | "loading" | "ready" | "error";
    effectiveArguments?: Data;
    reviewToken?: string;
    argumentsDigest?: string;
    error?: string;
  }>({ key: "", status: "idle" });
  const [detailReloadNonce, setDetailReloadNonce] = useState(0);
  const detailKey = `${projectId}:${item.threadId}:${item.turnId}:${item.requestId}:${item.argumentsDigest ?? ""}`;
  useEffect(() => {
    if (!argumentsDeferred) return;
    if (!reads?.readInteractionDetail) {
      setDetailState({
        key: detailKey,
        status: "error",
        error: t("decision.loadDetailsFailed"),
      });
      return;
    }
    let cancelled = false;
    setDetailState({ key: detailKey, status: "loading" });
    void reads
      .readInteractionDetail({
        projectId,
        threadId: item.threadId,
        turnId: item.turnId,
        requestId: item.requestId,
      })
      .then((detail) => {
        if (cancelled) return;
        if (!detail?.body || detail.body.effectiveArguments === undefined) {
          throw new Error("Missing approval details");
        }
        setDetailState({
          key: detailKey,
          status: "ready",
          effectiveArguments: (detail.body.effectiveArguments ?? undefined) as Data | undefined,
          reviewToken: detail.reviewToken,
          argumentsDigest: detail.argumentsDigest ?? item.argumentsDigest,
        });
      })
      .catch((cause) => {
        if (cancelled) return;
        setDetailState({
          key: detailKey,
          status: "error",
          error: errorText(t, cause),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [
    argumentsDeferred,
    detailKey,
    detailReloadNonce,
    item.argumentsDigest,
    item.requestId,
    item.threadId,
    item.turnId,
    projectId,
    reads,
    t,
  ]);
  const currentDetail = detailState.key === detailKey ? detailState : undefined;
  const effectiveArguments = argumentsDeferred
    ? currentDetail?.status === "ready"
      ? currentDetail.effectiveArguments
      : undefined
    : item.effectiveArguments;
  const detailPending = argumentsDeferred && currentDetail?.status !== "ready";
  const detailFailed = argumentsDeferred && currentDetail?.status === "error";
  const canRemember = item.effectivePermissions?.rememberAllowed === true;
  const isBrowser = item.tool === "browser_v1";
  const browserPlan = isBrowser ? effectiveArguments?.plan : null;
  const respond = async (decision: "deny" | "allowOnce" | "allowSession" | "allowProject") => {
    if (inFlight.current || submitted || unknown) return;
    if (decision !== "deny" && detailPending) return;
    if ((decision === "allowSession" || decision === "allowProject") && !canRemember) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      await action("respond", {
        projectId,
        threadId: item.threadId,
        requestId: item.requestId,
        decision,
        ...(decision !== "deny" &&
        argumentsDeferred &&
        currentDetail?.status === "ready" &&
        currentDetail.reviewToken
          ? {
              reviewToken: currentDetail.reviewToken,
              argumentsDigest: currentDetail.argumentsDigest,
            }
          : {}),
      });
      setSubmitted(true);
    } catch (cause) {
      const failure = cause as Error & { submissionUnknown?: boolean; code?: string };
      if (failure.submissionUnknown) setUnknown(true);
      else if (
        argumentsDeferred &&
        (failure.code === "TARGET_CHANGED" || failure.code === "REVIEW_INCOMPLETE")
      ) {
        // 连接/授权/审阅令牌失效时作废本地已读缓存并触发重拉，防止后续点击继续发送旧令牌。
        setDetailState({ key: "", status: "idle" });
        setDetailReloadNonce((n) => n + 1);
      }
      setError(failure.submissionUnknown ? t("errors.approvalUnknown") : errorText(t, cause));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const refresh = async () => {
    setBusy(true);
    try {
      await action("manage", { projectId, threadId: item.threadId, operation: "interactions" });
      setUnknown(false);
      setError("");
    } catch (cause) {
      setError(`${t("errors.approvalRefreshFailed")}${errorText(t, cause)}`);
    } finally {
      setBusy(false);
    }
  };
  const locked = busy || submitted || unknown;
  const allowLocked = locked || detailPending;
  const permissionJustification =
    typeof effectiveArguments?.permissionRequest?.justification === "string"
      ? effectiveArguments.permissionRequest.justification
      : undefined;
  const summary = [
    item.reason,
    item.justification,
    permissionJustification,
    effectiveArguments?.purpose,
  ].find((value) => typeof value === "string" && value.trim());
  const argvCommand = Array.isArray(effectiveArguments?.argv)
    ? effectiveArguments.argv
        .filter((part: unknown): part is string => typeof part === "string")
        .map((part: string) => (/\s/.test(part) ? JSON.stringify(part) : part))
        .join(" ")
    : "";
  const command =
    typeof effectiveArguments?.command === "string"
      ? effectiveArguments.command
      : argvCommand
        ? argvCommand
        : browserPlan?.operation === "command" && browserPlan.parameters?.command != null
          ? JSON.stringify(browserPlan.parameters.command, null, 2)
          : "";
  const args = effectiveArguments;
  const files = item.tool === "edit_files" ? editFileEntries(args) : [];
  const actionLabel = ["fs_write", "write_file"].includes(item.tool)
    ? "write"
    : toolVerb({ tool: item.tool });
  const isTerminal = actionLabel === "command";
  const target = isBrowser
    ? (browserPlan?.document?.scope?.canonicalFile ??
      browserPlan?.targetOrigin ??
      browserPlan?.origin ??
      browserPlan?.url)
    : (args?.path ?? args?.file_path ?? args?.cwd);
  const fallback = item.effectivePermissions?.reviewFallback;
  const hasReviewFallback = fallback === "timeout" || fallback === "unavailable";
  const fallbackLabel = hasReviewFallback
    ? t(fallback === "timeout" ? "decision.reviewTimeout" : "decision.reviewUnavailable")
    : undefined;
  const fallbackDetail = hasReviewFallback
    ? t(
        fallback === "timeout"
          ? "decision.reviewTimeoutDetail"
          : "decision.reviewUnavailableDetail",
      )
    : undefined;
  return (
    <DecisionCard
      kind="approval"
      label={isBrowser ? "浏览器" : isTerminal ? "终端" : "工具"}
      icon={isBrowser ? <Globe /> : <SquareTerminal />}
      headerActions={
        hasReviewFallback && fallbackLabel && fallbackDetail ? (
          <TitleTooltip title={fallbackDetail}>
            <Badge
              tone="warning"
              size="sm"
              icon={fallback === "timeout" ? <Clock size={12} /> : <AlertCircle size={12} />}
            >
              {fallbackLabel}
            </Badge>
          </TitleTooltip>
        ) : undefined
      }
      busy={busy}
      error={error}
      onKeyDown={(e) => {
        if (
          e.key !== "Escape" ||
          e.repeat ||
          isImeEvent(e.nativeEvent) ||
          e.defaultPrevented ||
          locked ||
          !(e.target as HTMLElement).closest(".decision-card")
        )
          return;
        e.preventDefault();
        e.stopPropagation();
        void respond("deny");
      }}
      message={submitted ? "已提交，等待执行状态更新。" : undefined}
      detailsLabel={t("decision.requestDetails")}
      detailsExpandLabel={t("settings.settingsDisclosure.expand")}
      detailsCollapseLabel={t("settings.settingsDisclosure.collapse")}
      details={
        <>
          <dl className="approval-request-context">
            {fallbackDetail && (
              <div>
                <dt>{t("decision.reviewFallbackLabel")}</dt>
                <dd>{fallbackDetail}</dd>
              </div>
            )}
            {typeof item.reason === "string" && item.reason && (
              <div>
                <dt>{t("decision.reason")}</dt>
                <dd>{item.reason}</dd>
              </div>
            )}
            {typeof item.justification === "string" &&
              item.justification &&
              item.justification !== item.reason && (
                <div>
                  <dt>{t("decision.justification")}</dt>
                  <dd>{item.justification}</dd>
                </div>
              )}
            {typeof effectiveArguments?.purpose === "string" && effectiveArguments.purpose && (
              <div>
                <dt>{t("decision.purpose")}</dt>
                <dd>{effectiveArguments.purpose}</dd>
              </div>
            )}
          </dl>

          {browserPlan ? (
            <div className="approval-preview approval-browser-preview">
              <p>
                页面：{browserPlan.url}
                {browserPlan.origin ? `（${browserPlan.origin}）` : ""}
              </p>
              <p>
                操作：{browserPlan.action?.kind ?? browserPlan.operation}
                {browserPlan.target
                  ? ` · ${browserPlan.target.role} ${browserPlan.target.name} [${browserPlan.target.ref}]`
                  : ""}
              </p>
              {browserPlan.operation === "command" && (
                <pre>
                  {JSON.stringify(
                    {
                      command: browserPlan.parameters?.command,
                      pages: browserPlan.target?.pages,
                    },
                    null,
                    2,
                  )}
                </pre>
              )}
              {Array.isArray(browserPlan.steps) && (
                <ol aria-label="本次批准的浏览步骤" className="list-decimal pl-5">
                  {browserPlan.steps.map((step: Data, index: number) => (
                    <li key={index}>
                      {step.action?.kind ?? step.operation}
                      {step.target?.ref
                        ? ` · ${step.target.role} ${step.target.name} [${step.target.ref}]`
                        : ""}
                      {step.action?.kind === "wait"
                        ? ` · ${step.action.timeoutMs} 毫秒 · ${step.action.condition ? JSON.stringify(step.action.condition) : "固定延时"}`
                        : ""}
                      {step.action?.kind === "scroll"
                        ? ` · 滚动视口：${step.action.deltaX}, ${step.action.deltaY}`
                        : ""}
                      {step.action?.kind === "selectOption"
                        ? ` · 选项值：${step.action.value}`
                        : ""}
                      {step.action?.kind === "setChecked"
                        ? ` · 选中：${step.action.checked ? "是" : "否"}`
                        : ""}
                      {step.action?.kind === "fill" ? ` · 填写：${step.action.value}` : ""}
                      {["press", "pressAt"].includes(step.action?.kind)
                        ? ` · 按键：${step.action.key}`
                        : ""}
                      {["clickAt", "pressAt"].includes(step.action?.kind)
                        ? ` · 截图坐标：${step.action.x}, ${step.action.y}`
                        : ""}
                      {step.action?.kind === "drag"
                        ? ` · 截图拖动：${step.action.fromX}, ${step.action.fromY} → ${step.action.toX}, ${step.action.toY}`
                        : ""}
                    </li>
                  ))}
                </ol>
              )}
              {browserPlan.operation === "openDocument" && browserPlan.document?.scope && (
                <div>
                  <p>
                    {t("operations.documentFile")}
                    {browserPlan.document.scope.canonicalFile}
                  </p>
                  <p>
                    {browserPlan.document.scope.kind === "workspaceDirectory"
                      ? `${t("operations.documentDirectory")}${browserPlan.document.scope.canonicalRoot}`
                      : t("operations.documentExactFile")}
                  </p>
                  {browserPlan.document.scope.kind === "workspaceDirectory" && (
                    <p>{t("operations.documentStaticScope")}</p>
                  )}
                </div>
              )}
              {browserPlan.targetUrl && (
                <p>
                  目标地址：{browserPlan.targetUrl}（{browserPlan.targetOrigin}）
                </p>
              )}
              {browserPlan.action?.kind === "wait" && (
                <p>
                  等待：{browserPlan.action.timeoutMs} 毫秒 ·{" "}
                  {browserPlan.action.condition
                    ? JSON.stringify(browserPlan.action.condition)
                    : "固定延时"}
                </p>
              )}
              {browserPlan.action?.kind === "scroll" && (
                <p>
                  {t("operations.scrollViewport")}
                  {browserPlan.action.deltaX}, {browserPlan.action.deltaY}
                </p>
              )}
              {browserPlan.action?.kind === "selectOption" && (
                <p>
                  {t("operations.optionValue")}
                  {browserPlan.action.value}
                </p>
              )}
              {browserPlan.action?.kind === "setChecked" && (
                <p>
                  {t("operations.checked")}
                  {browserPlan.action.checked ? t("operations.yes") : t("operations.no")}
                </p>
              )}
              {browserPlan.action?.kind === "fill" && <p>填写：{browserPlan.action.value}</p>}
              {browserPlan.action?.kind === "press" && <p>按键：{browserPlan.action.key}</p>}
              {browserPlan.target?.semantics?.kind === "public_search" && (
                <div>
                  <p>搜索内容：{browserPlan.target.semantics.query}</p>
                  <Disclosure variant="text-action" title="本次提交的表单字段">
                    <pre>
                      {JSON.stringify(browserPlan.target.semantics.submittedFields, null, 2)}
                    </pre>
                  </Disclosure>
                </div>
              )}
              <Callout tone="warning">目标页面或控件变化后，本次批准会失效。</Callout>
            </div>
          ) : detailFailed ? (
            <div className="flex flex-col gap-2">
              <Callout tone="warning">
                {t("decision.loadDetailsFailed")}
                {currentDetail?.error ? ` ${currentDetail.error}` : ""}
              </Callout>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setDetailReloadNonce((n) => n + 1)}
              >
                {t("decision.reloadDetails")}
              </Button>
            </div>
          ) : detailPending ? (
            <p className="text-ui-sm text-foreground-subtle">{t("decision.loadingDetails")}</p>
          ) : (
            <pre className="approval-preview">{JSON.stringify(effectiveArguments, null, 2)}</pre>
          )}
          {canRemember && (
            <div className="approval-scope-details">
              <Disclosure variant="text-action" title="授权范围说明">
                <p>
                  {browserPlan
                    ? browserPlan.targetOrigin
                      ? t("common.approval.rememberPage")
                      : "记住的授权绑定当前页面、控制代次和具体操作；人工接管后重新审批。"
                    : t("common.approval.rememberArgs")}
                </p>
              </Disclosure>
            </div>
          )}
        </>
      }
      footer={
        unknown ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void refresh()}
          >
            核对待审批状态
          </Button>
        ) : (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={locked}
              onClick={() => void respond("deny")}
            >
              {t("decision.deny")}
            </Button>
            {canRemember ? (
              <div className="approval-split">
                <Button
                  type="button"
                  size="sm"
                  aria-label="允许一次"
                  disabled={allowLocked}
                  onClick={() => void respond("allowOnce")}
                >
                  {busy ? "提交中…" : "允许一次"}
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-sm"
                        aria-label="更多授权范围"
                        disabled={allowLocked}
                      >
                        <ChevronDown />
                      </Button>
                    }
                  />
                  <DropdownMenuContent side="top" align="end" sideOffset={8} className="w-72">
                    <DropdownMenuItem
                      disabled={allowLocked}
                      onClick={() => void respond("allowOnce")}
                    >
                      <span className="flex flex-col items-start gap-0.5 py-1">
                        <span>允许一次</span>
                        <small className="text-ui-sm text-foreground-subtle">仅批准本次请求</small>
                      </span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={allowLocked}
                      onClick={() => void respond("allowSession")}
                    >
                      <span className="flex flex-col items-start gap-0.5 py-1">
                        <span>本任务允许此操作</span>
                        <small className="text-ui-sm text-foreground-subtle">
                          仅适用于当前任务的相同操作
                        </small>
                      </span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={allowLocked}
                      onClick={() => void respond("allowProject")}
                    >
                      <span className="flex flex-col items-start gap-0.5 py-1">
                        <span>本项目允许此操作</span>
                        <small className="text-ui-sm text-foreground-subtle">
                          仅适用于当前项目的相同操作
                        </small>
                      </span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            ) : (
              <Button
                type="button"
                size="sm"
                disabled={allowLocked}
                onClick={() => void respond("allowOnce")}
              >
                {busy ? "提交中…" : "允许一次"}
              </Button>
            )}
          </>
        )
      }
    >
      <h3 className="decision-card-title">
        {t("decision.authorize", { action: actionLabel, name: item.tool ?? "" })}
      </h3>
      {summary && <p className="approval-summary">{summary}</p>}
      {typeof target === "string" && target && <p className="approval-target">{target}</p>}
      {files.map((file, index) => (
        <p className="approval-target" key={index}>
          {file.path}
          {Array.isArray(file.patches)
            ? ` · ${t("decision.editCount", { count: file.patches.length })}`
            : typeof file.text === "string"
              ? ` · ${t("decision.createFile")}`
              : ""}
        </p>
      ))}
      {detailPending && !detailFailed && (
        <p className="text-ui-sm text-foreground-subtle">{t("decision.loadingDetails")}</p>
      )}
      {detailFailed && <Callout tone="warning">{t("decision.loadDetailsFailed")}</Callout>}
      {command && (
        <pre className="approval-command-summary" aria-label={t("decision.commandPreview")}>
          <code>{command}</code>
        </pre>
      )}
    </DecisionCard>
  );
}
