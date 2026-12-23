[中文](README.md) | **English**

# Development

Read the [architecture](../design/architecture.en.md), [repository instructions](../../AGENTS.md) and [agent improvement goals and method](agent-improvement.en.md) first. Run commands from the repository root.

The [T3 Code quality design](t3code-quality-design.en.md) describes implemented protocol replay, controlled ordering, projection consistency, local checks, and GUI derivation caching with their acceptance boundaries. See the [testing guide](testing.en.md) for commands.

## Concurrent changes and final acceptance

Before editing, check `git status --short`, the current branch, and ownership of existing worktrees. If another writing task is active in the checkout, reuse this task's isolated worktree or create a `codex/` worktree from an explicit committed base. The owning task must commit or explicitly hand off uncommitted changes; a momentarily clean checkout does not establish that no writer is active.

Establish isolation before editing versions, preparing a PR, or dispatching writers. A new branch is not a new working directory: independent concurrent writing tasks use separate worktrees. Subtasks within one task may share its directory when they own non-overlapping files and the parent coordinates commits and builds. Every assignment specifies the absolute directory, baseline commit and file ownership; writers check `git rev-parse --show-toplevel` and the branch before editing. Read-only reviews also identify their worktree and revision.

Use Git's existing entry points rather than another task registry:

```sh
git worktree list --porcelain
git worktree add -b codex/task-name /absolute/task-worktree <committed-base>
git -C /absolute/task-worktree status --short
git -C /absolute/task-worktree rev-parse --show-toplevel HEAD
```

All subsequent edits, builds and commits use that worktree as cwd. Unexpected changes still require stopping to establish ownership; isolation does not replace that protection. Existing dirty files in the shared checkout need not be stashed or moved.

Build in the selected worktree before final acceptance. Keep the instance's sources, dependencies, and output fixed until it exits; use another worktree for further development or builds. Browser acceptance should consume private static artifacts. Measurements that require Vite development mode run serially in an isolated, frozen worktree so type generation or builds cannot trigger HMR. See [verification artifacts and startup diagnostics](testing.en.md#local-verification-artifacts-and-startup-diagnostics) for commands and evidence.

## PR head identity

After obtaining push and PR creation authorization, finish pushing the source branch and run this command from the clean task worktree. Specify both repositories and branches explicitly rather than inferring the destination from remote names:

```sh
python3 scripts/pr-create.py --repo upstream-owner/repository \
  --head-repo fork-owner/repository --branch codex/task-name --base main \
  --expected-head <full-commit-sha> --title 'fix(scope): describe the change' \
  --body-file /absolute/pr-body.md
```

The script uses `gh` to require the published SHA, local HEAD, current branch and clean checkout to agree, then checks for an open PR with the same source and base. Only then does it create and read back the PR state, `headRefOid`, source repository, source branch and base. Success emits JSON; failure exits nonzero. It never pushes, merges or automatically retries creation. Tests run through `make script-test` using temporary Git repositories and a synthetic `gh` only.

A lost creation response is UNKNOWN: first inspect open, closed and merged PRs for that source with `gh pr list --state all`. If a URL was returned but verification fails, the error preserves that URL; reconcile that PR rather than creating another. The remote can change after preflight, so failed readback does not mean nothing was created. Recheck the head after later PR updates. Merging requires separate authorization and `gh pr merge <number> --repo <owner/repository> --match-head-commit <verified-full-sha>` to constrain the actual merged head. CI and source review requirements still apply.

## Environment

| Dependency | Requirement |
|---|---|
| Rust | 1.100.0 pinned in `rust-toolchain.toml`, including rustfmt / Clippy |
| Python / uv | Python 3.11+ for development; uv installs locked tools. The macOS product requires a working `/usr/bin/python3` (Xcode Command Line Tools); Linux product startup needs no Python; standalone installation and upgrade scripts require Python 3.9+ on PATH |
| Node.js / npm | Node.js 22.19.0+ for both SDKs and formatting tools |
| Build tools | Git, Bash, GNU Make 3.81+, C/C++ compiler and CMake; Xcode Command Line Tools on macOS |
| File search | Runtime file helper embeds ripgrep search libraries; `make build/release` has no host rg dependency |
| Native execution | macOS `/usr/bin/sandbox-exec`; Linux `/usr/bin/bwrap` plus Runtime seccomp; fixed benchmarks use the [controlled Docker profile](../benchmarks/README.en.md) |

```sh
make setup
make build
make verify
```

