import type { DraftComposerProps } from "../draftComposerTypes.js";
import { useMemo, useState } from "react";
import type { Data } from "../services.js";
import { usePolling } from "../lib/usePolling.js";

export type ActiveCreation = { requestId: string; text: string; worktree: boolean };

export function useWorktreeProgress(
  readAction: DraftComposerProps["readAction"],
  projectId: string,
  busy: boolean,
  activeCreation?: ActiveCreation,
) {
  const [observedCreation, setObservedCreation] = useState<Data>();
  const progressRequest = busy && activeCreation?.worktree ? activeCreation.requestId : undefined;
  const watch = useMemo(() => ({ projectId, progressRequest }), [projectId, progressRequest]);
  const [finishedWatch, setFinishedWatch] = useState<typeof watch>();
  usePolling(
    async (signal) => {
      if (!progressRequest) return;
      const record = await readAction("workspace", {
        projectId,
        operation: "worktreeRead",
        requestId: progressRequest,
        snapshotOnly: true,
      });
      if (
        signal.aborted ||
        !("requestId" in record) ||
        record.requestId !== progressRequest ||
        record.projectId !== projectId
      )
        return;
      setObservedCreation((previous) =>
        previous?.requestId === record.requestId &&
        previous?.projectId === record.projectId &&
        previous.recordRevision > (("recordRevision" in record && record.recordRevision) || 0)
          ? previous
          : record,
      );
      if (["ready", "failed", "cancelled"].includes(record.state)) setFinishedWatch(watch);
    },
    {
      enabled: !!progressRequest && finishedWatch !== watch,
      restartKey: watch,
      intervalMs: 500,
    },
  );
  const creationStatus =
    observedCreation?.requestId === activeCreation?.requestId &&
    observedCreation?.projectId === projectId
      ? observedCreation
      : undefined;
  return { creationStatus, setObservedCreation };
}
