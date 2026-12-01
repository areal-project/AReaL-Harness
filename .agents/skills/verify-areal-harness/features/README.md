# AReaL-Harness verification map

This directory is the maintained source for verifying the user-facing behavior of AReaL-Harness. Read this index before driving the app, then follow the matching feature file as the recipe.

## Baseline preconditions

- Build receipts for Core/Runtime and Renderer match the current checkout (`make build` and `make gui-build` if inputs changed).
- Launch an isolated instance with `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs launch --name <runId> --evidence /tmp/areal-verify-evidence-<runId>`.
- The disposable scratch directory `/tmp/areal-v-<runId>/` contains the seeded Git workspace `demo/` (`README.md`, `src/math.ts`), `config.toml` configured with local deterministic models `fixture` and `fixture-alt`, and `session.json`.
- Run `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs doctor --session /tmp/areal-v-<runId>/session.json` and require `"passed": true` with the expected `origin`, `hostId`, and `generation`.
- Never drive a Host instance that was not started by the current verification run, and never touch `~/.areal` or `~/Library/Application Support/AReaL Harness GUI`.

## Driving conventions

- Start every recipe from the baseline state unless its `Preconditions:` say otherwise.
- Prefer ARIA roles, accessible labels, and `data-testid` attributes over pixel coordinates or DOM index order.
- Treat every command as literal. Always wrap helper invocations with `.agents/scripts/with-ci-env.sh`.
- Drive browser actions against `<origin>` from `session.json` using `preview_*` tools (when interactive browser tools are available) or Playwright (`playwright-core` from `clients/gui/app/package.json`).
- Drive CLI actions through `verify-env.mjs cli --session <sessionFile> -- <areal-args...>`.
- Verify authoritative state through `verify-env.mjs core-thread` (Core `thread/read`) and `verify-env.mjs model-log` alongside UI observations.
- Run `verify-env.mjs cleanup --session <sessionFile>` after every run (pass or fail). Cleanup deletes `/tmp/areal-v-<runId>/` and preserves `/tmp/areal-verify-evidence-<runId>/`.

## Proof and skip reporting

- Capture both the user action and the resulting state, not only the final screen.
- UI proof includes an ARIA snapshot and a screenshot showing the Workbench state and active identities.
- CLI proof includes the exact command, stdout, stderr, and exit code.
- Mutation proof includes a second authoritative view: Core `thread/read` (`core-thread`), `areal service list --json`, `model-log`, or persisted files on disk.
- Record the feature ID and entry point used alongside every artifact in `<evidenceDir>`.
- If a precondition is missing or an entry point cannot be reached, report a failure with the attempted command and the unmet precondition, and document it in that feature's `Gotchas`. Never weaken a journey to make it pass.
- Do not report a skipped entry point (such as Electron desktop, Mobile Remote, or real model provider) as verified through a different path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with verify-env` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command or stable handle and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [Conversation, approvals, and queuing](./conversation-chat.md) covers opening a project, drafting and sending turns, tool permission approvals, queuing while busy, mid-thread model switching, cancel and continue, reload persistence, and archive confirmation.
- [Side chat and inline review](./side-chat.md) covers opening an independent Side Chat via `/side`, generating a file change, attaching structured review comments, and confirming persistence across pane remount.
- [Settings and model configuration](./model-settings.md) covers opening the Settings modal, inspecting Model Settings and Appearance controls, testing provider configuration, and verifying CLI `areal config`.
- [Worktrees and scheduled tasks](./worktree-and-schedules.md) covers creating Git Worktree conversations and managing Scheduled Tasks from both the Workbench UI and the `areal worktree` / `areal tasks` CLI.
- [CLI and shared Host control plane](./cli-and-host.md) covers Host status, browser device pairing/revocation, non-interactive `areal exec`, service inventory, and clean receipt-verified Host teardown.
