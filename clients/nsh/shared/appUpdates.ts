export type UpdateState = {
  phase: "idle" | "unavailable" | "checking" | "current" | "available" | "manual" |
    "checkFailed" | "downloading" | "blocked" | "restarting" | "installFailed";
  beta?: boolean;
  version?: string;
};

export type AppUpdates = {
  state(): UpdateState;
  enabled(beta: boolean): boolean;
  busy(): boolean;
  check(beta: boolean): Promise<void>;
  install(beta: boolean): Promise<void>;
};
