import type { JSX } from "nsh/jsx-runtime";
import type { IconName } from "nsh-longbridge";

export type SettingsLocale = "en" | "zh-CN";

export type SettingsNoticeTone = "info" | "warning" | "error" | "success";

export type TaskRunStatus =
  | "queued"
  | "running"
  | "waitingForInput"
  | "waitingForAgents"
  | "paused"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled"
  | "idle";

export type SettingsNavItem = {
  id: string;
  label: string;
  icon?: IconName | "globe";
  badge?: string;
  disabled?: boolean;
};

export type SettingsShellHeader = {
  title: string;
  subtitle?: string;
  trailing?: JSX.Element;
};

export type TaskListRowActions = {
  onToggleEnabled?: (nextEnabled: boolean) => void;
  onRunNow?: () => void;
  onSelect?: () => void;
  toggleDisabled?: boolean;
  runDisabled?: boolean;
  selected?: boolean;
  locale?: SettingsLocale;
};
