import { FeedbackNotice } from "@areal/ui-web";
import { DecisionCard as View } from "@areal/harness-ui/compositions";
import { feedbackProps, useI18n } from "./i18n/IntlProvider.js";
import type { ComponentProps } from "react";

import "@areal/harness-ui/conversation.css";
export function DecisionCard({
  error,
  message,
  ...props
}: Omit<ComponentProps<typeof View>, "feedback" | "regionLabel"> & {
  error?: string;
  message?: string;
}) {
  const { t } = useI18n();
  return (
    <View
      {...props}
      regionLabel={props.kind === "approval" ? "工具审批" : "需要你的回答"}
      feedback={<FeedbackNotice layout="stacked" {...feedbackProps(t, error, message)} />}
    />
  );
}
