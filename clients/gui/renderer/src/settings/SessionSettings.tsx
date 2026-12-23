import { currentErrorText } from "../errors/currentErrorText.js";
import { FeedbackNotice, Textarea, Checkbox, Button, Input, Switch } from "@areal/ui-web";
import { SettingsGroupCard, SettingsRow, SettingsSection } from "@areal/harness-ui/compositions";
import { feedbackProps } from "../i18n/IntlProvider.js";
import { recordItems } from "../data-shapes.js";
import { errorText, rawText } from "../errors/errorCopy.js";
import { useI18n, UiMessageError, type UiMessage } from "../i18n/IntlProvider.js";
import { SettingsSelect } from "./SettingsPageParts.js";
import { useEffect, useRef, useState } from "react";
import type { Action, Data } from "../services.js";
import { EmptySettings } from "./common.js";

import { useDraftBlocker } from "./UnsavedChanges.js";

const skillKey = (skill: Data) => `${skill.id}/${skill.revision}`;
const parseSkill = (value: string) => {
  const slash = value.indexOf("/");
  return { id: value.slice(0, slash), revision: value.slice(slash + 1) };
};
export const sessionConfigurationDraft = (configuration: Data): Data => {
  const skills = recordItems(configuration.selectedSkills)
    .filter((skill) => typeof skill.id === "string" && typeof skill.revision === "string")
    .map(skillKey);
  return {
    baseRevision: configuration.revision,
    model: configuration.model
      ? { providerId: configuration.model.providerId, modelId: configuration.model.modelId }
      : null,
    skillMode: skills.length ? "custom" : "profile",
    skills,
    options: { ...configuration.options },
    parameters: { ...configuration.parameters },
    unknown: false,
  };
};
const readStored = (key: string) => {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null");
    return value && Number.isSafeInteger(value.baseRevision) ? value : null;
  } catch {
    console.warn("[settings] Session draft unavailable");
    return null;
  }
};
const wireOptions = (options: Data, readOnly: boolean) => ({
  ...options,
  readOnly,
  appendInstructions: options.appendInstructions ?? "",
  maxModelRounds: options.maxModelRounds ?? null,
  systemPrompt: options.systemPrompt ?? null,
  toolAllowlist: options.toolAllowlist ?? null,
  approvalTools: options.approvalTools ?? [],
  preapprovedTools: options.preapprovedTools ?? [],
});
export const wireParameters = (parameters: Data, clear: boolean) =>
  clear
    ? {}
    : {
        temperature: parameters?.temperature ?? null,
        maxOutputTokens: parameters?.maxOutputTokens ?? null,
        reasoningEffort: parameters?.reasoningEffort ?? null,
        ...(parameters?.serviceTier != null ? { serviceTier: parameters.serviceTier } : {}),
        ...(parameters?.reasoningSummary != null
          ? { reasoningSummary: parameters.reasoningSummary }
          : {}),
      };

/** 会话配置只影响 Core 接受后的后续轮次。草稿和未知结果留在本页，不自动重发。 */
type SessionProps = {
  project?: Data;
  thread?: Data;
  action: Action;
};

export function SessionSettings(props: SessionProps) {
  const { project, thread } = props;
  const storageKey =
    "areal-gui:thread-config:" +
    JSON.stringify([
      project?.dataDir,
      project?.root,
      project?.hostProjectId,
      project?.id,
      thread?.id,
    ]);
  return <SessionEditor key={storageKey} {...props} storageKey={storageKey} />;
}

