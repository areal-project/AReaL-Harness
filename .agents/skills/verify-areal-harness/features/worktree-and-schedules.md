# Worktrees and scheduled tasks

Worktrees and scheduled tasks let a user isolate a new conversation in its own Git worktree (choosing a start branch and project environment) and create, inspect, pause, resume, or run scheduled tasks from either the Workbench UI or the `areal worktree` and `areal tasks` CLI commands.

## Sub-features

- `worktree-options-ui` opens the Composer Worktree starter (`新会话工作区`) on a new project draft and lists available Git branches from the seeded repo.
- `worktree-cli-list` queries worktree options and active worktrees through `areal worktree` against the isolated Host.
- `schedules-open-ui` opens the `定时任务` workspace from the application rail and renders the empty/populated catalog cleanly.
- `schedules-cli-lifecycle` lists and previews scheduled tasks via `areal tasks` against the isolated Host without requiring Electron.

## How to get to it (user POV)

- On a new project conversation draft, click the `新会话工作区` button above the Composer to toggle Worktree creation and choose a start branch or environment.
- Open `设置` -> `工作树` to inspect default Worktree root, retention policy, and project environments.
- Click `定时任务` in the left application rail (`nav[aria-label="应用导航"]`) to open the Scheduled Tasks workspace.
- Run `areal worktree <subcommand>` or `areal tasks <subcommand>` from a terminal.

## Driving it with verify-env

Preconditions:

- Baseline isolated instance is healthy (`verify-env.mjs doctor` passed), with the seeded Git repository at `<projectDir>` (on branch `main`) opened in the Workbench.

- **Inspect Worktree starter in UI.** On a new draft for project `demo`, click `button[aria-label="新会话工作区"]`. The Worktree configuration popover opens showing branch selector (`button` matching `/^起始分支/`) with `main` available.
- **Inspect Worktree CLI.** Run `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs cli --session <sessionFile> -- worktree list`. Exit code is `0` and output reports the isolated Host worktree inventory without referencing `~/.areal/worktrees`.
- **Open Scheduled Tasks in UI.** Click `button[aria-label="定时任务"]` in `nav[aria-label="应用导航"]`. The Scheduled Tasks workspace renders cleanly (showing either `尚无定时任务` with creation templates or existing `已开启` / `已暂停` groups) with no uncaught page errors.
- **Inspect Scheduled Tasks CLI.** Run `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs cli --session <sessionFile> -- tasks list`. Exit code is `0` and stdout reflects the same isolated Host task catalog.
- **Proof.** Capture `<evidenceDir>/worktree-starter.png`, `<evidenceDir>/scheduled-tasks.png`, their `.aria.txt` snapshots, and the CLI stdout/exit codes for `areal worktree list` and `areal tasks list`.

## Gotchas

- Creating a real Worktree runs `git worktree add` inside the configured Worktree root; in an isolated session (`HOME=<scratch>/home`), the default root resolves under `<scratch>/home/.areal/worktrees` and is removed by `verify-env.mjs cleanup`.
- Worktree deletion refuses to delete dirty or active worktrees and preserves Git branches/history; verify dirty-state protection via `pnpm --dir clients/gui run test:worktree-ui` when changing Worktree UI logic.
- Scheduled task cold-start execution and hibernation recovery require the dedicated Electron/Core suites (`test:thread-schedules`, `test:schedule-reliability`, `test:host-scheduled-hibernation`).
