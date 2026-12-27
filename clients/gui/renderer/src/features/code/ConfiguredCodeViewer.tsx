import { CodeViewer as View, type CodeViewerProps } from "@areal/harness-ui/code-viewer";
import { useCodePreferences } from "../../settings/preferences.js";
export {
  CodeCommentAnnotation,
  resolveCodeViewerColorScheme,
  isCodeCommentSubmitShortcut,
  isCodeCommentCancelShortcut,
  formatCodeCommentSubmitShortcutLabel,
  formatCodeCommentCancelShortcutLabel,
} from "@areal/harness-ui/code-viewer";
export type { CodeViewerProps, CodeCommentLabels } from "@areal/harness-ui/code-viewer";
export function CodeViewer(props: CodeViewerProps) {
  const { lightTheme, darkTheme, ...prefs } = useCodePreferences();
  const mode = document.documentElement.classList.contains("dark") ? "dark" : "light";
  return <View {...prefs} theme={mode === "dark" ? darkTheme : lightTheme} {...props} />;
}
