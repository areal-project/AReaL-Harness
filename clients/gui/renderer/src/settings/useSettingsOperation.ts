import { UiMessageError, type UiMessage } from "../i18n/IntlProvider.js";
import { currentPresentedError } from "../errors/currentErrorText.js";
import { useRef, useState } from "react";

/** UI admission only. The caller owns drafts and the backend owns save success. */
export function useSettingsOperation() {
  const active = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setErrorState] = useState<string | UiMessage>("");
  const [errorDetail, setErrorDetail] = useState<string | undefined>();
  const [message, setMessage] = useState<string | UiMessage>("");
  const setError = (next: string | UiMessage) => {
    setErrorState(next);
    setErrorDetail(undefined);
  };
  const execute = async <T>(task: () => Promise<T>): Promise<T> => {
    if (active.current)
      throw new UiMessageError({
        id: "settings.useSettingsOperation.anOperationIsInProgressPleaseWait",
      });
    active.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      return await task();
    } finally {
      active.current = false;
      setBusy(false);
    }
  };
  // Event handlers report locally; navigation saves use execute so failure blocks leaving.
  const run = async (task: () => Promise<unknown>) => {
    if (active.current) return;
    try {
      await execute(task);
    } catch (cause) {
      if (cause instanceof UiMessageError) {
        setErrorState(cause.descriptor);
        setErrorDetail(undefined);
      } else if (cause instanceof Error) {
        const presented = currentPresentedError(cause);
        setErrorState(presented.message);
        setErrorDetail(presented.detail);
      } else {
        setErrorState({ id: "settings.useSettingsOperation.operationFailedTryAgain" });
        setErrorDetail(undefined);
      }
    }
  };
  return { busy, error, errorDetail, message, setError, setMessage, execute, run };
}
