import { preDispatchError } from "./hostRpcError";

// 小写十六进制 UUID 校验（仅用于幂等 commandId/requestId 预检，业务载荷校验完全交由 Host 权威裁决）。
export const LOWERCASE_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function requireNonEmptyId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw preDispatchError(`Invalid ${field}`);
  }
  return value;
}

export function requireLowerUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !LOWERCASE_UUID_PATTERN.test(value)) {
    throw preDispatchError(`Invalid ${field}`);
  }
  return value;
}
