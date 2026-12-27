import { lazy, Suspense, useState, type ComponentProps } from "react";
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
const BugReportContent = lazy(() =>
  loadWorkbenchSettings().then((module) => ({ default: module.BugReportDialog })),
);
export function LazyBugReportDialog(
  props: ComponentProps<typeof import("./WorkbenchSettings.js").BugReportDialog>,
) {
  // 首次打开前不挂载以保持初始包体积；首次打开后常驻，避免关闭再打开丢失未保存的问题描述与截图。
  const [mounted, setMounted] = useState(props.open);
  if (props.open && !mounted) setMounted(true);
  if (!mounted) return null;
  return (
    <ErrorBoundary level="panel" scope="bugReport.lazy">
      <Suspense fallback={null}>
        <BugReportContent {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}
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
