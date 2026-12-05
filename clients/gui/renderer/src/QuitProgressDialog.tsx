import { createContext, useContext, type ReactNode } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./components/ui/dialog.js";
import { Spinner } from "./components/ui/spinner.js";
import { useI18n } from "./i18n/IntlProvider.js";
import type { QuitProgress } from "./services.js";

// 主动退出排空期间向渲染层广播退出态，抑制预期内的断连横幅与未确认操作 Toast，避免误报恐慌。
const QuitProgressContext = createContext(false);

export function QuitProgressProvider({
  quitting,
  children,
}: {
  quitting: boolean;
  children: ReactNode;
}) {
  return <QuitProgressContext.Provider value={quitting}>{children}</QuitProgressContext.Provider>;
}

export function useIsQuitting() {
  return useContext(QuitProgressContext);
}

export function QuitProgressDialog({ progress }: { progress: QuitProgress }) {
  const { t } = useI18n();
  return (
    <Dialog
      open={progress.state === "quitting"}
      disablePointerDismissal
      onOpenChange={(_open, event) => event.cancel()}
    >
      <DialogContent
        showCloseButton={false}
        size="sm"
        data-quit-progress={progress.state === "quitting" ? progress.phase : undefined}
      >
        <div className="flex items-center gap-3">
          <Spinner className="size-5 shrink-0" />
          <div className="grid gap-1" aria-live="polite">
            <DialogTitle>{t("operations.quitting")}</DialogTitle>
            <DialogDescription>
              {progress.state === "quitting" ? t(`operations.quit.${progress.phase}`) : null}
            </DialogDescription>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
