import { restartDiagnostic, restartMessage, type StopDiagnostic } from "../shared/stopDiagnostic";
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
