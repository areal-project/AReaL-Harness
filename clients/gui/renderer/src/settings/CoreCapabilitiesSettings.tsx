import { Badge, EmptyState } from "@areal/ui";
import { SettingsGroupCard, SettingsRow, SettingsSection } from "@areal/ui/compositions";
import { projectUserState } from "../state/userStates.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { useEffect, useState } from "react";
import { ActionButton } from "../components/ui/action-button.js";
import { SettingsDialog } from "./common.js";
import { SettingsDisclosure } from "./SettingsDisclosure.js";

import { modelRecord, type Action, type Data, type ManagementResponseMap } from "../services.js";

const metrics = ["outputBytes", "operations", "scopes"] as const;

export function runtimeUsage(
  runtime: ManagementResponseMap["server"]["runtime"],
  expectedEpoch?: string,
) {
  if (
    !runtime ||
    typeof runtime.runtimeEpoch !== "string" ||
    !runtime.runtimeEpoch ||
    runtime.state === "unavailable" ||
    (expectedEpoch && runtime.runtimeEpoch !== expectedEpoch)
  )
    return null;
  const rows = [];
  for (const metric of metrics) {
    const count = runtime[metric];
    if (
      !modelRecord(count) ||
      typeof count.used !== "number" ||
      !Number.isSafeInteger(count.used) ||
      count.used < 0 ||
      typeof count.limit !== "number" ||
      !Number.isSafeInteger(count.limit) ||
      count.limit <= 0
    )
      return null;
    rows.push({ metric, used: count.used, limit: count.limit });
  }
  return { epoch: runtime.runtimeEpoch, rows };
}

function RuntimeUsage({
  action,
  projectId,
  epoch,
}: {
  action: Action;
  projectId: string;
  epoch?: string;
}) {
  const { t, locale } = useI18n();
  const [sample, setSample] = useState<{
    usage: NonNullable<ReturnType<typeof runtimeUsage>>;
    readAt: Date;
  } | null>();
  useEffect(() => {
    let current = true;
    void action("manage", { operation: "server", projectId }).then(
      (result) => {
        if (!current) return;
        const usage = runtimeUsage(result.runtime, epoch);
        setSample(usage ? { usage, readAt: new Date() } : null);
      },
      () => {
        if (current) setSample(null);
      },
    );
    return () => {
      current = false;
    };
  }, [action, projectId, epoch]);
  if (!sample)
    return (
      <SettingsRow
        label={t("settings.capacity.title")}
        control={t(sample === undefined ? "common.loading" : "settings.capacity.unavailable")}
      />
    );
  return (
    <>
      <SettingsRow
        label={t("settings.capacity.readAt")}
        control={sample.readAt.toLocaleTimeString(locale)}
      />
      <SettingsRow
        label={t("settings.coreCapabilitiesSettings.runtimeInstance")}
        control={null}
        description={<span className="break-all">{sample.usage.epoch}</span>}
      />
      {sample.usage.rows.map(({ metric, used, limit }) => (
        <SettingsRow
          key={metric}
          label={t(`settings.capacity.${metric}`)}
          control={`${used.toLocaleString(locale)} / ${limit.toLocaleString(locale)}`}
        />
      ))}
    </>
  );
}

