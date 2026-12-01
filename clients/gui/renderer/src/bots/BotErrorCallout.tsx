import React from "react";
import { Callout } from "@areal/ui";
import { SettingsDisclosure } from "@areal/ui/compositions";
import { useI18n } from "../i18n/IntlProvider.js";
import { formatUserError } from "./botErrorCopy.js";

/**
 * 三段式面向用户的错误提示块（摘要 + 数据安全与下一步建议 + 可折叠技术详情）。
 */
export function BotErrorCallout({
  error,
  fallbackSummary,
  fallbackGuidance,
  tone = "danger",
}: {
  error: unknown;
  fallbackSummary?: string;
  fallbackGuidance?: string;
  tone?: "danger" | "warning";
}) {
  const { t } = useI18n();
  const copy = formatUserError(error, {
    summary: fallbackSummary,
    guidance: fallbackGuidance,
  });

  return (
    <Callout tone={tone}>
      <div className="bot-error-callout">
        <strong className="bot-error-summary">{copy.summary}</strong>
        <p className="bot-error-guidance">{copy.guidance}</p>
        {copy.detail && (
          <SettingsDisclosure
            title={t("bots.errorExtra.technicalDetails")}
            expandLabel={t("bots.errorExtra.expand")}
            collapseLabel={t("bots.errorExtra.collapse")}
          >
            <pre className="bot-card-pre">{copy.detail}</pre>
          </SettingsDisclosure>
        )}
      </div>
    </Callout>
  );
}
