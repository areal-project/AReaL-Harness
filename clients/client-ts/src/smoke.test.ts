import { CLIENT_TS_LAYER, CLIENT_TS_VERSION, isNonEmptyClientId } from "./index.ts";

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

assertEqual(CLIENT_TS_LAYER, "client-ts", "layer sentinel");
assertEqual(CLIENT_TS_VERSION, 1, "version sentinel");
assertEqual(isNonEmptyClientId("req-1"), true, "non-empty id");
assertEqual(isNonEmptyClientId("   "), false, "whitespace id");
assertEqual(isNonEmptyClientId(null), false, "null id");
