import { preDispatchError } from "../host-errors/transport.ts";

// 小写十六进制 UUID 校验（仅用于幂等 commandId/requestId 预检，业务载荷校验完全交由 Host 权威裁决）。
export const LOWERCASE_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isNonEmptyClientId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function requireNonEmptyId(value: unknown, field: string): string {
  if (!isNonEmptyClientId(value)) throw preDispatchError(`Invalid ${field}`);
  return value;
}

export function requireLowerUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !LOWERCASE_UUID_PATTERN.test(value))
    throw preDispatchError(`Invalid ${field}`);
  return value;
}

// 只忽略未声明的字段；null、非字符串和互相冲突的 ID 都必须交由调用方拒绝。
export function declaredCommandIds(raw: Record<string, unknown>, receipt?: Record<string, unknown>) {
  return [raw.commandId, raw.requestId, receipt?.commandId, receipt?.requestId]
    .filter((value) => value !== undefined);
}
