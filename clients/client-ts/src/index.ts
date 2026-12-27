// 供 GUI（@areal/client-ts）与 NSH（相对路径源码导入）共享的纯 TS 哨兵入口。
export const CLIENT_TS_LAYER = "client-ts" as const;
export const CLIENT_TS_VERSION = 1 as const;

export type ClientTsLayer = typeof CLIENT_TS_LAYER;

export function isNonEmptyClientId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
