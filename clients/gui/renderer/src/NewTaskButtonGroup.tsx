import { Button } from "@areal/ui";
import { NavNewTaskIcon } from "./navigationIcons.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "./components/ui/tooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export function NewTaskButtonGroup({
  onCreateTask,
  disabled = false,
}: {
  onCreateTask: () => void;
  disabled?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const label = intl.formatMessage({ id: "taskList.newThread" });
  const mac = navigator.platform.includes("Mac");
  return (
    <Tooltip disabled={disabled}>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            align="start"
            className="w-full gap-2"
            type="button"
            aria-label={label}
            aria-keyshortcuts={mac ? "Meta+N" : "Control+N"}
            disabled={disabled}
            data-kubai-trigger
            data-testid="task-new-button"
            onClick={onCreateTask}
          />
        }
      >
        <NavNewTaskIcon className="size-4" aria-hidden="true" />
        <span>{label}</span>
      </TooltipTrigger>
      <TooltipContent role="tooltip" side="top" sideOffset={2}>
        <span className="text-ui-caption">{mac ? "⌘N" : "Ctrl+N"}</span>
      </TooltipContent>
    </Tooltip>
  );
}