/** Read-only deployment projection; viewing it never connects or starts Core. */
export function CoreCapabilitiesSettings({
  projects,
  selectedProjectId,
  action,
  connected,
}: {
  projects: Data[];
  selectedProjectId?: string;
  action: Action;
  connected: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <SettingsSection title={t("settings.coreCapabilitiesSettings.runtimeEnvironment")}>
      <SettingsGroupCard>
        <SettingsRow
          label={t("settings.coreCapabilitiesSettings.coreConnectionAndCapabilities")}
          control={
            <ActionButton onClick={() => setOpen(true)}>
              {t("settings.coreCapabilitiesSettings.viewDetails")}
            </ActionButton>
          }
        />
      </SettingsGroupCard>
      {open && (
        <SettingsDialog
          title={t("settings.coreCapabilitiesSettings.coreConnectionAndCapabilities")}
          description={t(
            "settings.coreCapabilitiesSettings.runtimeEnvironmentAndFeatureSupportForEach",
          )}
          onClose={() => setOpen(false)}
        >
          <div className="settings-sections">
            {!projects.length && (
              <EmptyState
                size="compact"
                role="status"
                title={t(
                  "settings.coreCapabilitiesSettings.noWorkspaceIsConnectedCapabilitiesHaveNot",
                )}
                description={t("settings.coreCapabilitiesSettings.noWorkspaceHint")}
              />
            )}
            {projects.map((project) => {
              const core = project.core,
                available = connected && projectUserState(project).canAct;
              const error = project.error || project.state?.error;
              const selected = project.id === selectedProjectId;
              const hasDiagnostics = Boolean(
                selected || core?.binary || core?.apiVersion || core?.runtimeEpoch,
              );
              return (
                <SettingsGroupCard key={project.id}>
                  <SettingsRow
                    label={
                      project.root.split(/[\\/]/).filter(Boolean).at(-1) ||
                      t("settings.coreCapabilitiesSettings.workspace")
                    }
                    control={
                      <Badge tone={available ? "success" : "warning"}>
                        {available
                          ? t("settings.coreCapabilitiesSettings.coreConnected")
                          : t(
                              "settings.coreCapabilitiesSettings.coreDisconnectedPreviousCapabilityInformationMayBe",
                            )}
                      </Badge>
                    }
                  />
                  {error && (
                    <p role="alert" className="px-4 text-destructive">
                      {error}
                    </p>
                  )}
                  {!core?.features ? (
                    <p role="status" className="px-4">
                      {t(
                        "settings.coreCapabilitiesSettings.coreCapabilitiesAreNotAvailableYetCheck",
                      )}
                    </p>
                  ) : (
                    <>
                      <SettingsRow
                        control={null}
                        label={t("settings.coreCapabilitiesSettings.sessionsAndConversations")}
                        description={
                          core.features.conversation
                            ? t("settings.coreCapabilitiesSettings.conversationExecutionAvailable")
                            : t(
                                "settings.coreCapabilitiesSettings.thisCoreDoesNotProvideConversationExecution",
                              )
                        }
                      />
                      <SettingsRow
                        control={null}
                        label={t("settings.coreCapabilitiesSettings.ongoingGoal")}
                        description={
                          core.features.goals
                            ? t("settings.coreCapabilitiesSettings.ongoingGoalsAvailable")
                            : t(
                                "settings.coreCapabilitiesSettings.thisCoreDoesNotProvideOngoingGoals",
                              )
                        }
                      />
                      <SettingsRow
                        control={null}
                        label={t("settings.coreCapabilitiesSettings.tasksAndInbox")}
                        description={
                          core.features.tasks
                            ? t("settings.coreCapabilitiesSettings.tasksAndInboxAvailable")
                            : t("settings.coreCapabilitiesSettings.thisCoreDoesNotProvideTasksAnd")
                        }
                      />
                      <SettingsRow
                        control={null}
                        label={t("settings.coreCapabilitiesSettings.managedProcessesAndTerminals")}
                        description={
                          core.features.processes
                            ? t(
                                "settings.coreCapabilitiesSettings.managedProcessesAndTerminalsAvailable",
                              )
                            : core.runtimeAvailable === false
                              ? t(
                                  "settings.coreCapabilitiesSettings.thisCoreIsNotConnectedToRuntime",
                                )
                              : t(
                                  "settings.coreCapabilitiesSettings.thisCoreDoesNotProvideFullManaged",
                                )
                        }
                      />
                      <SettingsRow
                        control={null}
                        label={t("settings.coreCapabilitiesSettings.subtaskExecution")}
                        description={
                          core.features.executions
                            ? t(
                                "settings.coreCapabilitiesSettings.coreSchedulesSubtasksAndReturnsTheirProgress",
                              )
                            : t(
                                "settings.coreCapabilitiesSettings.thisCoreDoesNotProvideTheUnified",
                              )
                        }
                      />
                    </>
                  )}
                  {hasDiagnostics && (
                    <div className="px-4 py-2">
                      <SettingsDisclosure
                        title={t("settings.coreCapabilitiesSettings.technicalDiagnostics")}
                      >
                        {core?.binary && (
                          <SettingsRow
                            control={null}
                            label={t("settings.coreCapabilitiesSettings.coreExecutable")}
                            description={<span className="break-all">{core.binary}</span>}
                          />
                        )}
                        {core?.apiVersion && (
                          <SettingsRow
                            label={t("settings.coreCapabilitiesSettings.coreAPIVersion")}
                            control={<span>{core.apiVersion}</span>}
                          />
                        )}
                        {selected &&
                          (available ? (
                            <RuntimeUsage
                              key={JSON.stringify([
                                project.id,
                                core?.runtimeEpoch,
                                core?.connectionGeneration,
                              ])}
                              action={action}
                              projectId={project.id}
                              epoch={core?.runtimeEpoch}
                            />
                          ) : (
                            <SettingsRow
                              label={t("settings.capacity.title")}
                              control={t("settings.capacity.unavailable")}
                            />
                          ))}
                        {!selected && core?.runtimeEpoch && (
                          <SettingsRow
                            control={null}
                            label={t("settings.coreCapabilitiesSettings.runtimeInstance")}
                            description={<span className="break-all">{core.runtimeEpoch}</span>}
                          />
                        )}
                      </SettingsDisclosure>
                    </div>
                  )}
                </SettingsGroupCard>
              );
            })}
          </div>
        </SettingsDialog>
      )}
    </SettingsSection>
  );
}
