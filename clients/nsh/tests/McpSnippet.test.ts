import { expect, test } from "nsh/test";
import { parseMcpJsonSnippet } from "../features/settings/crud/mcp";

const snippet = (server: unknown) => JSON.stringify({ mcpServers: { docs: server } });

test("MCP snippets extract one name and validate stdio, HTTP and plain configs", () => {
  for (const server of [
    { command: "npx", args: ["-y", "server"], env_vars: ["TOKEN"] },
    { url: "https://example.com/mcp", bearer_token_env_var: "TOKEN" },
  ]) {
    expect(parseMcpJsonSnippet(snippet(server))).toEqual({ name: "docs", server });
    expect(parseMcpJsonSnippet(JSON.stringify(server)).server).toEqual(server);
  }
});

test("MCP snippets reject malformed, ambiguous and unsafe input", () => {
  for (const input of [
    "", "{", "null", "{}", '{"mcpServers":[]}', '{"mcpServers":{}}',
    '{"mcpServers":{"a":{"command":"a"},"b":{"command":"b"}}}',
    '{"mcpServers":{"bad/name":{"command":"a"}}}',
    '{"mcpServers":{"__proto__":{"command":"a"}}}',
    snippet(null), snippet({}), snippet({ url: "https://example.com", command: "node" }),
    snippet({ command: "node", env_vars: ["TOKEN=inline"] }),
    snippet({ url: "https://example.com", bearer_token_env_var: "Bearer inline" }),
  ]) {
    expect(() => parseMcpJsonSnippet(input)).toThrow();
  }
});

test("MCP snippets never return or echo inline secrets and explain environment references", () => {
  for (const [server, reference] of [
    [{ command: "node", env: { TOKEN: "private-value" } }, "env_vars"],
    [{ url: "https://example.com", headers: { Authorization: "Bearer private-value" } }, "bearer_token_env_var"],
  ] as const) {
    let message = "";
    try { parseMcpJsonSnippet(snippet(server)); } catch (error) { message = String(error); }
    expect(message.includes(reference)).toBe(true);
    expect(message.includes("private-value")).toBe(false);
  }
});
