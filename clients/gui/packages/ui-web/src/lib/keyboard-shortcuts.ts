import * as shortcuts from "@areal/ui-contracts";
export { matchesCtrlShortcut, type KeyboardShortcutPlatformInfo } from "@areal/ui-contracts";
const platform = () => (typeof navigator === "undefined" ? {} : navigator);
export const isAppleKeyboardPlatform: typeof shortcuts.isAppleKeyboardPlatform = (
  info = platform(),
) => shortcuts.isAppleKeyboardPlatform(info);
export const formatCommandShortcutLabel: typeof shortcuts.formatCommandShortcutLabel = (
  key,
  info = platform(),
) => shortcuts.formatCommandShortcutLabel(key, info);
export const matchesPrimaryShortcut: typeof shortcuts.matchesPrimaryShortcut = (
  event,
  key,
  info = platform(),
) => shortcuts.matchesPrimaryShortcut(event, key, info);
