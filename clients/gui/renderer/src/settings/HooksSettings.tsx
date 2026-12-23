import { currentErrorText } from "../errors/currentErrorText.js";
import { FeedbackNotice, EmptyState, Textarea, Button, Input } from "@areal/ui-web";
import { SettingsGroupCard, SettingsRow, SettingsSection } from "@areal/harness-ui/compositions";
import { feedbackProps } from "../i18n/IntlProvider.js";
import { useI18n, UiMessageError, type UiMessage } from "../i18n/IntlProvider.js";
import { Disclosure } from "@areal/ui-web";
import { SettingsSelect } from "./SettingsPageParts.js";
import { useEffect, useRef, useState } from "react";
import type { Action } from "../services.js";
import { SettingsDialog, useResource } from "./common.js";

import type { Hook } from "../services.js";
type Hooks = {
  path: string;
  external: boolean;
  revision: string;
  hooks: Hook[];
  projects: { projectId: string; root: string; connected: boolean; applied: boolean }[];
};
type Draft = {
  source: string;
  revision: string;
  hooks: Hook[];
  index: number;
  name: string;
  event: Hook["event"];
  matcher: string;
  argv: string;
  timeout: string;
};
const draftKey = "areal-hooks-editor";
export function HooksSettings({
  action,
  connected,
  onConnect,
}: {
  action: Action;
  connected: boolean;
  onConnect: () => Promise<void>;
}) {
  const { t, intl } = useI18n();
  const state = useResource(() => action("resources", { operation: "hooks" }), String(connected));
  const value = state.value as Hooks | undefined;
  const [draft, setDraft] = useState<Draft | null>(null),
    [busy, setBusy] = useState(false);
  const [error, setError] = useState<UiMessage | string>(""),
    [notice, setNotice] = useState<UiMessage | string>("");
  const [deleting, setDeleting] = useState(false);
  const locked = useRef(false);
  const restored = useRef(false);
  useEffect(() => {
    // 只在首次读到配置时恢复本地草稿。后续刷新保留正在编辑的内容，交给用户决定是否放弃。
    if (!value || restored.current) return;
    restored.current = true;
    try {
      const stored: Draft | null = JSON.parse(localStorage.getItem(draftKey) ?? "null");
      if (stored && stored.source === value.path && stored.revision === value.revision)
        setDraft(stored);
      else if (stored) localStorage.removeItem(draftKey);
    } catch (cause) {
      setError(currentErrorText(cause));
    }
  }, [value]);
  const conflict =
    draft &&
    value &&
    (draft.source !== value.path
      ? t("settings.hooksSettings.theConfigurationSourceChangedCancelEditingAnd")
      : draft.revision !== value.revision
        ? t("settings.modelSettings.configurationChangedElsewhere")
        : "");
  const disabled = busy || !connected || state.loading || !!state.error;
  const update = (next: Draft | null) => {
    setDraft(next);
    if (!next) setDeleting(false);
    if (next) localStorage.setItem(draftKey, JSON.stringify(next));
    else localStorage.removeItem(draftKey);
  };
  const edit = (index: number) => {
    if (!value) return;
    const item = value.hooks[index];
    setError("");
    setNotice("");
    update({
      source: value.path,
      revision: value.revision,
      hooks: value.hooks,
      index,
      name: item?.name ?? "",
      event: item?.event ?? "PreToolUse",
      matcher: item?.matcher ?? "*",
      argv: JSON.stringify(item?.argv ?? [], null, 2),
      timeout: String(item?.timeoutMs ?? 10000),
    });
  };
  const run = async (work: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof UiMessageError ? cause.descriptor : currentErrorText(cause));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  const save = () =>
    run(async () => {
      if (!draft || !value || disabled || conflict) return;
      const argv = JSON.parse(draft.argv);
      if (!Array.isArray(argv) || argv.some((v) => typeof v !== "string"))
        throw new UiMessageError({ id: "settings.hooksSettings.commandArgumentsMustBeAJSONArray" });
      const hook: Hook = {
        name: draft.name,
        event: draft.event,
        matcher: draft.matcher,
        argv,
        timeoutMs: Number(draft.timeout),
      };
      const hooks =
        draft.index < 0
          ? [...draft.hooks, hook]
          : draft.hooks.map((h, i) => (i === draft.index ? hook : h));
      await action("resources", {
        operation: "hooksSave",
        expectedRevision: draft.revision,
        hooks,
      });
      update(null);
      await state.refresh();
      setNotice({ id: "settings.hooksSettings.configurationSavedRestartTheBackendToApply" });
    });
  const move = (index: number, direction: number) =>
    run(async () => {
      if (!value) return;
      const hooks = [...value.hooks];
      [hooks[index], hooks[index + direction]] = [hooks[index + direction], hooks[index]];
      await action("resources", {
        operation: "hooksSave",
        expectedRevision: value.revision,
        hooks,
      });
      await state.refresh();
      setNotice({ id: "settings.hooksSettings.configurationSavedRestartTheBackendToApply" });
    });
  const remove = () =>
    run(async () => {
      if (!draft || !value || disabled || conflict || draft.index < 0) return;
      await action("resources", {
        operation: "hooksSave",
        expectedRevision: draft.revision,
        hooks: draft.hooks.filter((_, index) => index !== draft.index),
      });
      update(null);
      await state.refresh();
      setNotice({ id: "settings.hooksSettings.configurationSavedRestartTheBackendToApply" });
    });
  const apply = () =>
    run(async () => {
      if (connected) {
        await action("serviceLifecycle", { operation: "relaunch" });
        return;
      }
      await onConnect();
      await state.refresh();
      setNotice({ id: "settings.hooksSettings.theBackendReconnectedCheckTheLoadStatus" });
    });
  // 面向用户的触发时机文案，避免在列表中暴露原始协议枚举名。
  const eventLabel = (event: Hook["event"]) =>
    event === "PreToolUse"
      ? t("settings.hooksSettings.beforeToolExecution")
      : event === "PostToolUse"
        ? t("settings.hooksSettings.afterToolSuccess")
        : event === "PostToolUseFailure"
          ? t("settings.hooksSettings.afterToolFailure")
          : event;
  return (
    <div className="settings-sections" aria-label={t("settings.hooksSettings.hookManagement")}>
      <FeedbackNotice
        layout="stacked"
        {...feedbackProps(t, draft ? undefined : error || state.error, notice)}
      />
      <SettingsSection
        title={t("settings.hooksSettings.toolHooks")}
        action={
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busy || !connected}
              onClick={() => void state.refresh()}
            >
              {t("settings.hooksSettings.refreshHooks")}
            </Button>
            <Button
              size="sm"
              disabled={disabled || !value || !!draft || value.hooks.length >= 64}
              onClick={() => edit(-1)}
            >
              {t("settings.hooksSettings.addHook")}
            </Button>
          </div>
        }
      >
        <SettingsGroupCard>
          {value?.hooks.map((hook, index) => (
            <SettingsRow
              key={hook.name}
              label={hook.name}
              description={`${eventLabel(hook.event)} · ${hook.matcher} · ${intl.formatNumber(hook.timeoutMs)} ms`}
              control={
                <div className="flex gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t("settings.hooksSettings.moveValueUp", { value0: hook.name })}
                    disabled={disabled || !!draft || index === 0}
                    onClick={() => void move(index, -1)}
                  >
                    {t("settings.hooksSettings.moveUp")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t("settings.hooksSettings.moveValueDown", { value0: hook.name })}
                    disabled={disabled || !!draft || index === value.hooks.length - 1}
                    onClick={() => void move(index, 1)}
                  >
                    {t("settings.hooksSettings.moveDown")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={disabled || !!draft}
                    onClick={() => edit(index)}
                  >
                    {t("settings.hooksSettings.editHookNamed", { value0: hook.name })}
                  </Button>
                </div>
              }
            />
          ))}
          {value && !value.hooks.length && (
            <EmptyState
              size="compact"
              title={t("settings.hooksSettings.noHooksConfigured")}
              description={t("settings.hooksSettings.noHooksHint")}
              action={
                <Button size="sm" disabled={disabled || !!draft} onClick={() => edit(-1)}>
                  {t("settings.hooksSettings.addHook")}
                </Button>
              }
            />
          )}
        </SettingsGroupCard>
      </SettingsSection>
      <SettingsSection
        title={t("settings.hooksSettings.applyConfiguration")}
        description={t("settings.hooksSettings.savingDoesNotInterruptExecutionApplyingChanges")}
        action={
          <Button
            variant="outline"
            size="sm"
            disabled={busy || !!draft || !value}
            onClick={() => void apply()}
          >
            {connected
              ? t("settings.hooksSettings.restartBackendAndApply")
              : t("settings.hooksSettings.connectBackendAndApply")}
          </Button>
        }
      >
        {(() => {
          // 过滤内部临时/无项目 UUID 工作区，避免向用户暴露原始 36 位内部标识。
          const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
          const visibleProjects = (value?.projects ?? []).filter((p) => {
            const name = p.root.split(/[\\/]/).at(-1) || p.root;
            return !uuidPattern.test(name);
          });
          return visibleProjects.length ? (
            <SettingsGroupCard>
              {visibleProjects.map((p) => (
                <SettingsRow
                  key={p.projectId}
                  label={p.root.split(/[\\/]/).at(-1) || p.root}
                  control={
                    <span>
                      {!connected || !p.connected
                        ? t("settings.hooksSettings.loadOnNextStart")
                        : p.applied
                          ? t("settings.hooksSettings.currentConfigurationLoaded")
                          : t("settings.hooksSettings.restartRequiredToApply")}
                    </span>
                  }
                />
              ))}
            </SettingsGroupCard>
          ) : null;
        })()}
      </SettingsSection>
      <Disclosure variant="text-action" title={t("settings.hooksSettings.configurationDetails")}>
        <p className="settings-section-desc break-all">
          {value?.path ?? t("settings.hooksSettings.loadingConfigurationSource")}
        </p>
        <p className="settings-section-desc">
          {t("settings.hooksSettings.manageCoreExtensionHooksOtherFormatsFrom")}
        </p>
        <p className="settings-section-desc">
          {t("settings.hooksSettings.restartingDisconnectsAllWindowsRunningTasksTerminals")}
        </p>
      </Disclosure>
      {draft && (
        <SettingsDialog
          title={
            draft.index < 0
              ? t("settings.hooksSettings.addHook")
              : t("settings.hooksSettings.editHook")
          }
          description={t("settings.hooksSettings.commandsReceiveOneLineOfEventJSON")}
          busy={busy}
          onClose={() => update(null)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
            className="grid gap-3"
          >
            <FeedbackNotice
              layout="stacked"
              {...feedbackProps(t, conflict || error || state.error, undefined)}
            />
            {state.error && (
              <Button
                type="button"
                variant="outline"
                disabled={busy || !connected}
                onClick={() => void state.refresh()}
              >
                {t("settings.hooksSettings.reloadHookConfiguration")}
              </Button>
            )}
            <label>
              {t("settings.hooksSettings.hookName")}
              <Input
                aria-label={t("settings.hooksSettings.hookName")}
                required
                disabled={busy}
                value={draft.name}
                onChange={(e) => update({ ...draft, name: e.target.value })}
              />
            </label>
            <div className="settings-choice-field">
              {t("settings.hooksSettings.triggerEvent")}
              <SettingsSelect
                aria-label={t("settings.hooksSettings.triggerEvent")}
                disabled={busy}
                value={draft.event}
                onValueChange={(event) => {
                  if (
                    event === "PreToolUse" ||
                    event === "PostToolUse" ||
                    event === "PostToolUseFailure"
                  )
                    update({ ...draft, event });
                }}
              >
                <option value="PreToolUse">
                  {t("settings.hooksSettings.beforeToolExecution")}
                </option>
                <option value="PostToolUse">{t("settings.hooksSettings.afterToolSuccess")}</option>
                <option value="PostToolUseFailure">
                  {t("settings.hooksSettings.afterToolFailure")}
                </option>
              </SettingsSelect>
            </div>
            <label>
              {t("settings.hooksSettings.matchTools")}
              <Input
                aria-label={t("settings.hooksSettings.matchTools")}
                required
                disabled={busy}
                value={draft.matcher}
                onChange={(e) => update({ ...draft, matcher: e.target.value })}
              />
            </label>
            <label>
              {t("settings.hooksSettings.commandArgumentsJSONArray")}
              <div className="w-full font-mono">
                <Textarea
                  variant="default"
                  aria-label={t("settings.hooksSettings.commandArgumentsJSONArray")}
                  placeholder={t("settings.hooksSettings.commandArgumentsPlaceholder")}
                  className="w-full min-h-32"
                  disabled={busy}
                  value={draft.argv}
                  onChange={(e) => update({ ...draft, argv: e.target.value })}
                />
              </div>
            </label>
            <label>
              {t("settings.hooksSettings.timeoutMs")}
              <Input
                type="number"
                aria-label={t("settings.hooksSettings.timeoutMs")}
                required
                disabled={busy}
                value={draft.timeout}
                onChange={(e) => update({ ...draft, timeout: e.target.value })}
              />
            </label>
            {deleting && !conflict ? (
              <div
                role="group"
                aria-label={t("settings.hooksSettings.confirmHookDeletion")}
                className="grid gap-2"
              >
                <p>
                  {t("settings.hooksSettings.deleteHookConfirmation", {
                    name: draft.hooks[draft.index]?.name,
                  })}
                </p>
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => setDeleting(false)}
                  >
                    {t("settings.hooksSettings.cancelDeletion")}
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={disabled}
                    onClick={() => void remove()}
                  >
                    {t("settings.hooksSettings.confirmHookDeletion")}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex justify-end gap-2">
                {draft.index >= 0 && (
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={disabled || !!conflict}
                    onClick={() => setDeleting(true)}
                  >
                    {t("settings.hooksSettings.deleteHook2")}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => update(null)}
                >
                  {t(
                    conflict
                      ? "settings.modelEditor.discardChanges"
                      : "settings.hooksSettings.cancel",
                  )}
                </Button>
                <Button type="submit" variant="default" disabled={disabled || !!conflict}>
                  {t("settings.hooksSettings.saveHook")}
                </Button>
              </div>
            )}
          </form>
        </SettingsDialog>
      )}
    </div>
  );
}
