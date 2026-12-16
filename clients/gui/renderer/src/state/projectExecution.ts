import { scheduleDelayedTask } from "../lib/scheduleIdle.js";
import type { Data, PlatformServices, Snapshot } from "../services.js";
import { projectUserState } from "./userStates.js";

// 项目连接和 project.models 分开发布。先订阅再读快照，覆盖首次读取与订阅间的更新。
export async function waitForProjectCapabilities(
  services: Pick<PlatformServices, "snapshot" | "onState">,
  initial: Data,
) {
  if (initial.core?.features != null || typeof services.onState !== "function") return initial;
  let unsubscribe: (() => void) | undefined;
  let cancelTimeout: (() => void) | undefined;
  try {
    return await new Promise<Data>((resolve) => {
      const observe = (snapshot: Snapshot) => {
        const owner = snapshot.projects.find((project) => project.id === initial.id);
        if (!owner) return;
        if (owner.core?.serviceGeneration !== initial.core?.serviceGeneration) {
          resolve(initial);
          return;
        }
        if (projectUserState(owner).canAct && owner.core?.features != null) resolve(owner);
      };
      // 超时或换代时保留缺少能力的原快照，由创建前校验阻止发送。
      cancelTimeout = scheduleDelayedTask(() => resolve(initial), 3000);
      unsubscribe = services.onState(observe);
      void services.snapshot().then(observe, () => resolve(initial));
    });
  } finally {
    cancelTimeout?.();
    unsubscribe?.();
  }
}

// 主会话和保留的侧聊按同一个工作树投影连接能力和唤醒状态。
export function projectForExecution(project: Data, execution: Data | undefined) {
  return execution?.executionRoot || execution?.worktree?.directory
    ? {
        ...project,
        logicalRoot: project.root,
        root: execution.executionRoot ?? execution.worktree.directory,
        core: { ...project.core, ...execution.executionCore },
        scheduling:
          typeof execution.executionSchedulingSuppressed === "boolean"
            ? { ...project.scheduling, suppressed: execution.executionSchedulingSuppressed }
            : project.scheduling,
        state: {
          ...project.state,
          connected: execution.executionConnected ?? project.state?.connected,
          hostState: execution.executionHostState ?? project.state?.hostState,
        },
        error: execution.executionError ?? project.error,
      }
    : project;
}

export function projectExecutionBlocked(
  lifecycle: Snapshot["lifecycle"],
  projectId: string,
): boolean {
  return (
    lifecycle?.operations.some(
      (operation) =>
        operation.phase !== "completed" &&
        operation.phase !== "blocked" &&
        operation.targets.some(
          (target) =>
            target.projectId === projectId &&
            target.phase !== "completed" &&
            target.phase !== "blocked",
        ),
    ) ?? false
  );
}
