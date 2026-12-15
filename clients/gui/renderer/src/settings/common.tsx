import { SettingsDialog as DialogView, SettingsToolbar as Toolbar } from "@areal/ui/compositions";
import { useI18n } from "../i18n/IntlProvider.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Action, Data } from "../services.js";
import { errorCode } from "../errors/errorCopy.js";
import { currentErrorText } from "../errors/currentErrorText.js";
export type SettingsProps = { project: Data; thread?: Data; action: Action };
export function useResource(
  load: () => Promise<Data>,
  identity: string,
  describeError?: (cause: unknown) => string,
) {
  const describe = useRef(describeError);
  describe.current = describeError;
  const loader = useRef(load);
  loader.current = load;
  const epoch = useRef(0);
  const [state, setState] = useState<{
    value?: Data;
    loading: boolean;
    error?: string;
  }>({ loading: true });
  const refreshWith = useCallback(async (load: () => Promise<Data>) => {
    const request = ++epoch.current;
    setState((s) => ({ ...s, loading: true, error: undefined }));
    try {
      const value = await load();
      if (request === epoch.current) setState({ value, loading: false });
      return value;
    } catch (error) {
      if (request === epoch.current)
        setState((s) => ({
          ...s,
          loading: false,
          error:
            describe.current?.(error) ??
            (errorCode(error) === "DISCONNECTED"
              ? currentErrorText(error)
              : (error as Error).message),
        }));
      return undefined;
    }
  }, []);
  const refresh = useCallback(() => refreshWith(loader.current), [refreshWith]);
  useEffect(() => {
    void refresh();
    return () => {
      epoch.current++;
    };
  }, [identity, refresh]);
  const accept = useCallback((value: Data | undefined) => {
    // 已确认的写操作回执优先于更早的读请求，避免保存后重新展示旧目录。
    epoch.current++;
    setState({ value, loading: false });
  }, []);
  return { ...state, refresh, refreshWith, accept };
}
export { Feedback } from "../components/ui/feedback.js";
export { EmptySettings } from "@areal/ui/compositions";
export function SettingsToolbar(props: import("react").ComponentProps<typeof Toolbar>) {
  const { t } = useI18n();
  return (
    <Toolbar
      refreshLabel={t("settings.common.refresh")}
      newLabel={t("settings.common.new")}
      {...props}
    />
  );
}
export function SettingsDialog(props: import("react").ComponentProps<typeof DialogView>) {
  const { t } = useI18n();
  return <DialogView closeLabel={t("common.closeDialog")} {...props} />;
}
