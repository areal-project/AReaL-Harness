import type { Data } from "../../services.js";
import type { PluginOperation } from "../pluginTypes.js";

export const pluginMethods: Record<string, PluginOperation["mutation"]> = {
  "areal/plugin/importArchive": "pluginArchiveImport",
  "areal/plugin/component/configure": "pluginComponentConfigure",
  "areal/plugin/setup": "pluginSetup",
  "areal/plugin/connection": "pluginConnection",
  "areal/plugin/hooks/configure": "pluginHooksConfigure",
  "areal/plugin/auth": "pluginAuth",
  "areal/plugin/auth/configure": "pluginAuthConfigure",
  "areal/plugin/userConfig/set": "pluginUserConfigSave",
  "areal/plugin/development/link": "pluginDevelopmentLink",
  "areal/plugin/development/unlink": "pluginDevelopmentUnlink",
};

export function pendingPluginOperations(
  blockingPending: Data[],
  submission: PluginOperation | null,
  projectId?: string,
) {
  const submissionAwaiting =
    !!submission &&
    submission.projectId === projectId &&
    blockingPending.some(
      (entry) =>
        entry.awaitingResponse === true &&
        entry.params?.requestId === submission.requestId &&
        pluginMethods[entry.method] === submission.mutation,
    );
  const pendingPlugin = blockingPending.find(
    (entry: Data) =>
      !entry.awaitingResponse &&
      pluginMethods[entry.method] &&
      typeof entry.params?.requestId === "string",
  );
  const recoverable: PluginOperation | null =
    (submissionAwaiting ? null : submission) ??
    (pendingPlugin
      ? {
          mutation: pluginMethods[pendingPlugin.method],
          projectId: projectId!,
          requestId: pendingPlugin.params.requestId,
          ...(typeof pendingPlugin.params.id === "string"
            ? { pluginId: pendingPlugin.params.id }
            : {}),
        }
      : null);
  const projectPendingEntries = blockingPending.filter(
    (entry) => !pluginMethods[entry.method] || typeof entry.params?.requestId !== "string",
  );
  return { submissionAwaiting, recoverable, projectPendingEntries };
}