function SessionEditor({
  project,
  thread,
  action,
  storageKey,
}: SessionProps & { storageKey: string }) {
  const { t, locale } = useI18n();
  const snapshot = thread && project?.configurations?.[thread.id];
  const [configuration, setConfiguration] = useState<Data | null>(null);
  const clean = useRef("");
  const saveRef = useRef<(revision: number, overrides?: Data) => Promise<void>>(async () => {
    throw new UiMessageError({ id: "settings.sessionSettings.selectATaskToEditItsSession" });
  });
  const [draft, setDraft] = useState<Data | null>(null);
  const [conflict, setConflict] = useState(false);
  const [readback, setReadback] = useState<Data | null>(null);
  const [rereadRevision, setRereadRevision] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | UiMessage>("");
  const [message, setMessage] = useState<string | UiMessage>("");
  const threadPending = (project?.pending ?? []).filter(
    (entry: Data) => entry.params?.threadId === thread?.id,
  );
  const pendingConfig = threadPending.some(
    (entry: Data) => entry.method === "areal/thread/configure" && !entry.awaitingResponse,
  );
  const unknown = !!draft?.unknown || pendingConfig;
  const running = !!thread?.turns?.some((turn: Data) => turn.status === "inProgress");
  const fieldsDisabled = busy || !!thread?.desktop?.archived || running || threadPending.length > 0;
  const dirty =
    !!draft &&
    clean.current !== "" &&
    JSON.stringify({ ...draft, unknown: false }) !== clean.current;
  useEffect(() => {
    // 快照和写后 inspect 共用同一版本下界，迟到的快照也不能回退权限和丢弃草稿时的基准。
    if (!snapshot || busy || (configuration && configuration.revision >= snapshot.revision)) return;
    setConfiguration(snapshot);
    if (draft && (dirty || unknown)) {
      setConflict(true);
      setRereadRevision(null);
      setReadback(null);
      setMessage("");
      setError({
        id: "settings.sessionSettings.sessionSettingsChangedReloadBeforeDecidingWhether",
      });
      return;
    }
    const stored = readStored(storageKey);
    const opened = sessionConfigurationDraft(snapshot);
    clean.current = JSON.stringify(opened);
    setDraft(stored?.baseRevision === snapshot.revision ? stored : opened);
    setConflict(false);
    setMessage("");
    setError("");
    setReadback(null);
  }, [snapshot, configuration, storageKey, busy, dirty, draft, unknown]);
  useEffect(() => {
    if (!draft) return;
    if (dirty || draft.unknown) localStorage.setItem(storageKey, JSON.stringify(draft));
    else if (readStored(storageKey)?.baseRevision === draft.baseRevision)
      localStorage.removeItem(storageKey);
  }, [dirty, draft, storageKey]);
  useDraftBlocker({
    label: { id: "settings.sessionSettings.sessionSettings" },
    dirty,
    busy: busy,
    discard: () => {
      localStorage.removeItem(storageKey);
      if (configuration) {
        const next = sessionConfigurationDraft(configuration);
        clean.current = JSON.stringify(next);
        setDraft(next);
      }
      setConflict(false);
      setError("");
      setMessage("");
      setReadback(null);
      setRereadRevision(null);
    },
    save: async () => {
      if (unknown)
        throw new UiMessageError({
          id: "settings.sessionSettings.theConfigurationResultNeedsCheckingItWill",
        });
      if (conflict)
        throw new UiMessageError({
          id: "settings.sessionSettings.sessionSettingsChangedReloadBeforeDecidingWhether",
        });
      await saveRef.current(draft?.baseRevision);
    },
  });
  if (!project || !thread || !snapshot || !configuration || !draft)
    return (
      <EmptySettings>{t("settings.sessionSettings.selectATaskToEditItsSession")}</EmptySettings>
    );
  const profileLocked = configuration.profile?.readOnly === true;
  const profileSkills: Data[] = configuration.profile?.skills ?? [];
  const selectedSkills =
    draft.skillMode === "profile" ? [] : (draft.skills as string[]).map(parseSkill);
  const applyLatest = (latest: Data, notice: UiMessage) => {
    localStorage.removeItem(storageKey);
    setConfiguration(latest);
    const next = sessionConfigurationDraft(latest);
    clean.current = JSON.stringify(next);
    setDraft(next);
    setConflict(false);
    setRereadRevision(null);
    setReadback(latest);
    setError("");
    setMessage(notice);
  };
  const payloadFor = (revision: number, overrides: Data = {}) => {
    const clear = overrides.clear === true;
    const skills = overrides.selectedSkills ?? (clear ? [] : selectedSkills);
    if (!clear && draft.skillMode === "custom" && skills.length === 0)
      throw new UiMessageError({ id: "settings.sessionSettings.selectAtLeastOneSkillOrUse" });
    return {
      projectId: project.id,
      threadId: thread.id,
      expectedRevision: revision,
      model: overrides.model !== undefined ? overrides.model : clear ? null : draft.model,
      parameters: wireParameters(overrides.parameters ?? draft.parameters, clear),
      options: wireOptions(
        overrides.options ?? draft.options,
        profileLocked || (!clear && draft.options.readOnly === true),
      ),
      selectedSkills: skills,
    };
  };
  const inspect = async (afterSave = false) => {
    const latest = await action("manage", {
      projectId: project.id,
      threadId: thread.id,
      operation: "inspect",
    });
    if (
      !Number.isSafeInteger(latest?.configuration?.revision) ||
      latest.configuration.revision < configuration.revision
    )
      throw new UiMessageError({
        id: afterSave
          ? "settings.sessionSettings.sessionSettingsWereSavedButCouldNot"
          : "settings.sessionSettings.sessionSettingsChangedReloadBeforeDecidingWhether",
      });
    return latest.configuration;
  };
  saveRef.current = async (revision: number, overrides: Data = {}) => {
    setBusy(true);
    setError("");
    try {
      await action("configure", payloadFor(revision, overrides));
      const latest = await inspect(true);
      applyLatest(latest, {
        id: "settings.sessionSettings.sessionSettingsSaved",
      });
    } catch (cause) {
      const failure = cause as Error & { submissionUnknown?: boolean };
      if (failure.submissionUnknown) {
        setDraft((current) => (current ? { ...current, unknown: true } : current));
        setError("");
        setMessage("");
        return;
      }
      if (/已变化|conflict/i.test(rawText(failure) ?? "")) {
        setConflict(true);
        setError({
          id: "settings.sessionSettings.sessionSettingsChangedReloadBeforeDecidingWhether",
        });
        return;
      }
      setError(errorText(t, cause));
    } finally {
      setBusy(false);
    }
  };
  const update = (patch: Data) =>
    setDraft((current) => (current ? { ...current, ...patch, unknown: false } : current));
  const read = async () => {
    setBusy(true);
    setError("");
    try {
      const latest = await inspect();
      setConfiguration(latest);
      setReadback(latest);
      setRereadRevision(latest.revision);
      setMessage({
        id: "settings.sessionSettings.currentSessionSettingsReloadedYourDraftIs",
      });
    } catch (cause) {
      setError(cause instanceof UiMessageError ? cause.descriptor : currentErrorText(cause));
    } finally {
      setBusy(false);
    }
  };
  const verify = async () => {
    setBusy(true);
    setError("");
    try {
      await action("reconcile", { projectId: project.id });
      const latest = await inspect();
      setReadback(latest);
      setMessage({
        id: "settings.sessionSettings.currentSessionSettingsReloadedUnconfirmedChangesWere",
      });
    } catch (cause) {
      setError(cause instanceof UiMessageError ? cause.descriptor : currentErrorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <form
        className="settings-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!fieldsDisabled && !conflict) void saveRef.current(draft.baseRevision);
        }}
      >
        <fieldset disabled={fieldsDisabled} className="m-0 space-y-6 border-0 p-0">
          <SettingsSection
            title={t("settings.sessionSettings.sessionPermissionsAndSafety")}
            description={t("settings.sessionSettings.appliesToNewMessagesWithinDeploymentAnd")}
          >
            <SettingsGroupCard>
              <SettingsRow
                label={t("settings.sessionSettings.readOnlyMode")}
                description={
                  profileLocked
                    ? t("settings.sessionSettings.theCurrentPresetRequiresReadOnlyMode")
                    : t("settings.sessionSettings.restrictWritesAndHighRiskOperations")
                }
                control={
                  <Switch
                    aria-label={t("settings.sessionSettings.readOnlyMode")}
                    checked={profileLocked || draft.options.readOnly === true}
                    disabled={fieldsDisabled || profileLocked}
                    onCheckedChange={(readOnly) =>
                      update({ options: { ...draft.options, readOnly } })
                    }
                  />
                }
              />
              <SettingsRow
                label={t("settings.sessionSettings.maximumModelCallsPerTurn")}
                description={t("settings.sessionSettings.safetyLimit11024")}
                control={
                  <div className="flex items-center gap-1.5">
                    <Input
                      type="number"
                      aria-label={t("settings.sessionSettings.maximumModelCallsPerTurn")}
                      min={1}
                      max={1024}
                      value={draft.options.maxModelRounds ?? ""}
                      align="center"
                      className="w-20"
                      onChange={(event) =>
                        update({
                          options: {
                            ...draft.options,
                            maxModelRounds:
                              event.target.value === "" ? null : Number(event.target.value),
                          },
                        })
                      }
                    />
                    <span className="text-ui-sm text-foreground-subtle">
                      {t("settings.sessionSettings.calls")}
                    </span>
                  </div>
                }
              />
            </SettingsGroupCard>
          </SettingsSection>
          <SettingsSection
            title={t("settings.sessionSettings.instructions")}
            description={t("settings.sessionSettings.appendedToFutureMessagesRestoreDefaultsTo")}
          >
            <SettingsGroupCard>
              <div className="space-y-2 p-4">
                <div className="settings-field-label">
                  {t("settings.sessionSettings.additionalInstructions")}
                </div>
                <Textarea
                  variant="default"
                  className="min-h-24! max-h-120"
                  rows={4}
                  aria-label={t("settings.sessionSettings.additionalInstructions")}
                  value={draft.options.appendInstructions ?? ""}
                  onChange={(event) =>
                    update({
                      options: {
                        ...draft.options,
                        appendInstructions: event.target.value,
                      },
                    })
                  }
                />
              </div>
            </SettingsGroupCard>
          </SettingsSection>
          <SettingsSection
            title={t("settings.sessionSettings.sessionSkills")}
            description={t("settings.sessionSettings.chooseSkillsAvailableForFutureExecution")}
          >
            <SettingsGroupCard>
              <SettingsRow
                label={t("settings.sessionSettings.skillScope")}
                control={
                  <SettingsSelect
                    aria-label={t("settings.sessionSettings.sessionSkillScope")}
                    value={draft.skillMode}
                    onValueChange={(selectedValue) =>
                      update({
                        skillMode: selectedValue,
                        skills: selectedValue === "profile" ? [] : draft.skills,
                      })
                    }
                  >
                    <option value="profile">{t("settings.sessionSettings.allPresetSkills")}</option>
                    <option value="custom">{t("settings.sessionSettings.selectedSkills")}</option>
                  </SettingsSelect>
                }
              />
              <div className="space-y-3 px-4 pb-4">
                {draft.skillMode === "custom" &&
                  profileSkills.map((skill) => {
                    const key = skillKey(skill);
                    return (
                      <label key={key} className="flex items-center gap-2">
                        <Checkbox
                          aria-label={skill.name || skill.id}
                          checked={draft.skills.includes(key)}
                          onCheckedChange={(nextChecked) =>
                            update({
                              skills: nextChecked
                                ? [...draft.skills, key]
                                : draft.skills.filter((item: string) => item !== key),
                            })
                          }
                        />
                        {skill.name || skill.id}
                      </label>
                    );
                  })}
                {draft.skillMode === "custom" && !profileSkills.length && (
                  <p>{t("settings.sessionSettings.noSelectableSkillsInTheCurrentPreset")}</p>
                )}
              </div>
            </SettingsGroupCard>
          </SettingsSection>
          <SettingsSection
            title={t("settings.sessionSettings.modelParameters")}
            description={t("settings.sessionSettings.leaveBlankToUseModelDefaults")}
          >
            <SettingsGroupCard>
              <SettingsRow
                label={t("settings.sessionSettings.temperature")}
                description={t("settings.sessionSettings.samplingRandomness0020")}
                control={
                  <Input
                    type="number"
                    aria-label={t("settings.sessionSettings.temperature2")}
                    min={0}
                    max={2}
                    step={0.1}
                    value={draft.parameters.temperature ?? ""}
                    align="center"
                    className="w-24"
                    onChange={(event) =>
                      update({
                        parameters: {
                          ...draft.parameters,
                          temperature:
                            event.target.value === "" ? null : Number(event.target.value),
                        },
                      })
                    }
                  />
                }
              />
              <SettingsRow
                label={t("settings.sessionSettings.maximumOutputTokens")}
                description={t("settings.sessionSettings.maximumTokensGeneratedInOneModelResponse")}
                control={
                  <Input
                    type="number"
                    aria-label={t("settings.sessionSettings.maximumOutputTokens")}
                    min={1}
                    value={draft.parameters.maxOutputTokens ?? ""}
                    align="center"
                    className="w-24"
                    onChange={(event) =>
                      update({
                        parameters: {
                          ...draft.parameters,
                          maxOutputTokens:
                            event.target.value === "" ? null : Number(event.target.value),
                        },
                      })
                    }
                  />
                }
              />
            </SettingsGroupCard>
          </SettingsSection>
        </fieldset>
        {running && (
          <p role="status">{t("settings.sessionSettings.thisTaskIsRunningChangeSettingsAfter")}</p>
        )}
        {thread.desktop?.archived && (
          <p role="status">
            {t("settings.sessionSettings.archivedTasksAreReadOnlySessionSettings")}
          </p>
        )}
        {unknown && (
          <p role="status">
            {t("settings.sessionSettings.theConfigurationResultNeedsCheckingYourDraft")}
          </p>
        )}
        <FeedbackNotice layout="stacked" {...feedbackProps(t, error, message)} />
        <div className="settings-form-actions">
          <Button type="submit" variant="default" disabled={fieldsDisabled || conflict}>
            {t("settings.sessionSettings.saveSessionSettings")}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={fieldsDisabled || conflict}
            onClick={() =>
              void saveRef.current(draft.baseRevision, {
                clear: true,
                model: null,
                selectedSkills: [],
                options: {
                  ...draft.options,
                  readOnly: profileLocked,
                  appendInstructions: "",
                  maxModelRounds: null,
                },
              })
            }
          >
            {t("settings.sessionSettings.restoreDefaults")}
          </Button>
          {conflict && (
            <Button type="button" variant="outline" disabled={busy} onClick={() => void read()}>
              {t("settings.sessionSettings.reload")}
            </Button>
          )}
          {conflict && (
            <Button
              type="button"
              variant="default"
              disabled={busy || rereadRevision == null}
              onClick={() => void saveRef.current(rereadRevision as number)}
            >
              {t("settings.sessionSettings.resubmitCurrentDraft")}
            </Button>
          )}
          {conflict && (
            <Button
              type="button"
              variant="outline"
              disabled={busy || !readback}
              onClick={() =>
                applyLatest(readback as Data, {
                  id: "settings.sessionSettings.latestSettingsAdoptedTheyHaveNotBeen",
                })
              }
            >
              {t("settings.sessionSettings.useLatestSettings")}
            </Button>
          )}
          {unknown && (
            <Button type="button" variant="outline" disabled={busy} onClick={() => void verify()}>
              {t("settings.sessionSettings.reviewSessionSettings")}
            </Button>
          )}
        </div>
        {readback && (
          <section aria-label={t("settings.sessionSettings.reloadedSessionSettings")}>
            <p>
              {t("settings.sessionSettings.model2")}
              {readback.model
                ? `${readback.model.providerId}/${readback.model.modelId}`
                : t("settings.sessionSettings.presetOrServiceDefault")}
            </p>
            <p>
              {t("settings.sessionSettings.additionalInstructions2")}
              {readback.options?.appendInstructions || t("settings.sessionSettings.none")}
            </p>
            <p>
              {t("settings.sessionSettings.skills")}
              {readback.selectedSkills?.length
                ? readback.selectedSkills
                    .map((skill: Data) => skill.name || skill.id)
                    .join(locale === "zh-CN" ? "、" : ", ")
                : t("settings.sessionSettings.allPresetSkills2")}
            </p>
            <p>
              {t("settings.sessionSettings.maximumModelCallsPerTurn2")}
              {readback.options?.maxModelRounds ?? t("settings.sessionSettings.unlimited")}
            </p>
            <p>
              {t("settings.sessionSettings.temperature3")}
              {readback.parameters?.temperature ?? t("settings.sessionSettings.default")}
            </p>
            <p>
              {t("settings.sessionSettings.maximumOutputTokens2")}
              {readback.parameters?.maxOutputTokens ?? t("settings.sessionSettings.default")}
            </p>
            <p>
              {t("settings.sessionSettings.readOnly")}
              {readback.readOnly === true
                ? t("settings.sessionSettings.yes")
                : t("settings.sessionSettings.no")}
            </p>
          </section>
        )}
      </form>
    </>
  );
}
