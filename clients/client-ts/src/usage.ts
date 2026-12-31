import type {
  WorkbenchManagedContextPartKind as ContextPartKind,
  WorkbenchManagedGenerationStats as GenerationStats,
  WorkbenchManagedModelUsage,
} from "../generated/host-protocol";

export type { ContextPartKind, GenerationStats };
type ModelUsage = Required<WorkbenchManagedModelUsage>;
type ContextPart = {
  kind: ContextPartKind;
  name: string;
  estimatedTokens: number;
  children?: ContextPart[];
};

export type ContextBasis = {
  provider: string;
  model: string;
  configurationRevision: number;
  defaultModelRevision: string | null;
  turnId: string | null;
};
export type ContextBudget = {
  windowTokens: number;
  outputReserveTokens: number;
  inputLimitTokens: number;
  windowSource: "account" | "provider" | "user" | "modelDefault" | "fallback" | "model";
  reportedWindowTokens?: number;
  reportedWindowSource?: "account" | "provider";
  userBudgetTokens?: number;
};
export type ContextUsage =
  | {
      kind: "ready";
      basis: ContextBasis;
      budget: ContextBudget;
      scope: { kind: "assembledRequest"; sequence: number } | { kind: "recordedHistory" };
      estimate: { tokens: number; parts: ContextPart[] };
    }
  | {
      kind: "unavailable";
      basis: ContextBasis;
      budget: ContextBudget | null;
      reason: "awaitingRequest" | "modelUnavailable" | "instructionBasisChanged";
    };
export type SessionUsage = {
  usage: ModelUsage | null;
  generation: GenerationStats;
  knownTurns: number;
  unknownTurns: number;
  partialTurns: number;
  scope: "ownTurns";
};
export type ContextUsageResponse = {
  threadId: string;
  contextUsage: ContextUsage;
  sessionUsage: SessionUsage;
};
