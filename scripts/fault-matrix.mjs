import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const engine = [
  "a1_global_only",
  "a2_peer_disable",
  "a2_draining_server_cannot_revive_after_peer_toggle",
  "b_git_overlap",
  "c_corrupt_state",
  "mid_turn_tool_fences_before_teardown",
  "mid_turn_resource_fences_changed_configuration",
].map((name) => "desktop::plugin_mcp::isolation_tests::" + name);
const host = [
  "db_before_cutover",
  "db_after_cutover",
  "bot_http_loader",
  "combined",
  "malformed_config",
].map((name) => "server::loopback::tests::domain_isolation_tests::" + name);
host.push("server::vault_liveness_tests::live_chat_and_side_under_contention");

const [, , archive, file] = process.argv;
const env = {
  ...process.env,
  AREAL_TEST_BIN_DIR: resolve("target/debug"),
  NO_PROXY: "127.0.0.1,localhost",
};
function run(command, args) {
  const { status, stdout, stderr } = spawnSync(command, args, {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  assert.equal(status, 0, command);
  return [stdout, stderr].join(" ");
}
function check(name, cases) {
  if (archive && archive !== name) return;
  const crate = "areal-" + name;
  const args = archive
    ? [
        "nextest",
        "run",
        "--archive-file",
        file,
        "--workspace-remap",
        ".",
        "--retries",
        "0",
        "--status-level",
        "pass",
        "--color",
        "never",
        "-E",
        "package(" + crate + ") & kind(lib)",
      ]
    : ["test", "--locked", "-p", crate, "--lib"];
  const output = run("cargo", [...args, "--", "--include-ignored", "--exact", ...cases]);
  const passed = output
    .split("\n")
    .flatMap(
      (line) => line.match(archive ? /^\s*PASS\s+.*\s(\S+)$/ : /^test (\S+) \.\.\. ok$/)?.[1] ?? [],
    );
  assert.deepEqual(passed.sort(), [...cases].sort(), crate + " fault matrix");
}
assert(!archive || (["engine", "host"].includes(archive) && file));
check("engine", engine);
check("host", host);
if (archive !== "engine") {
  for (const fault of ["trajectory", "host"]) {
    const output = run(process.execPath, ["scripts/fault-process.mjs", fault]);
    assert(output.split("\n").includes("PASS " + fault));
  }
}
