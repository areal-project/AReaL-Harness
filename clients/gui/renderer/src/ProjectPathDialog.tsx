import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Button, Input } from "@areal/ui";
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "./components/ui/dialog.js";
import { useI18n } from "./i18n/IntlProvider.js";
import type { PickBrowserProject, PlatformServices } from "./services.js";

const ChooseProject = createContext<() => Promise<string | null>>(async () => null);
export const useChooseProject = () => useContext(ChooseProject);

type ProjectRequest = {
  register: Parameters<PickBrowserProject>[0];
  finish: (id: string | null) => void;
};

export function ProjectChooserProvider({
  services,
  children,
}: {
  services: Pick<PlatformServices, "chooseProject">;
  children: ReactNode;
}) {
  const [request, setRequest] = useState<ProjectRequest | null>(null);
  const pending = useRef<ProjectRequest | null>(null);
  useEffect(
    () => () => {
      pending.current?.finish(null);
    },
    [services],
  );
  const pick: PickBrowserProject = (register) =>
    new Promise((resolve) => {
      if (pending.current) {
        resolve(null);
        return;
      }
      const next: ProjectRequest = {
        register,
        finish(id) {
          if (pending.current !== next) return;
          pending.current = null;
          setRequest(null);
          resolve(id);
        },
      };
      pending.current = next;
      setRequest(next);
    });
  return (
    <ChooseProject.Provider value={() => services.chooseProject(pick)}>
      {children}
      {request && <ProjectPathDialog {...request} />}
    </ChooseProject.Provider>
  );
}

function ProjectPathDialog({ register, finish }: ProjectRequest) {
  const { t } = useI18n();
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"browserHost.fullPath" | "browserHost.openFailed" | null>(
    null,
  );
  async function submit() {
    if (busy) return;
    const root = path.trim();
    if (!/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(root)) {
      setError("browserHost.fullPath");
      input.current?.focus();
      return;
    }
    setBusy(true);
    try {
      finish(await register(root));
    } catch {
      setBusy(false);
      setError("browserHost.openFailed");
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) finish(null);
      }}
    >
      <DialogContent
        size="sm"
        initialFocus={input}
        showCloseButton={false}
        aria-describedby={undefined}
      >
        <DialogTitle>{t("settings.openProject")}</DialogTitle>
        <form
          aria-busy={busy}
          className="grid gap-field"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label htmlFor={id}>{t("browserHost.projectFolder")}</label>
          <Input
            id={id}
            ref={input}
            value={path}
            disabled={busy}
            aria-invalid={error === "browserHost.fullPath" || undefined}
            aria-describedby={error ? `${id}-error` : undefined}
            onChange={(event) => {
              setPath(event.target.value);
              setError(null);
            }}
          />
          {error && (
            <p role="alert" id={`${id}-error`}>
              {t(error)}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => finish(null)}>
              {t("common.navigation.cancel")}
            </Button>
            <Button type="submit" disabled={busy}>
              {t(busy ? "userState.project.opening" : "settings.openProject")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
