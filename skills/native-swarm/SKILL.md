---
name: native-swarm
description: Coordinate a bounded task with native members on the shared board.
---

When a turn starts with `/swarm` or asks for a Swarm, you must first call `swarm_manage(action: "update_plan")` to publish concrete workstreams before exploring. Then call `swarm_manage(action: "spawn")` for independent assignments in parallel. Update the plan with `update_plan` as milestones complete.

Give each member a short brief with owner, scope, evidence and stop condition. Spawn writable coding members with `readOnly: false`. They default to `workspaceMode: "worktree"` and `contextMode: "fresh"`. Spawn read-only researchers and reviewers with `readOnly: true` and `workspaceMode: "inherit"`. Fork only from a completed turn in the inherited workspace using forkAnchorTurnId.

Every writable worktree brief must require targeted verification and a `git commit` on its `wt-...` branch before reporting done. Never run `git merge`, `git cherry-pick`, or `git checkout` in the main workspace to auto-land a member branch. Summarize each member's `branchName` and verification results, then direct the user to inspect Changes and click `Merge locally` or `Push branch`.

Read board_read from sequence 0, then continue at the last returned sequence plus one. Use board_post for concise results and mentions. Share safe relative file references only. Ask a person with a typed ask and target member. Resolve only an answered ask by its explicit ID. Approvals stay in the normal permission UI.

Call swarm_wait last to park for mentions, blocked members, all done or a timed window. On wake read the board and inspect blockers. Interrupt, retire or change a member model when needed. Verify evidence, leave merges to the user and close the swarm when finished.
