import { statusText } from "../../shared/i18n";
import { Badge, type BadgePresentation, type BadgeVariant } from "nsh-longbridge";
import type { TaskRunStatus } from "./types";

export interface RunStatusBadgeProps {
  status: TaskRunStatus;
  label?: string;
  presentation?: BadgePresentation;
  testID?: string;
}

const STATUS_META: Record<TaskRunStatus, { variant: BadgeVariant; label: string }> = {
  queued: { variant: "info", label: "Queued" },
  running: { variant: "info", label: "Running" },
  waitingForInput: { variant: "warning", label: "Needs input" },
  waitingForAgents: { variant: "warning", label: "Waiting" },
  paused: { variant: "warning", label: "Paused" },
  blocked: { variant: "warning", label: "Blocked" },
  completed: { variant: "success", label: "Completed" },
  failed: { variant: "destructive", label: "Failed" },
  cancelled: { variant: "secondary", label: "Cancelled" },
  idle: { variant: "secondary", label: "Scheduled" },
};

export function RunStatusBadge(props: RunStatusBadgeProps) {
  const meta = () => STATUS_META[props.status] ?? STATUS_META.idle;
  return (
    <Badge
      testID={props.testID}
      variant={meta().variant}
      presentation={props.presentation ?? "default"}
    >
      {props.label ?? statusText(meta().label)}
    </Badge>
  );
}
