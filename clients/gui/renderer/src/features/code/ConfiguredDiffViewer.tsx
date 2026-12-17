import { useI18n } from "../../i18n/IntlProvider.js";
import { DiffViewer as View, type DiffViewerProps } from "@areal/harness-ui";
import { useCodePreferences } from "../../settings/preferences.js";
import { useApplicationPreferences } from "../../settings/applicationPreferences.js";
export type { DiffViewerProps, DiffViewerSelectedLineRange } from "@areal/harness-ui";
export function DiffViewer(
  props: DiffViewerProps extends infer P
    ? P extends unknown
      ? Omit<P, "expandLabels">
      : never
    : never,
) {
  const { t } = useI18n();
  const preferences = useCodePreferences();
  const { diffMarkers } = useApplicationPreferences();
  return (
    <View
      expandLabels={{
        all: t("diff.expandAll"),
        up: t("diff.expandUp"),
        down: t("diff.expandDown"),
        both: t("diff.expandBoth"),
      }}
      preferences={preferences}
      diffMarkers={diffMarkers}
      {...props}
    />
  );
}
