import { Button } from "@areal/ui-web";
import { useState } from "react";
import { currentErrorText } from "./errors/currentErrorText.js";
import { useI18n } from "./i18n/IntlProvider.js";

/** 合并同一逻辑项目下多个执行目标的目录错误，去重重复的展示文案并保留不同展示文案的分行。 */
export function formatTaskCatalogErrors(
  errors: readonly unknown[],
  formatError: (error: unknown) => string = currentErrorText,
) {
  return [...new Set(errors.map((error) => formatError(error).trim()).filter(Boolean))].join("\n");
}

export function TaskCatalogNotice({
  projectName,
  paused,
  onResume,
  error,
  disabled,
  onUpdate,
}: {
  projectName: string;
  paused?: boolean;
  onResume?: () => Promise<void>;
  error?: string;
  disabled: boolean;
  onUpdate: () => void;
}) {
  const { t } = useI18n();
  const [resuming, setResuming] = useState(false);
  if (paused)
    return (
      <div className="task-catalog-paused" data-testid="task-paused-project-notice">
        <div className="task-catalog-paused-main">
          <span className="task-warnings-dot" aria-hidden="true" />
          <span className="task-catalog-paused-copy" role="status">
            <span className="task-catalog-paused-project">{projectName}</span>
            <span className="task-catalog-paused-sep" aria-hidden="true">
              ·
            </span>
            <span className="task-catalog-paused-reason">
              {t("operations.schedules.reasonSuppressed")}
            </span>
          </span>
        </div>
        {onResume && (
          <div className="task-catalog-paused-action">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled || resuming}
              onClick={() => {
                setResuming(true);
                void onResume().finally(() => setResuming(false));
              }}
            >
              {t("recovery.resumeScheduling")}
            </Button>
          </div>
        )}
      </div>
    );
  // 缓存标记留在行尾，避免列表顶部跳动。
  if (!error) return null;
  return (
    <div className="task-catalog-error">
      <p role="status">
        {projectName} · {t("operations.schedules.readFailed")}
      </p>
      <p className="whitespace-pre-line">{error}</p>
      <Button size="sm" variant="ghost" disabled={disabled} onClick={onUpdate}>
        {t("operations.schedules.refreshProject")}
      </Button>
    </div>
  );
}
