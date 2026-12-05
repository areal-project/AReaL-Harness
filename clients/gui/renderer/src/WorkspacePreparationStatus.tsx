import { useState } from "react";
import { CircleAlert } from "lucide-react";
import { Button } from "./components/ui/button.js";
import { useI18n } from "./i18n/IntlProvider.js";

export type WorkspacePreparationState =
  | { kind: "preparing" }
  | { kind: "unavailable"; detail: string }
  | { kind: "ready" };

export function WorkspacePreparationStatus({
  state,
  scope = "connection",
  onRetry,
}: {
  state: WorkspacePreparationState;
  scope?: "connection" | "workspace";
  onRetry?: () => Promise<unknown>;
}) {
  const { t } = useI18n();
  const [retrying, setRetrying] = useState(false);
  // 常规连接与后台准备保持静默，仅在失败或需要用户手动触发恢复时清晰提示。
  if (state.kind !== "unavailable") return null;
  const label = t(
    scope === "connection" ? "workspace.connectionUnavailable" : "workspace.preparationUnavailable",
  );
  return (
    <span
      role="status"
      data-testid="workspace-preparation-status"
      className="inline-flex items-center gap-2 text-ui-caption text-foreground"
    >
      <CircleAlert size={14} aria-hidden="true" className="shrink-0 text-destructive" />
      <span>{label}</span>
      {onRetry && (
        <Button
          type="button"
          variant="surface"
          size="sm"
          disabled={retrying}
          onClick={() => {
            setRetrying(true);
            void onRetry()
              .catch(() => {})
              .finally(() => setRetrying(false));
          }}
        >
          {t(scope === "workspace" ? "recovery.retryPrepare" : "recovery.reconnectProject")}
        </Button>
      )}
    </span>
  );
}
