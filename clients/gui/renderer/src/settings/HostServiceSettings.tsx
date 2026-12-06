import { SettingsGroupCard, SettingsRow } from "@areal/ui/compositions";
import { useCallback, useEffect, useRef, useState } from "react";
import { Feedback } from "../components/ui/feedback.js";
import { useI18n } from "../i18n/IntlProvider.js";
import type { Action, CommandResponse } from "../services.js";
import { SettingsSwitch } from "./SettingsPageParts.js";

export function HostServiceSettings({ action }: { action: Action }) {
  const { t } = useI18n();
  const [installation, setInstallation] = useState<CommandResponse<"hostInstallation"> | null>(
    null,
  );
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const generation = useRef(0);
  const inflight = useRef<Promise<void> | null>(null);
  const read = useCallback(() => {
    if (inflight.current) return inflight.current;
    const ticket = generation.current;
    const pending = (async () => {
      const value = await action("hostInstallation", { operation: "status" });
      if (ticket === generation.current) setInstallation(value);
    })().finally(() => {
      inflight.current = null;
    });
    inflight.current = pending;
    return pending;
  }, [action]);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (!locked.current) {
        try {
          await read();
          if (live) setReadError("");
        } catch (cause) {
          if (live) setReadError((cause as Error).message);
        }
      }
      if (live) timer = setTimeout(poll, 5000);
    };
    void poll();
    return () => {
      live = false;
      generation.current++;
      clearTimeout(timer);
    };
  }, [read]);
  const run = async (operation: "install" | "uninstall") => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      await inflight.current?.catch(() => {});
      setInstallation(await action("hostInstallation", { operation }));
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  return (
    <SettingsGroupCard>
      <SettingsRow
        label={t("settings.host.login")}
        description={t("settings.host.loginDescription")}
        control={
          <SettingsSwitch
            aria-label={t("settings.host.login")}
            checked={installation?.installed === true}
            disabled={busy || !installation}
            onCheckedChange={(enabled) => void run(enabled ? "install" : "uninstall")}
          />
        }
      />
      <Feedback error={error || readError} />
    </SettingsGroupCard>
  );
}
