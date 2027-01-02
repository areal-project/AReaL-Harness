// 供 GUI（@areal/client-ts）与 NSH（相对路径源码导入）共享的纯 TS 入口。
export const CLIENT_TS_LAYER = "client-ts" as const;
export const CLIENT_TS_VERSION = 1 as const;

export type ClientTsLayer = typeof CLIENT_TS_LAYER;

export * from "./command-identity/index.ts";
export * from "./host-errors/index.ts";
export * from "./side-chat-session/index.ts";
export * from "./model-catalog/index.ts";
export * from "./provider-helpers/index.ts";
export * from "./history-projection/index.ts";
export * from "./model-selection/index.ts";
export * from "./composer-session/index.ts";
export * from "./task-center-filter/index.ts";
export * from "./schedules/index.ts";
export * from "./browser/command-ack.ts";
export * from "./trajectory/entries.ts";
export * from "./trajectory/helpers.ts";
export * from "./trajectory/inspection.ts";
export * from "./trajectory/ledger-model.ts";
export * from "./testing/deterministicSim.ts";
