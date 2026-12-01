# CLI and shared Host control plane

The CLI and shared Host control plane let a user inspect Host health, manage browser device approvals and revocations, execute non-interactive agent turns via `areal exec`, inspect running project Core services via `areal service list`, and stop the Host cleanly with verifiable stop receipts.

## Sub-features

- `host-status-web` reports running Host identity (`hostId`, `generation`, `pid`) and publishes the loopback Web endpoint (`areal web --json`).
- `host-web-auth` lists approved browser devices (`areal host web devices`), approves pending device requests (`areal host web approve`), and revokes devices (`areal host web revoke`).
- `cli-exec-json` executes a real non-interactive prompt via `areal exec --output-format json` against the isolated Core/Runtime and returns structured JSON output.
- `service-inventory` lists active/stopped project Core services via `areal service list --json` and confirms clean exit after `verify-env.mjs cleanup`.

## How to get to it (user POV)

- Run `areal host status --json`, `areal host list --json`, and `areal web --json` in a terminal.
- Run `areal host web approve <requestId> --scope observe,submit,approve,manage`, `areal host web devices`, and `areal host web revoke <deviceId>` to manage browser access.
- Run `areal exec --output-format json --workspace <dir> <prompt>` for scripted non-interactive turns.
- Run `areal service list --json` and `areal host stop --cancel --json` to inspect and tear down local services.

## Driving it with verify-env

Preconditions:

- Isolated instance launched via `verify-env.mjs launch --mode host --name <runId> --evidence <evidenceDir>` (or default `--mode desktop`).
- `verify-env.mjs doctor --session <sessionFile>` reports `"passed": true`.

- **Check Host status and Web endpoint.** Run `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs cli --session <sessionFile> -- host status --json` and `... -- web --json`. Both exit `0`; `hostId`, `generation`, and `origin` match `session.json`.
- **Inspect browser devices.** Run `... cli --session <sessionFile> -- host web devices`. Exit code is `0` and stdout is a JSON array (initially `[]`, and includes the approved device after `approve-web`).
- **Run non-interactive `areal exec`.** Run `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs cli --session <sessionFile> -- exec --output-format json --no-session-name --workspace <projectDir> "[direct] verify cli exec"`. Exit code is `0`, stdout is valid JSON containing `"VERIFIED_DIRECT_OK:fixture"` and a real session/thread ID.
- **Verify outbound model request and service inventory.** Run `verify-env.mjs model-log --session <sessionFile>` and confirm the `[direct] verify cli exec` request hit model `fixture`. Run `... cli --session <sessionFile> -- service list --json` and confirm exit code `0` with structured service records belonging strictly to `<scratch>`.
- **Verify receipt-backed teardown.** Run `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs cleanup --session <sessionFile>`. Exit code is `0`, `cleanup.json` shows `hostAlive: false`, `modelAlive: false`, `remainingServices: []`, `scratchRemoved: true`, and `evidencePreserved: true`.
- **Proof.** Persist stdout/stderr and exit codes for `host status`, `web --json`, `exec --output-format json`, `service list --json`, `model-log`, plus `doctor-status.json`, `host-stop.json`, and `cleanup.json` inside `<evidenceDir>`, and confirm all files survive after `cleanup`.

## Gotchas

- Never run bare `target/debug/areal` without the isolated env (via `verify-env.mjs cli`); doing so connects to or modifies the user's real Host under `~/.areal`.
- Running `areal web` without `--json` invokes `/usr/bin/open` (macOS) or `xdg-open` (Linux) and opens the system browser; always pass `--json` in automated verification.
- On macOS, if `TMPDIR` is longer than ~60 characters, Unix domain sockets under the service home can exceed `SUN_LEN` (104 bytes). Always run through `.agents/scripts/with-ci-env.sh` and `verify-env.mjs`, which pin short `/tmp/areal-v-*` paths.
- Never assume `areal host stop` succeeded if the connection dropped; always inspect `host-stop.json` and query `areal host operation <original-requestId> --json` without issuing a second stop request.
