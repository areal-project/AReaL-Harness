import type { Data } from "../services.js";
import { taskKey, projectLabel } from "./taskPresentation.js";
import { activeScheduledTask } from "../ScheduledTasks.js";

export type CatalogIdentity = { requestId: string; viewEpoch: number };

export type OwnerRows = {
  data: Data[];
  hasMore: boolean;
  coverage: { kind: string; reason?: string };
} & (
  | { source: "published"; readAt: number }
  | { source: "live"; readAt: number; connectionGeneration: number }
  | { source: "retained" }
);
export type OwnerRead =
  | { status: "pending"; identity: CatalogIdentity; previous?: OwnerRows; explicit?: boolean }
  | { status: "ready"; identity: CatalogIdentity; value: OwnerRows }
  | {
      status: "error";
      identity: CatalogIdentity;
      message: string;
      previous?: OwnerRows;
      explicit?: boolean;
    };

export function ownerRows(read?: OwnerRead) {
  return read?.status === "ready" ? read.value : read?.previous;
}

export function projectCatalog(
  projects: Data[],
  catalog: Record<string, OwnerRead>,
  connected: boolean,
  selected: string,
  pages: number,
) {
  const rows = projects.flatMap((project) => ownerRows(catalog[project.id])?.data ?? []);
  const catalogSupported = projects.every(
    (project) => project.desktopCapabilities?.currentCommands !== false,
  );
  const failedProjects = projects
    .filter((project) => catalog[project.id]?.status === "error")
    .map((project) => project.id);
  const loading =
    connected &&
    catalogSupported &&
    projects.some((project) => !catalog[project.id] || catalog[project.id].status === "pending");
  const initialLoading =
    connected &&
    catalogSupported &&
    projects.some(
      (project) =>
        !catalog[project.id] ||
        (catalog[project.id].status === "pending" && !ownerRows(catalog[project.id])),
    );
  const fresh =
    connected &&
    catalogSupported &&
    projects.every(
      (project) =>
        project.state?.connected !== false &&
        catalog[project.id]?.status === "ready" &&
        ownerRows(catalog[project.id])?.source === "live" &&
        ownerRows(catalog[project.id])?.coverage.kind === "complete",
    );
  const hasMore = projects.some((project) => ownerRows(catalog[project.id])?.hasMore);
  const listed: Data[] = [];
  let projectedHasMore = false;
  for (const owner of projects) {
    const byId = new Map<string, Data>(
      rows.filter((row) => row.projectId === owner.id).map((row) => [row.id, row]),
    );
    const ownerSettled =
      catalog[owner.id]?.status === "ready" &&
      ["complete", "empty", "snapshot"].includes(ownerRows(catalog[owner.id])?.coverage.kind ?? "");
    for (const live of Object.values<Data>(owner.state?.tasks ?? {})) {
      if (live.mode !== "scheduled") continue;
      const previous = byId.get(live.id);
      // 目录尚未读完时先展示项目内存里已有的实时定时任务，避免首帧空白；目录落定后再以目录边界为准。
      if (ownerSettled && !previous && !ownerRows(catalog[owner.id])?.hasMore) continue;
      if (
        previous &&
        (owner.state?.connected === false || ownerRows(catalog[owner.id])?.source === "live") &&
        (live.revision < previous.revision ||
          (live.channelSequence ?? 0) < (previous.channelSequence ?? 0))
      )
        continue;
      byId.set(live.id, {
        ...live,
        projectId: owner.id,
        projectName: previous?.projectName ?? projectLabel(owner),
        scope: owner.projectless ? "independent" : "project",
      });
    }
    const ordered = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const limit = Math.min(1024, 30 * pages);
    projectedHasMore ||= ordered.length > limit;
    listed.push(
      ...ordered
        .filter(activeScheduledTask)
        .filter((row, index) => index < limit || taskKey(row) === selected),
    );
  }
  const moreAvailable = hasMore || projectedHasMore;
  const listedTask: Data | undefined = listed.find((t) => taskKey(t) === selected);
  return {
    listed,
    listedTask,
    catalogSupported,
    failedProjects,
    loading,
    initialLoading,
    fresh,
    moreAvailable,
  };
}
