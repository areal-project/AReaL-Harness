import type { JsonValue } from "../../../../gui/packages/client/generated/host-protocol";
import { endpoint, requireValue, record, safeObject, text } from "./session";
export function mcpName(name: string) {
  requireValue(
    /^[a-zA-Z0-9_-]{1,32}$/.test(name) && !["__proto__", "constructor", "prototype"].includes(name),
    "Invalid MCP server name",
  );
}
const env = (v: unknown) =>
  requireValue(
    typeof v === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v),
    "Expected environment variable name",
  );
export type McpForm = {
  command?: string;
  args?: string[];
  cwd?: string;
  env_vars?: (string | { name: string; source?: "local" })[];
  url?: string;
  bearer_token_env_var?: string;
  startup_timeout_ms?: number;
  tool_timeout_sec?: number;
  [key: string]: JsonValue | undefined;
};
export function mcpConfig(value: unknown) {
  const s: unknown = typeof value === "string" ? JSON.parse(value) : value;
  requireValue(record(s), "Expected an MCP object");
  safeObject(s);
  const http = "url" in s;
  const keys = [
    "type",
    "startup_timeout_ms",
    "startup_timeout_sec",
    "tool_timeout_sec",
    "enabled",
    "required",
    "enabled_tools",
    "disabled_tools",
    "default_tools_approval_mode",
    "tools",
    ...(http
      ? ["url", "bearer_token_env_var", "env_http_headers", "oauth", "auth"]
      : ["command", "args", "cwd", "env_vars"]),
  ];
  requireValue(
    Object.keys(s).every((k) => keys.includes(k)),
    "Unexpected MCP field or inline credential",
  );
  if ("type" in s)
    requireValue(
      http
        ? ["http", "streamable-http", "streamable_http"].includes(String(s.type))
        : s.type === "stdio",
    );
  if (http) {
    endpoint(s.url);
    if ("oauth" in s) {
      const oauth = s.oauth;
      requireValue(record(oauth));
      for (const [key, v] of Object.entries(oauth)) {
        if (key === "scopes") {
          requireValue(Array.isArray(v));
          v.forEach(text);
        } else if (key === "callback_port" || key === "callbackPort")
          requireValue(typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 65535);
        else {
          requireValue(
            [
              "client_id",
              "clientId",
              "callback_url",
              "callbackUrl",
              "client_metadata_url",
            ].includes(key),
            "Unsupported OAuth field",
          );
          text(v);
        }
      }
    }
    if ("bearer_token_env_var" in s) env(s.bearer_token_env_var);
    if ("env_http_headers" in s) {
      requireValue(record(s.env_http_headers));
      Object.values(s.env_http_headers).forEach(env);
    }
    if ("auth" in s) requireValue(s.auth === "oauth");
  } else {
    text(s.command);
    if ("cwd" in s) text(s.cwd);
    if ("args" in s)
      requireValue(
        Array.isArray(s.args) &&
          s.args.length <= 256 &&
          s.args.every((a) => typeof a === "string" && !a.includes("\0")),
        "Invalid arguments",
      );
    if ("env_vars" in s) {
      requireValue(Array.isArray(s.env_vars) && s.env_vars.length <= 64);
      for (const v of s.env_vars)
        if (record(v)) {
          requireValue(
            Object.keys(v).every((k) => k === "name" || k === "source") &&
              (!("source" in v) || v.source === "local"),
          );
          env(v.name);
        } else env(v);
    }
  }
  for (const k of ["enabled", "required"]) if (k in s) requireValue(typeof s[k] === "boolean");
  for (const k of ["enabled_tools", "disabled_tools"])
    if (k in s) {
      const a = s[k];
      requireValue(Array.isArray(a));
      a.forEach(text);
    }
  requireValue(
    !("startup_timeout_sec" in s && "startup_timeout_ms" in s),
    "Duplicate startup timeout",
  );
  if ("startup_timeout_ms" in s)
    requireValue(
      Number.isSafeInteger(s.startup_timeout_ms) && Number(s.startup_timeout_ms) > 0,
      "Invalid startup timeout",
    );
  for (const k of ["startup_timeout_sec", "tool_timeout_sec"]) {
    const n = s[k];
    if (k in s)
      requireValue(
        typeof n === "number" && n >= 0.001 && n <= Number.MAX_SAFE_INTEGER / 1000,
        "Invalid timeout",
      );
  }
  return s as Record<string, JsonValue> & McpForm;
}
export function mcpJson(form: McpForm) {
  return JSON.stringify(mcpConfig(form), null, 2);
}

export function parseMcpJsonSnippet(raw: string) {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw Error("Enter valid MCP JSON.");
  }
  requireValue(record(value), "Expected an MCP object");
  let name: string | undefined;
  let server: unknown = value;
  if ("mcpServers" in value) {
    const entries = record(value.mcpServers) ? Object.entries(value.mcpServers) : [];
    requireValue(entries.length > 0, "No servers found in mcpServers.");
    requireValue(entries.length === 1, "Paste one server at a time.");
    requireValue(Object.keys(value).length === 1, "Paste only the mcpServers object.");
    [name, server] = entries[0];
    mcpName(name);
  }
  requireValue(record(server), "Expected an MCP object");
  requireValue(!("env" in server), "Remove env values. List environment variable names in env_vars instead.");
  requireValue(!("headers" in server), "Remove headers. Use bearer_token_env_var or env_http_headers for environment variable names.");
  return { name, server: mcpConfig(server) };
}