`setup` installs locked Cargo, npm and uv dependencies. Model fixtures require no credentials. When using a proxy, append `127.0.0.1,localhost` to existing `NO_PROXY` entries and to `no_proxy` if set.

Use `target/debug/areal` consistently for development startup and service control to avoid mixing it with the installed version on PATH:

```sh
make build
./target/debug/areal service restart
./target/debug/areal
```

Binary-only changes automatically restart an idle shared service, so manual restarts are not needed after every build. For configuration conflicts, use the complete restart command in the diagnostic. Wait for background work to settle; add `--cancel` only when cancellation is intended. If switching versions frequently, use a separate external directory for development, such as `--data-dir /tmp/areal-dev-state`, on both startup and restart; it has separate history. See [local service compatibility](../api/local-service.en.md#identity-compatibility-and-history).

On macOS, `make build/release` also builds standalone Bash from SHA-256-pinned sources and patches, caching it under `~/.cache/areal-shells` (override with `AREAL_SHELLS_CACHE_DIR`) and copying it to `target/<profile>/shells`. The first build requires network access, a C compiler and Python 3.11+ with tar data-filter support. `cargo build` alone does not produce these complete Runtime assets. Tasks never download a shell or replace system programs. This separate component retains GPL-3.0-or-later licensing and complete corresponding source; the project Rust code remains Apache-2.0. See [release requirements](releasing.en.md).

`python3 scripts/tool-capacity-smoke.py --report /tmp/tool-capacity.json` submits 16 file operations to a real native Runtime after two background processes occupy all slots, and checks subscription-adapter construction/closure in restricted Node. Run `make build` and `make gui-install` first. `node scripts/permission-presets-smoke.mjs` covers approval isolation with `AGENTS.md` present and concurrent `read_file`/`search_files` within one Turn. These are deterministic mechanism regressions, not evidence of overall Agent improvement.

`scripts/managed-toolchains-smoke.py --help` lists inputs for locally installed Node/npm/pnpm. The test checks common installation layouts concurrently and actually runs `node --test`, `npm test`, `pnpm test` and nested Node children in both parent and child Scopes for NVM and mise. Version queries do not replace these execution checks. Credential reads, toolchain writes, child-Scope source writes and network access must still be denied. No dependencies are downloaded.

GUI acceptance cleanup checks reuse the product's native Core launcher and query process state asynchronously so an in-process model HTTP fixture can continue responding. Acceptance must confirm task results, tool results, and owned service exit; runner completion is not task success. Expected permission denials and deliberate termination tests require separate assertions.

## Checks

| Change | Command |
|---|---|
| Formatting | `make fmt` / `make fmt-check` |
| Static analysis | `make lint` |
| Change-scoped local checks | `make check-changed CI_BASE=<ref>`; `ARGS=--phase=push` runs push checks, `ARGS=--phase=full` runs the full plan, and `ARGS=--plan` only lists the plan; unexecuted checks are reported separately |
| Rust / SDK / scripts | `make test` / `make sdk-test` / `make script-test` |
| Regular regression | `make verify` |
| Native integration | `make verify-harness`, including regular regression |
| Unified delegation integration | `make unified-execution-smoke`: real Runtime candidate composition, delivery receipts, parent ownership, cancellation, and recovery; included in `make harness-smoke` / `make verify-native`; Linux CI runs it in the supported container with Bubblewrap user namespaces, while `make verify` remains portable |
| Child permission integration | `make delegation-permissions-smoke`: real Runtime enforced read-only, early rejection when unavailable, explicit inherited reads, and parent/child read cooperation; scripted model, no capability score; included in `make harness-smoke` |
| CI native delta | `make verify-native`, native backend and Harness integration smoke only |
| Capacity | `make capacity`, run separately |
| Documentation only | `python3 scripts/check-docs.py`; also compare commands with implementation |

The unified delegation smoke defaults to `target/debug`; set `AREAL_UNIFIED_BIN_DIR` to the complete installed bundle’s `bin` directory and `AREAL_UNIFIED_EVIDENCE_DIR` to retain full Core/Runtime stderr. Independent workers always use the native sandbox. Linux requires working Bubblewrap user/mount/PID namespaces; workers do not inherit the parent launcher’s full-access mode.

To test from a fixed artifact path, build and deploy Core and Runtime from the same build, then set absolute paths: `scripts/smoke.mjs`, `scripts/trajectory-smoke.mjs`, `scripts/trajectory-semantics-smoke.mjs`, and `scripts/local-service-smoke.mjs` use `AREAL_TEST_BIN_DIR`; `scripts/tui-local-smoke.py` uses `AREAL_TEST_BIN` for the `areal` executable; GUI source tests use `AREAL_CORE_BIN`. Run the relevant scripts directly and keep artifacts unchanged during testing. These variables do not change packaged-app test entry points or grant endpoint-security execution approval.

`make integration-boundaries` checks that the product, release entry points and default Make dependency graph do not load optional platform adapters; `make script-test` includes it.

See [testing](testing.en.md) for coverage, and [agent environment and verification layers](agent-environment.en.md) for what the cloud covers and what needs a Mac. Pass arguments with `make tui ARGS='--prompt hello'`. `make release` writes to `target/release`; `make docs` generates Rust API documentation.

For request-projection changes, also run `cargo test --locked -p areal-engine --test runtime_context_projection --test http_model` to check chronology, counters and guidance changes, guidance restoration after compaction, original user/tool content, provider reasoning and default protocol behavior. Validate this separately from capture coverage above: a stable prefix or fewer bytes cannot replace actual returned tokens, task acceptance and source-isolated comparisons.

`python3 scripts/tui-local-smoke.py` injects an invalid trajectory destination in an isolated real owned TUI/Runtime. It verifies that the warning does not hide request status while multi-turn, tool, cancellation, and recovery interactions continue; no export worker starts. This check is included in `make harness-smoke`. See [GUI validation](../../clients/gui/README.en.md#lifecycle) for polling, protocol projection, and actual interface checks.

The project uses [Apache-2.0](../../LICENSE). Cargo workspace and npm packages declare the same license. Both SDKs include LICENSE; `scripts/package.py` copies it into desktop bundles and records its checksum. Third-party materials retain their original licenses and copyright notices.

`make smoke` also verifies optional trajectory export: the Agent returns while the local receiver responds with 503, the independent worker drains the queue after Core exits, and disabling export stops the worker. It also covers re-enabling failed 401 records within the five-second automatic spawn throttle, the first explicit retry after killing the worker, and concurrent retries preserving one worker, serialized sends, and no duplicate acceptance. Run `node scripts/trajectory-smoke.mjs` separately; `AREAL_TRAJECTORY_FIXTURE_OUTPUT` saves real OTLP protobuf for receiver interoperability tests, containing only local fixture data. Set `AREAL_TRAJECTORY_SMOKE_OUTPUT` to save a JSON acceptance record with actual spawn timestamps, retry timing, and concurrency observations.

`node scripts/trajectory-semantics-smoke.mjs` uses a real owned Core/Runtime with local model and receiver fixtures, covering multi-round tools, child Agents, a model change between Turns in the same thread, failures, and streaming cancellation. `make smoke` includes this check. Actual HTTP model inputs and OTLP protobuf are saved to `out/trajectory-semantics/` by default; `AREAL_TRAJECTORY_SEMANTICS_OUTPUT` overrides the directory for receiver interoperability checks. The script uses isolated temporary home, state, and workspace directories without reading user configuration.

## Dependencies and style

Use Rust `--locked`; intentional upgrades update manifests and locks. Cordis also updates [pins.json](../../upstream/pins.json), following the [upgrade guide](cordis.en.md). Use `npm ci --ignore-scripts` and `uv sync --locked --only-group dev`, without transient global formatting tools. Frozen third-party tasks and oracles are excluded from bulk formatting.

Use rustfmt/Clippy for Rust, locked Prettier for TS/JS/CSS/HTML and Ruff for owned Python code. Follow `.editorconfig`. New comments explain constraints and reasons in Chinese; accurate existing English comments need no mechanical translation.

Organize documentation through the [index](../README.en.md) and update both languages together. Keep README to an introduction and navigation, APIs in `docs/api/`, and historical results in `docs/benchmarks/reports/`. Fix references when moving pages. Maintain draw.io sources together with SVG/existing PNG previews under the [diagram style guide](../design/STYLE_GUIDE.en.md).

See the [release workflow](releasing.en.md) for Homebrew/Linux artifacts, installation verification and draft publication.

## Desktop GUI

Before changing pages, components, layout, styling, motion or UI copy, read the [design-system workflow](../../clients/gui/design-system/README.md#开工顺序). GUI `verify` includes the incremental audit; see [audit baselines and limits](../../clients/gui/design-system/automation.md#增量设计检查) and report design choices and evidence under the [delivery criteria](../../clients/gui/design-system/governance.md#完成条件).

The GUI uses a separate pnpm 11.7.0 workspace. Run `make gui-install`, `make gui-build`, and `make gui-smoke`; see the [GUI guide](../../clients/gui/README.en.md) for launch, packaging and isolation.

PR CI targets a 10–15 minute end-to-end feedback window, including runner queueing. GUI validation runs Core contract shards serially before running up to two smoke scenarios concurrently. Consumers reuse the exact SHA-bound debug build, avoiding competing macOS runner matrices. `make verify-native` builds before testing, then runs its existing launcher, Runtime, Harness, desktop API and Workgroup groups with four Make workers; common build and SDK prerequisites finish before their consumers start. This preserves the validation commands and avoids release packaging on the PR critical path. Hosted runner queues and cold caches can exceed the target; measure the actual workflow duration rather than treating a timeout as a performance result. Complete CLI/GUI packaging, installation/upgrade acceptance, signing, notarization, uploads and channel synchronization belong to the local release procedure.

`make setup-node` installs only locked Node development dependencies for native CI that does not run formatting checks; use `make setup` for full local development.

## Local shared Rust cache

`make build` and `make release` generate Cargo HTML timing reports in the actual target directory's `cargo-timings` subdirectory. Compare an initial build and an unchanged repeat using the same profile. Compilation-unit durations include optimization and linking; they are not pure linker timings. Diagnose rebuilds with `CARGO_LOG=cargo::core::compiler::fingerprint=info cargo build --locked --workspace --release --timings`, retaining the first dirty reason and its downstream chain.

When using mbx, save `mbx analyze` and `mbx explain --last` before the next build; both read the latest recorded build. If the comparison record uses another profile, argument differences do not establish repeated cache invalidation within the current profile. Check disk space and mbx GC reports: free space below `gc.min_free_size` triggers shared-cache eviction even below the capacity limit. Missing shared generated files referenced by Cargo dep-info trigger downstream rebuilds. The repository sets `share_out_dir=false` in `.mbx.toml` to retain generated files within each checkout, preventing shared-directory eviction from invalidating Cargo fingerprints. Switching requires one rebuild to update dep-info. Compilations that read `OUT_DIR` become checkout-specific; other compilation results remain shareable, but may still be evicted under disk pressure. Address storage pressure before evaluating optimization profiles; do not disable build identity checks to improve cache hits.

Optionally use a pinned [mr-boxington](https://github.com/jdx/mr-boxington) version to reuse compiler outputs across worktrees. Keep the Rust version in `rust-toolchain.toml`. The project's `.mbx.toml` disables caching build-script execution results, preserving normal generation and verification of Git revisions, source hashes and other build identity. Plain Cargo and CI do not require mbx.

```sh
cargo install mbx --version 1.26.0 --locked
mbx settings set build_script_execution false
mbx settings set target.views false
mbx settings set gc.max_total_size 40GiB
mbx settings set gc.min_free_size 30GiB
mbx settings set display plain
mbx settings set savings plain
mbx setup
```

These settings belong to the local user configuration, not the project's `.mbx.toml`. Disabling build-script execution caching locally also covers older worktrees without the project configuration. Put the official Cargo shim directory printed by `mbx setup` first on `PATH`; terminals, Codex and Python/Node subprocesses must inherit it. Check `command -v cargo`, `mbx setup --status` and `mbx doctor`, then keep using existing commands such as `make build`, `make check` and `make test`. Installing mbx alone does not wrap existing Cargo calls. Do not point all worktrees at one shared `CARGO_TARGET_DIR`.

`target.views=false` keeps each worktree's real `target` directory in place, without automatic migration, collection of fixed Core/Runtime paths, or a separate check/clippy lane. The 40 GiB setting is a logical-size collection target for mbx-managed data and 30 GiB is its free-space collection threshold; neither is a hard quota. Ordinary targets, Electron applications and complete release bundles still use the retention rules below. Inspect usage with `mbx cache stats`, preview collection with `mbx gc --dry-run`, and inspect the current worktree's reuse with `mbx explain --last`.

Do not recursively run `mbx adopt` over long-running Core processes, fixed-path acceptance artifacts or release outputs. Managed-target leases do not protect binaries launched directly from target or children that survive the mbx process. Rust 1.100 meets the version requirements for cross-checkout private incremental seeding (rustc 1.98) and target unit seeding (Cargo 1.100). Remove the shim's PATH activation to return to plain Cargo; this does not delete outputs or the shared cache.

### Temporary worktree cache collection

The shared cache does not bound ordinary `target` growth. Use the existing cleanup entry point's budget mode for temporary worktrees; the default is a preview:

```sh
make artifact-cleanup ARGS='--temporary-worktrees --cache-budget-gib 40 --min-free-gib 30 --min-idle-hours 72 --report /private/tmp/worktree-cache-preview.json'
```

After reviewing the preview, add `--apply` and choose a separate report path for each run. This mode selects existing secondary worktrees registered with this repository's Git checkout, including those created by Codex or T3 Code, without guessing scope from tool directory names. It excludes the primary worktree by default; explicitly adding `--include-primary` applies the same budget, idle, dirty-worktree and activity protections to it. It rejects `--root` and `--no-worktrees` overrides. It collects non-executable files in `deps`, `incremental`, `build` and `.fingerprint` under identified Cargo profiles, plus non-executable `.rlib`, `.rmeta`, `.o` and `.d` files directly in profiles with a `.cargo-lock`, even after cache directories have been emptied. Executables, dynamic libraries, shells, complete bundles, delivery directories, dependencies and symlinks remain, including inside cache directories. Missing worktree registrations are skipped, not removed. The report's `worktree_targets` lists each worktree's default target scan status and candidate path count; zero candidates does not mean the target occupies no space.

The 40 GiB budget covers estimated allocated blocks across selected worktree caches, separately from the mbx shared-cache budget. Reusable caches are protected first: worktrees with staged, unstaged or non-ignored untracked changes retain their entire cache group. Profiles in clean worktrees must be idle for at least 72 hours before budget collection; adjust this window with `--min-idle-hours`. Activity is the latest write time of files and directories within the profile and that worktree's Git index and HEAD reflog. This covers file rewrites that leave directory times unchanged, and recent commits or checkouts. Git inspection disables optional locks so the scan does not refresh the index itself. This is not an exact read LRU.

Only when over budget or below 30 GiB free are eligible cold caches selected from oldest to newest activity. Disk pressure never overrides the idle window or worktree-change protection, preventing deletion of dependencies and fingerprints between builds that would force recompilation. Each deletion holds Cargo locks and rechecks reuse state and process activity. Any open file in the same profile, or a build/debug process in that worktree, protects the entire group. A profile that cannot be measured is retained and reported; unknown Git or file activity retains caches and returns nonzero. The report's `cache_policy.min_idle_hours` and `retained-recent` / `retained-worktree-dirty` statuses explain retention. Protected caches and unrelated data can prevent meeting either threshold; the report records remaining pressure. APFS shared blocks make allocation estimates differ from recovered space.


### Multiple projects and validation copies

With `--temporary-worktrees`, repeat `--project /absolute/git-project` to select projects explicitly; the default is this repository only. Worktrees come from Git regardless of the tool that created them. Only real `target` directories beside tracked `Cargo.toml` files are selected, including nested layouts such as `daemon/target`, with the same dirty-worktree, idle, activity and lock protections. `--include-primary` applies to every selected project. Node dependencies, Gradle/Android SDKs, unknown custom targets and unregistered source copies are not automatically included. `worktree_targets` reports actual scanned targets.

Use a separate mode for `.scratch`: `make artifact-cleanup ARGS='--validation-artifacts --root /absolute/repo/.scratch --keep 2 --min-idle-hours 72 --report /private/tmp/UNIQUE-validation-report.json'`. Each root's immediate child directory is an independent validation task, retaining its latest two identifiable GUI rounds and standalone Core bundles. Retained GUI bundles verify embedded Core manifest hashes. Unknown, corrupt, incomplete or relocated artifacts with mismatched receipts remain; ownership is never inferred from directory names. Old packages must also exceed the idle window and have no process or open-file activity in the task directory; dirty registered task worktrees are retained. Before deletion, the candidate's complete tree identities and modification times are checked again. Source, screenshots, videos, runtime data and JSON receipts remain. This mode neither cleans Cargo caches nor removes entire task directories. Preview before adding `--apply`, and use a new report path for every run.

### Scheduled cleanup

Run `make artifact-cleanup ARGS='--temporary-worktrees --include-primary --cache-budget-gib 40 --min-free-gib 30 --min-idle-hours 72 --report /private/tmp/UNIQUE-cache-report.json --apply'` daily, replacing `UNIQUE` for each run. Reports must not be overwritten. Omit `--apply` for the initial review. Active or dirty primary checkouts retain their caches; budgets and free-space thresholds are targets, not hard quotas. Report reclaimed space, protection reasons and remaining pressure without automatically shortening the idle window or clearing active targets.

Use a separate weekly retention policy for complete packages: `make artifact-cleanup ARGS='--root /absolute/package-output --no-worktrees --keep 3 --report /private/tmp/UNIQUE-package-report.json --apply'`, initially without `--apply`. Scan dedicated artifact directories only, not an entire home or temporary directory; repeat `--root` to compare multiple historical package directories together. Packages are grouped by `package-evidence.json`; unknown or incomplete artifacts are retained. Packaging cleans its own staging. Other applications' caches, real service data, source and installed applications are outside this task.

## Validation artifact retention

### Collect primary and custom targets on demand

The temporary-worktree mode excludes primary targets, custom `CARGO_TARGET_DIR` directories and unregistered build copies. Preview these with the separate intermediate-file mode, which defaults to the cleanup script's primary checkout `target` only:

```sh
make artifact-cleanup ARGS='--rust-intermediates --report /private/tmp/rust-primary-preview.json'
make artifact-cleanup ARGS='--rust-intermediates --target-root /path/to/checkout/custom-target --report /private/tmp/rust-custom-preview.json'
```

Repeat `--target-root` to select multiple real directories inside Cargo checkouts; only profiles with `.cargo-lock` are recognized. This mode skips GUI/Core bundle retention and loose-output deletion, does not implicitly scan other worktrees, and is mutually exclusive with `--temporary-worktrees`, `--root` and `--no-worktrees`. After review, add `--apply` with a new report path. It removes regular intermediate files individually from the four cache directories, retaining executable-bit files, dynamic/static libraries, shells, release archives, manifest-owned bundles, apps, dependency directories and symlinks. Profile-level files remain. Open files anywhere in the profile, build/debug processes and Cargo locks block collection. File identity is checked before deletion; changed retained entries or deletion failures stop execution and leave a partial receipt.

Reports identify selected and excluded scopes and record `free_before_bytes` and `free_after_bytes`. Concurrent writes affect those readings; allocated-block estimates cannot replace them. Every mode refuses to overwrite an existing report. Automatic collection still uses temporary-worktree mode only. Primary/custom builds, Codex sessions/evidence, dependencies, installations and release packages require their own retention policies and explicit scope authorization.

Run `make artifact-cleanup` to preview AReaL artifacts under `~/Documents/Codex` and this repository's registered worktrees. The default is read-only. GUI packaging evidence identifies rounds, with executable/Core completeness checks; matching app/ZIP copies belong to the same round. For standalone Core, the command retains the newest five complete, manifest-verified bundle versions, deduplicated by build identity and file hashes. Cargo profile directories are mutable build outputs and are never counted as historical rounds. Loose profile outputs are removed only when all three binaries match a known complete bundle and at least five verified bundle versions remain; unidentified outputs remain.

Rust `deps`, `incremental`, `build`, and `.fingerprint` directories are managed independently of retained versions. Merely using a repository as a working directory does not block cache cleanup. Build/debugger processes, open files inside a candidate, and held Cargo locks do block it. Active profile outputs protect companion binaries as a group. Packaged GUI/Core runtime files remain with retained versions; generated debugging information can be lost when deleting caches. Unidentified archives and small packaging evidence records remain. Custom `target/delivery-*` contents are handled only as identified packages, never as an entire disposable cache.

Use `python3 scripts/artifact-cleanup.py --root /path/to/artifacts --no-worktrees --json` for an isolated scan. `--root` is repeatable, and `--keep` changes the retention limit. `--report /path/outside/scanned/roots/preview.json` saves the complete plan. Sizes use allocated blocks and exclude overlapping paths; hard links, APFS clones and snapshots may reduce actual recovered space.

After reviewing the preview, use `--apply --report /path/outside/scanned/roots/result.json` for explicit deletion. Execution takes exclusive locks on the profile's Cargo lock files, rechecks activity, and records each deletion before and after it happens. Locks are preserved; a failed check skips the path. Failed activity inspection blocks deletion. The command does not stop processes or remove worktrees, source, configuration or history. A failure exits nonzero; the result file records completed and potentially interrupted deletions. Inspect the receipt and rerun the preview after partial failure. The command itself does not install recurring tasks.
