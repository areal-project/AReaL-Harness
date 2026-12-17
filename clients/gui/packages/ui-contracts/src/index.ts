export * from "./delayed-visibility.js";
export * from "./keyboard-shortcuts.js";
export const buttonPlatforms = {
  web: {
    activate: "onClick",
    primary: "default",
    secondary: "secondary",
    ghost: "ghost",
    destructive: "destructive",
  },
  nsh: {
    activate: "onPress",
    primary: "primary",
    secondary: "secondary",
    ghost: "ghost",
    destructive: null,
  },
} as const;
export interface ControlSemantics {
  tone: "primary" | "secondary" | "ghost" | "destructive";
  size: "sm" | "default" | "lg";
  orientation: "horizontal" | "vertical";
}
export const accessibility = {
  minimumTarget: 24,
  minimumTextContrast: 4.5,
  minimumControlContrast: 3,
} as const;
export const defaultLabels = {
  dialog: { close: "Close dialog", action: "Close" },
  sheet: { close: "Close panel" },
  spinner: { loading: "Loading" },
  command: { title: "Command Palette", description: "Search for a command to run..." },
  feedbackNotice: {
    dismiss: "Dismiss",
    details: "Details",
    copy: "Copy diagnostics",
    copied: "Copied",
    manualCopy: "Copy the selected text manually",
  },
  disclosure: { expand: "Expand", collapse: "Collapse" },
  copyButton: { copy: "Copy", copied: "Copied", failed: "Copy failed" },
};
export type UiLabels = typeof defaultLabels;
