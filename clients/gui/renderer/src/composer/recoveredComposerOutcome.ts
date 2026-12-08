import { recoveredOutcome, type RecoveryOperation } from "../recoveryPresentation.js";
import { safeReadString } from "../resilience/safeStorage.js";
import type { Data } from "../services.js";

export function recoveredComposerOutcome(
  key: string,
  project: Data,
  requestId: string,
  threadId: string,
) {
  let operation: RecoveryOperation | undefined;
  try {
    operation = JSON.parse(safeReadString(`${key}:pending-operation`) ?? "null") ?? undefined;
  } catch {}
  operation ??= project.outcomes?.[requestId]?.operation;
  return recoveredOutcome(project, requestId, threadId, operation);
}
