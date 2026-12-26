import { statusText } from "../../shared/i18n";
import type { JSX } from "nsh/jsx-runtime";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  type AlertVariant,
  type IconName,
} from "nsh-longbridge";
import { tokens } from "../../ui-kit/desktopTokens";
import type { SettingsNoticeTone } from "./types";

export interface SettingsNoticeProps {
  tone: SettingsNoticeTone;
  title?: string;
  message: string;
  action?: JSX.Element;
  compact?: boolean;
  testID?: string;
}

function variantForTone(tone: SettingsNoticeTone): AlertVariant {
  switch (tone) {
    case "error":
      return "destructive";
    case "warning":
      return "warning";
    case "success":
      return "success";
    case "info":
      return "info";
  }
}

function iconForTone(tone: SettingsNoticeTone): IconName {
  switch (tone) {
    case "error":
      return "octagon-x";
    case "warning":
      return "triangle-alert";
    case "success":
      return "circle-check";
    case "info":
      return "info";
  }
}

export function SettingsNotice(props: SettingsNoticeProps) {
  return (
    <Alert
      testID={props.testID}
      variant={variantForTone(props.tone)}
      icon={iconForTone(props.tone)}
      role={props.tone === "error" ? "alert" : "summary"}
      style={
        props.compact
          ? {
              paddingTop: tokens.spacing.sm,
              paddingBottom: tokens.spacing.sm,
              paddingLeft: tokens.spacing.md,
              paddingRight: tokens.spacing.md,
            }
          : undefined
      }
    >
      {() => (props.title ? <AlertTitle>{statusText(props.title)}</AlertTitle> : null)}
      <AlertDescription>{statusText(props.message)}</AlertDescription>
      {() => (props.action ? <AlertAction>{props.action}</AlertAction> : null)}
    </Alert>
  );
}
