import { useEffect, useRef } from "react";
import { Button } from "./components/ui/button.js";
import { dismissToast, toast } from "./components/ui/toast.js";
import { useI18n, type MessageId } from "./i18n/IntlProvider.js";
import { safeReadString, safeWritePreference } from "./resilience/safeStorage.js";
import type { Snapshot } from "./services.js";

const RECALL_DISMISSED_KEY = "areal.diagnostics.recall.dismissed";
const RECALL_TOAST_DURATION_MS = 10000;

export type RecallMessageId = Extract<
  MessageId,
  | "bugReport.recallBanner"
  | "bugReport.recallInterrupted"
  | "bugReport.recallQuarantined"
  | "bugReport.recallPendingState"
>;

/** 按脱敏异常枚举映射为面向用户的简明提示，避免暴露内部术语。 */
export function selectRecallMessageId(reasons: readonly string[] | undefined): RecallMessageId {
  const list = reasons ?? [];
  if (
    list.some((reason) =>
      [
        "hostPanic",
        "crashLoopStopped",
        "hostUnexpectedRestart",
        "previousTerminationUnconfirmed",
        "previousRendererGone",
        "previousMainError",
      ].includes(reason),
    )
  ) {
    return "bugReport.recallInterrupted";
  }
  if (list.includes("quarantinedRecords")) {
    return "bugReport.recallQuarantined";
  }
  if (list.includes("updateStateUnknown") || list.includes("stopStateUnknown")) {
    return "bugReport.recallPendingState";
  }
  return "bugReport.recallBanner";
}

export interface DiagnosticsRecallNoticeProps {
  recall: Snapshot["diagnosticsRecall"];
  ready: boolean;
  onReport: () => void;
}

/**
 * 启动后一次性轻召回提示：完全复用全局浮层 `NotificationToast`（`ToastHost`），
 * 不在 `WorkbenchShell` 水平主框架内插入流式节点，避免挤压侧栏或遮挡窗口红绿灯区域。
 */
export function DiagnosticsRecallNotice({ recall, ready, onReport }: DiagnosticsRecallNoticeProps) {
  const { t } = useI18n();
  const onReportRef = useRef(onReport);
  onReportRef.current = onReport;

  const active = ready && recall?.degraded === true;
  const digest = recall?.signalDigest || "degraded";
  const messageId = selectRecallMessageId(recall?.reasons);

  useEffect(() => {
    if (!active) return;
    if (safeReadString(RECALL_DISMISSED_KEY) === digest) return;

    const toastKey = `diagnostics-recall:${digest}`;
    const markDismissed = () => {
      safeWritePreference(RECALL_DISMISSED_KEY, digest);
    };

    toast(t(messageId), "warning", {
      key: toastKey,
      duration: RECALL_TOAST_DURATION_MS,
      onDismiss: markDismissed,
      actions: (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            markDismissed();
            dismissToast(toastKey);
            onReportRef.current();
          }}
        >
          {t("bugReport.recallAction")}
        </Button>
      ),
    });

    return () => dismissToast(toastKey);
  }, [active, digest, messageId, t]);

  return null;
}
