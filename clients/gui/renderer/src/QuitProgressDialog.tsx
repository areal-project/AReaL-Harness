import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Button } from "./components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./components/ui/dialog.js";
import { Spinner } from "./components/ui/spinner.js";
import { useI18n } from "./i18n/IntlProvider.js";
import type { QuitProgress } from "./services.js";

// 排空超过 8s 后露出强退逃生口（守住 Nielsen 10s 注意力上限）。
export const QUIT_FORCE_ESCAPE_MS = 8000;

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

export function QuitProgressDialog({
  progress,
  onForceQuit,
  forceEscapeMs = QUIT_FORCE_ESCAPE_MS,
}: {
  progress: QuitProgress;
  onForceQuit?: () => void;
  forceEscapeMs?: number;
}) {
  const { t } = useI18n();
  const quitting = progress.state === "quitting";
  const [escapeReady, setEscapeReady] = useState(false);

  useEffect(() => {
    setEscapeReady(false);
    if (!quitting || !onForceQuit) return;
    const timer = window.setTimeout(() => setEscapeReady(true), forceEscapeMs);
    return () => window.clearTimeout(timer);
  }, [quitting, onForceQuit, forceEscapeMs]);

  return (
    <Dialog open={quitting} disablePointerDismissal onOpenChange={(_open, event) => event.cancel()}>
      <DialogContent
        showCloseButton={false}
        size="sm"
        data-quit-progress={quitting ? progress.phase : undefined}
      >
        <div className="flex items-center gap-3">
          <Spinner className="size-5 shrink-0" />
          <div className="grid gap-1" aria-live="polite">
            <DialogTitle>{t("operations.quitting")}</DialogTitle>
            <DialogDescription>
              {quitting
                ? escapeReady
                  ? t("operations.quit.takingLonger")
                  : t(`operations.quit.${progress.phase}`)
                : null}
            </DialogDescription>
          </div>
        </div>
        {quitting && escapeReady && onForceQuit ? (
          <div className="flex justify-end">
            <Button variant="destructive-subtle" size="sm" onClick={onForceQuit}>
              {t("operations.quit.forceQuit")}
            </Button>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
