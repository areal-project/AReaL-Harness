import { lazy, Suspense, type ComponentProps } from "react";
import { useI18n } from "../i18n/IntlProvider.js";
import { ErrorBoundary } from "../resilience/ErrorBoundary.js";
import { recordRendererError } from "../resilience/rendererErrorBuffer.js";
const loadWorkbenchSettings = () => import("./WorkbenchSettings.js");
export function preloadWorkbenchSettings() {
  void loadWorkbenchSettings().catch((cause) => {
    recordRendererError({ source: "bootstrap", scope: "preload.settings", cause });
  });
}
const Content = lazy(() =>
  loadWorkbenchSettings().then((module) => ({ default: module.WorkbenchSettings })),
);
export function WorkbenchSettings(
  props: ComponentProps<typeof import("./WorkbenchSettings.js").WorkbenchSettings>,
) {
  const { t } = useI18n();
  return (
    <ErrorBoundary level="panel" scope="settings.lazy">
      <Suspense
        fallback={
          <div className="settings-empty" role="status">
            {t("common.loading")}
          </div>
        }
      >
        <Content {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}
