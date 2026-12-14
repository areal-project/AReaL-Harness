import type { ImageAnnotationTarget } from "./imageAnnotations.js";
import { currentErrorText } from "./errors/currentErrorText.js";
import { useEffect, useState } from "react";
import {
  WorkspacePreparationStatus,
  type WorkspacePreparationState,
} from "./WorkspacePreparationStatus.js";
import { isProjectHibernated } from "./state/userStates.js";
import { waitForProjectCapabilities } from "./state/projectExecution.js";
import { DraftComposer } from "./DraftComposer.js";
import type { Action, Data, PlatformServices, Snapshot } from "./services.js";
import { call } from "./services.js";

const key = "areal-gui:draft:projectless:new";
export function ProjectlessDraft({
  snapshot,
  services,
  action,
  readAction,
  onOpen,
  onPanel,
  onAnnotate,
}: {
  snapshot: Snapshot;
  services: PlatformServices;
  action: Action;
  readAction: Action;
  onOpen: (pid: string, tid: string) => Promise<void>;
  onPanel: (panel: string) => void;
  onAnnotate?: (target: ImageAnnotationTarget) => void;
}) {
  const deferred = localStorage.getItem(`${key}:intent`) === "schedule";
  const [catalog, setCatalog] = useState<Data>();
  const [preparing, setPreparing] = useState(false);
  const [prepared, setPrepared] = useState<Data>();
  const [error, setError] = useState("");
  const [ownerId, setOwnerId] = useState(() => localStorage.getItem(`${key}:project`));
  // 冷启动准备失败后，复用 Host 后续发布的就绪目录；已有草稿归属时仍锁定原项目。
  const adopted = !ownerId
    ? snapshot.projects.find((p) => p.projectless && p.state?.connected)
    : undefined;
  const owner = snapshot.projects.find((p) => p.id === ownerId) ?? adopted ?? prepared;
  const ready = snapshot.connection?.state === "ready";
  const prepare = async (): Promise<Data> => {
    setPreparing(true);
    setError("");
    try {
      let requestId = localStorage.getItem(`${key}:workspace-request`);
      if (!requestId) {
        requestId = crypto.randomUUID();
        localStorage.setItem(`${key}:workspace-request`, requestId);
      }
      const result = await call(services, "projectless", { operation: "prepare", requestId });
      localStorage.setItem(`${key}:project`, result.projectId);
      setOwnerId(result.projectId);
      const project = (await services.snapshot()).projects.find((p) => p.id === result.projectId);
      if (!project?.state?.connected) throw new Error("项目外任务目录尚未准备好，请重试");
      const preparedOwner = await waitForProjectCapabilities(services, project);
      setPrepared(preparedOwner);
      return preparedOwner;
    } catch (cause) {
      setError(currentErrorText(cause));
      throw cause;
    } finally {
      setPreparing(false);
    }
  };
  useEffect(() => {
    if (adopted?.id && error) setError("");
  }, [adopted?.id, error]);
  useEffect(() => {
    if (ownerId && ready && !owner?.state?.connected)
      void readAction("connect", { projectId: ownerId }).catch(() => {});
  }, [ownerId, ready]);
  useEffect(() => {
    if (!ready || ownerId || deferred) return;
    let active = true;
    // 首次进入无项目态时后台可能仍在冷启，静默申请目录并交由 connect effect 拉起，避免误报“连接暂不可用”。
    void (async () => {
      try {
        let requestId = localStorage.getItem(`${key}:workspace-request`);
        if (!requestId) {
          requestId = crypto.randomUUID();
          localStorage.setItem(`${key}:workspace-request`, requestId);
        }
        const result = await call(services, "projectless", { operation: "prepare", requestId });
        if (!active) return;
        localStorage.setItem(`${key}:project`, result.projectId);
        setOwnerId(result.projectId);
        const project = (await services.snapshot()).projects.find((p) => p.id === result.projectId);
        if (active && project?.state?.connected) setPrepared(project);
      } catch (cause) {
        // 自动准备本身被 Host 拒绝时必须进入 unavailable 并暴露重试入口；准备成功但尚未连接仍静默交由 connect effect 拉起。
        if (active) setError(currentErrorText(cause));
      }
    })();
    return () => {
      active = false;
    };
  }, [ready, ownerId]);
  useEffect(() => {
    if (!ready || !deferred || ownerId) return;
    let active = true;
    void call(services, "projectless", { operation: "catalog" })
      .then((result) => {
        if (active) setCatalog(result);
      })
      .catch((cause) => {
        if (active) setError(currentErrorText(cause));
      });
    return () => {
      active = false;
    };
  }, [ready, deferred, ownerId, services]);
  const draftOwner = owner ?? {
    id: "projectless",
    root: "",
    profiles: [],
    models: catalog?.models ?? [],
    lastAcceptedModel: catalog?.lastAcceptedModel,
    pending: [],
    state: { connected: false },
    outcomes: {},
  };
  const ownerHibernated = owner ? isProjectHibernated(owner) : false;
  const ownerSuppressed = owner?.scheduling?.suppressed === true;
  const ownerUnavailable =
    ownerSuppressed ||
    Boolean(error || owner?.error || owner?.state?.error) ||
    owner?.state?.hostState === "unavailable";
  const ownerSchedulingPaused =
    owner?.state?.hostState === "ready" &&
    ownerSuppressed &&
    !(error || owner?.error || owner?.state?.error);
  const preparation: WorkspacePreparationState =
    ready && owner?.state?.connected && !ownerSuppressed
      ? { kind: "ready" }
      : deferred && catalog && !preparing && !error
        ? { kind: "ready" }
        : ready && ownerUnavailable
          ? { kind: "unavailable", detail: error || owner?.error || owner?.state?.error || "" }
          : ownerHibernated
            ? { kind: "ready" }
            : { kind: "preparing" };
  const retry = async () => {
    setError("");
    try {
      if (ownerId)
        await action("connect", {
          projectId: ownerId,
          ...(ownerSuppressed ? { resumeScheduling: true } : {}),
        });
      else if (deferred) setCatalog(await call(services, "projectless", { operation: "catalog" }));
      else await prepare();
    } catch (cause) {
      setError(currentErrorText(cause));
    }
  };
  return (
    <>
      <DraftComposer
        onAnnotate={onAnnotate}
        project={draftOwner}
        backendReady={ready}
        modelCatalogReady={deferred && !!catalog}
        preparationStatus={
          <WorkspacePreparationStatus
            state={preparation}
            scope={
              ownerId ? (ownerSchedulingPaused ? "schedulingPaused" : "connection") : "workspace"
            }
            onRetry={preparation.kind === "unavailable" ? retry : undefined}
          />
        }
        draftKey={key}
        prepareProject={prepare}
        action={action}
        readAction={readAction}
        onPanel={onPanel}
        onOpen={async (pid, tid) => {
          localStorage.removeItem(`${key}:intent`);
          localStorage.removeItem(`${key}:project`);
          localStorage.removeItem(`${key}:workspace-request`);
          await onOpen(pid, tid);
        }}
      />
    </>
  );
}
