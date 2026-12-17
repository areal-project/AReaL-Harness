import { CodeViewer as View, type CodeViewerProps } from "@areal/harness-ui";
import { useCodePreferences } from "../../settings/preferences.js";
export {
  CodeCommentAnnotation,
  resolveCodeViewerColorScheme,
  isCodeCommentSubmitShortcut,
  isCodeCommentCancelShortcut,
  formatCodeCommentSubmitShortcutLabel,
  formatCodeCommentCancelShortcutLabel,
} from "@areal/harness-ui";
export type { CodeViewerProps, CodeCommentLabels } from "@areal/harness-ui";
export function CodeViewer(props: CodeViewerProps) {
  const prefs = useCodePreferences();
  const mode = document.documentElement.classList.contains("dark") ? "dark" : "light";
  return <View {...prefs} theme={prefs[`${mode}Theme`]} {...props} />;
}
