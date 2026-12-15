import { cn } from "@/components/lib/utils.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { Button } from "./components/ui/button.js";
import { useOpenSettings } from "./settings/openSettingsContext.js";

export function ConversationDraftEmptyState({
  projectName,
  needsModel,
  className,
}: {
  projectName?: string;
  needsModel?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const openSettings = useOpenSettings();
  return (
    <div className={cn("draft-task-prompt", className)} data-testid="draft-task-prompt">
      <p>
        {projectName ? (
          <>
            {t("chat.draft.promptPrefix")}{" "}
            <span className="draft-task-project decoration-foreground-subtle">{projectName}</span>{" "}
            {t("chat.draft.promptSuffix")}
          </>
        ) : (
          t("chat.draft.promptGeneric")
        )}
      </p>
      {needsModel && openSettings && (
        <Button variant="default" onClick={() => openSettings("providers")}>
          {t("chat.composer.connectModel")}
        </Button>
      )}
    </div>
  );
}
