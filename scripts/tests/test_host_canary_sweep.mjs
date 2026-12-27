import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { scan, secrets } from "../host-canary-sweep.mjs";

const token = secrets.AUTHORIZATION;
const bare = "areal-canary+token/42=";
const encoded = encodeURIComponent(token);
assert.notEqual(encoded, token);

for (const [label, payload] of Object.entries({
  raw: "stderr: " + secrets.SWEEP_PROVIDER_KEY,
  nested: { result: [{ content: JSON.stringify({ token: secrets.SWEEP_MCP_TOKEN }) }] },
  url: { error: { message: "bad " + encoded } },
  base64: Buffer.from(token).toString("base64"),
  bare,
  bareUrl: encodeURIComponent(bare),
  bareBase64: Buffer.from(bare).toString("base64"),
  form: "Bearer+areal-canary%2Btoken%2F42%3D",
  folded: token.toLowerCase(),
  foldedUrl: encoded.toUpperCase(),
  foldedKey: secrets.SWEEP_PROVIDER_KEY.toUpperCase(),
  key: { [token]: "hidden" },
})) {
  test("rejects " + label + " leaks without echoing the value", () => {
    assert.throws(() => scan(payload), { message: "canary leak" });
  });
}

test("allows references and redacted fields", () => {
  scan({ api_key_env: "SWEEP_PROVIDER_KEY", bearer_token_env_var: "SWEEP_MCP_TOKEN" });
  scan("Authorization: [redacted]");
  scan(Buffer.from(token).toString("base64").toLowerCase());
  scan(Buffer.from(bare).toString("base64url").toUpperCase());
});

test("pre-review emits clean JSON and only routes sweep changes", () => {
  for (const path of [
    "scripts/host-canary-sweep.mjs",
    "scripts/tests/test_host_canary_sweep.mjs",
    "README.md",
  ]) {
    const args = ["--no-print-directory", "pre-review", "ARGS=--plan --files " + path];
    const { steps } = JSON.parse(
      execFileSync("make", args, { cwd: new URL("../../", import.meta.url) }),
    );
    const commands = steps
      .filter((step) => step.id === "host-canary-sweep-test")
      .map((step) => step.cmd);
    assert.deepEqual(commands, path === "README.md" ? [] : [["make", "host-canary-sweep-test"]]);
  }
});
