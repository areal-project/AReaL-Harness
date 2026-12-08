import type { PluginSession } from "./usePluginSession.js";
import { presentPlugin } from "../pluginPresentation.js";
import type { PluginOperations } from "./usePluginOperations.js";
import type { PluginCenterProps } from "../PluginCenter.js";
import { pluginInterface, reviewDigest } from "./pluginMetadata.js";

export function pluginDetailPresentation({
  session,
  operations,
  surface,
}: {
  session: Pick<PluginSession, "host" | "reads" | "controls">;
  operations: PluginOperations;
  surface: PluginCenterProps["surface"];
}) {
  const { host, reads, controls } = session;
  const { projectId, connected } = host;
  const { components, detail, readiness } = reads;
  const { connectionFacts, connections } = controls;
  const { recoverable } = operations;

  const managing = !!detail?.installed || surface === "settings";
  const detailSnapshot = connections.find(
    (row) => row.pluginId === detail?.id && row.installedDigest === detail?.installedDigest,
  );
  const detailContent = detail?.installed ? detail.installedMetadata : detail;
  const detailInterface = pluginInterface(detailContent?.interface);
  const catalogInterface = pluginInterface(detail?.interface);
  const detailSkills = detail
    ? detail.installed
      ? (detail.installedSkills ?? [])
      : detail.skills
    : [];
  const hostReady =
    readiness?.pluginId === detail?.id &&
    readiness?.installedDigest === detail?.installedDigest &&
    readiness?.available === true;
  const candidateDigest = detail ? reviewDigest(detail) : null;
  const catalogChanged = !!detail?.installed && detail.installedDigest !== candidateDigest;
  const detailDigest = detail?.installed ? detail.installedDigest : candidateDigest;
  const detailSupport = detail?.installed
    ? detail.installedComponentSupport
    : detail?.componentSupport;
  const declaredMcp =
    detailSupport?.components.some((row) => row.kind === "mcp") ||
    detailContent?.components.includes("mcp");
  const connectionManagement =
    declaredMcp || !!detailSnapshot?.connectors.length || !!detailSnapshot?.diagnostics?.length;
  const componentWarning =
    detailSupport?.components.some((row) => row.status !== "supported") ||
    detailSupport?.compatibility.state === "blocked";
  const detailPresentation = detail
    ? presentPlugin({
        detail,
        runtimeObserved: connected,
        projectSelected: !!projectId,
        runtimeDiagnostics: components?.agentDiagnostics,
        connection: connectionFacts,
        hostAvailable:
          readiness?.pluginId === detail.id && readiness.installedDigest === detail.installedDigest
            ? readiness.available
            : undefined,
        submission: recoverable?.projectId === projectId ? recoverable : null,
      })
    : null;

  return {
    managing,
    detailSnapshot,
    detailContent,
    detailInterface,
    catalogInterface,
    detailSkills,
    hostReady,
    candidateDigest,
    catalogChanged,
    detailDigest,
    detailSupport,
    declaredMcp,
    connectionManagement,
    componentWarning,
    detailPresentation,
  };
}

export type PluginDetailPresentation = ReturnType<typeof pluginDetailPresentation>;
