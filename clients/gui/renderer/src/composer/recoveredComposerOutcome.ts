import { recoveredComposerOutcome as recover } from "@areal/client-ts/composer-session";
import { safeReadString } from "../resilience/safeStorage.js";
import type { Data } from "../services.js";

export function recoveredComposerOutcome(
  key: string,
  project: Data,
  requestId: string,
  threadId: string,
) {
  return recover(safeReadString(`${key}:pending-operation`), project, requestId, threadId);
}
