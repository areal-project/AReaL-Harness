import type { PluginSession } from "./usePluginSession.js";
import { useState } from "react";
import { useI18n, UiMessageError } from "../../i18n/IntlProvider.js";
import { supportBlocked } from "../PluginComponentSupport.js";
import { buildPluginMentionMarkdown } from "../../mentions/mentionMarkdown.js";
import { failure } from "../usePluginSubmission.js";
import type { PluginDetail, PluginReadiness } from "../pluginTypes.js";
import type { PluginCenterProps } from "../PluginCenter.js";

export function usePluginDrafts({
  session,
  onStartDraft,
}: {
  session: Pick<PluginSession, "navigation" | "host" | "reads" | "writes">;
  onStartDraft: PluginCenterProps["onStartDraft"];
}) {
  const { navigation, host, reads, writes } = session;
  const { selectedRef } = navigation;
  const { project, projectId, panelGeneration, panelActiveRef, api } = host;
  const { mounted, detailGeneration, setReadiness } = reads;
  const { setError } = writes;
  const [draftBusy, setDraftBusy] = useState(false);

  const { t } = useI18n();
  const readinessReason = (value: PluginReadiness) =>
    t("settings.pluginCenter.requiredHostToolsUnavailable", {
      tools: value.missingTools.join(", "),
    });
  const createSkill = async () => {
    if (draftBusy) return;
    setDraftBusy(true);
    setError(null);
    try {
      if (!project || project.projectless)
        throw new UiMessageError({ id: "settings.pluginCenter.selectAProjectInWhichToCreate" });
      await onStartDraft({ kind: "creator", projectId: project.id });
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setDraftBusy(false);
    }
  };
  const startPluginDraft = async (plugin: PluginDetail, text: string) => {
    if (draftBusy) return;
    const generation = detailGeneration.current;
    const activity = panelGeneration.current;
    setDraftBusy(true);
    setError(null);
    try {
      if (
        !plugin.installed ||
        !plugin.installedDigest ||
        !plugin.enabled ||
        supportBlocked(plugin.installedComponentSupport, plugin.installedDigest)
      )
        throw new UiMessageError({ id: "settings.pluginCenter.hostReadinessUnavailable" });
      const fresh: PluginReadiness = await api({
        projectId,
        operation: "pluginReadiness",
        id: plugin.id,
        expectedDigest: plugin.installedDigest,
      });
      if (
        !mounted.current ||
        !panelActiveRef.current ||
        activity !== panelGeneration.current ||
        generation !== detailGeneration.current ||
        selectedRef.current !== plugin.id
      )
        return;
      setReadiness(fresh);
      if (fresh.pluginId !== plugin.id || fresh.installedDigest !== plugin.installedDigest)
        throw new UiMessageError({ id: "settings.pluginCenter.hostReadinessUnavailable" });
      if (!fresh.available) throw new Error(readinessReason(fresh));
      const metadata = plugin.installed ? plugin.installedMetadata : plugin;
      if (!metadata) throw new UiMessageError({ id: "settings.pluginCenter.loadingPluginDetails" });
      await onStartDraft({
        text: `${buildPluginMentionMarkdown(metadata.displayName || metadata.name, plugin.id)} ${text}`,
        plugin: { id: plugin.id },
      });
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setDraftBusy(false);
    }
  };

  return { draftBusy, createSkill, startPluginDraft, readinessReason };
}

export type PluginDrafts = ReturnType<typeof usePluginDrafts>;
