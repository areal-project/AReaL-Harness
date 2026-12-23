import { currentErrorText } from "../errors/currentErrorText.js";
import { FeedbackNotice } from "@areal/ui-web";
import { SettingsGroupCard, SettingsRow } from "@areal/harness-ui/compositions";
import { feedbackProps } from "../i18n/IntlProvider.js";
import { useCallback, useRef, useState } from "react";

import { useI18n } from "../i18n/IntlProvider.js";
import { usePolling } from "../lib/usePolling.js";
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
  usePolling(
    async (signal) => {
      if (locked.current) return;
      try {
        await read();
        if (!signal.aborted) setReadError("");
      } catch (cause) {
        if (!signal.aborted) setReadError(currentErrorText(cause));
      }
    },
    {
      intervalMs: 5000,
      restartKey: read,
      onStop: () => {
        generation.current++;
      },
    },
  );
  const run = async (operation: "install" | "uninstall") => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      await inflight.current;
      setInstallation(await action("hostInstallation", { operation }));
      setReadError("");
    } catch (cause) {
      setError(currentErrorText(cause));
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
      <FeedbackNotice layout="stacked" {...feedbackProps(t, error || readError, undefined)} />
    </SettingsGroupCard>
  );
}
