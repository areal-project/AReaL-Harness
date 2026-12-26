import { tr } from "../shared/i18n";
import type { WorkbenchHost } from "./contracts";

export async function restartConnectedHost(
  host: WorkbenchHost,
  disposed: () => boolean,
  setBusy: (value: boolean) => void,
  diagnose: (message: string, detail?: StopDiagnostic) => void,
) {
  const original = host.connectionIdentity?.();
  if (!original || !host.restartHostWhenIdle || !host.authority?.()?.capabilities.canRestartHostWhenIdle) return;
  setBusy(true);
  let result: string;
  try {
    result = await host.restartHostWhenIdle();
  } catch {
    result = "unconfirmed";
  }
  if (disposed()) return;
  const current = host.connectionIdentity?.();
  if (original.connectionId !== current?.connectionId || original.generation !== current.generation) return;
  setBusy(false);
  if (result === "detached") diagnose(host.authority?.()?.capabilities.diagnostic ?? "");
  else if (result !== "completed") {
    const detail = restartDiagnostic(result);
    diagnose(restartMessage(detail), detail);
  }
}

export type StopDiagnostic = {
  // 过渡：到 0.2.0 删。清理旧版停机诊断映射。
  category: "activeWork" | "unresolvedStartup" | "missingCleanupProof" | "globalStopPending" | "legacyUnknown";
  blockerRequestId?: string;
  stopId?: string;
  projectId?: string;
  projectLabel?: string;
  generation?: string;
  method?: string;
  phase?: string;
  missingProofCategory?: string;
};

export function restartDiagnostic(result: string): StopDiagnostic {
  if (result === "activeWork") return { category: "activeWork" };
  if (result === "staleUnsettledOperation") return { category: "unresolvedStartup" };
  if (result === "unconfirmed" || result === "unsettledOperation") return { category: "globalStopPending" };
  try {
    const value = JSON.parse(result);
    // 过渡：到 0.2.0 删。清理旧版停机诊断映射。
    if (["activeWork", "unresolvedStartup", "missingCleanupProof", "globalStopPending", "legacyUnknown"].includes(value?.category)) {
      const detail: StopDiagnostic = { category: value.category };
      for (const key of ["blockerRequestId", "stopId", "projectId", "projectLabel", "generation", "method", "phase", "missingProofCategory"] as const) {
        if (typeof value[key] === "string") detail[key] = value[key];
      }
      return detail;
    }
  } catch { /* 旧版原生桥可能只返回状态字符串。 */ }
  // 过渡：到 0.2.0 删。清理旧版停机诊断映射。
  return { category: "legacyUnknown" };
}

export function restartMessage(detail: StopDiagnostic) {
  switch (detail.category) {
    case "activeWork": return tr("Work is active. Finish it, then retry.");
    case "unresolvedStartup": return tr("Earlier project startup unresolved. Check its service.");
    case "missingCleanupProof": return tr("Cleanup unconfirmed. Check the service receipt.");
    case "globalStopPending": return tr("Host stop unresolved. Check the original receipt.");
    // 过渡：到 0.2.0 删。清理旧版停机诊断映射。
    case "legacyUnknown": return tr("Restart declined. Check the Host stop receipt.");
  }
}
