import { Suspense, useContext, useLayoutEffect, useState, type ComponentProps } from "react";
import { PanelExiting } from "../app-shell/PanelPresence.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { ErrorBoundary } from "../resilience/ErrorBoundary.js";

type PanelModule = typeof import("./WorkspacePanelContent.js");
type Props = ComponentProps<PanelModule["WorkspacePanelContent"]>;
let loaded: PanelModule | undefined;

function Loading() {
  const { t } = useI18n();
  return (
    <div className="settings-empty" role="status">
      {t("common.loading")}
    </div>
  );
}

function Content(props: Props) {
  const exiting = useContext(PanelExiting);
  const [result, setResult] = useState<PanelModule | { error: unknown } | undefined>(() => loaded);
  // 退出时保留已挂载的面板或加载占位。迟到的模块只能供下次打开使用。
  useLayoutEffect(() => {
    if (exiting || result) return;
    let current = true;
    void import("./WorkspacePanelContent.js").then(
      (module) => {
        loaded = module;
        if (current) setResult(module);
      },
      (error: unknown) => {
        if (current) setResult({ error });
      },
    );
    return () => {
      current = false;
    };
  }, [exiting, result]);
  if (!result) return <Loading />;
  if ("error" in result) throw result.error;
  return <result.WorkspacePanelContent {...props} />;
}

export function WorkspacePanelContent(props: Props) {
  return (
    <ErrorBoundary level="panel" scope="workspacePanel.lazy">
      <Suspense fallback={<Loading />}>
        <Content {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}
