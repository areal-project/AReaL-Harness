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
        if (
          owner.scheduling?.suppressed ||
          owner.core?.serviceGeneration !== initial.core?.serviceGeneration
        ) {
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
