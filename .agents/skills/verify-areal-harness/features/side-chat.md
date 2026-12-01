# Side chat and inline review

Side chat lets a user open an independent auxiliary conversation pane from an active main thread via `/side` or `/btw`, run tool calls inside the side pane, inspect generated file diffs, attach structured line review comments, and verify those comments remain attached to the original side thread across pane remounts.

## Sub-features

- `side-open` opens an independent Side Chat tab via `/side` with its own UUID `data-thread-id`.
- `side-turn-tool` sends a prompt in the side pane that creates `src/side-review.ts` and settles cleanly.
- `side-review-comment` opens `查看变更`, selects an added diff line, saves a structured review comment, and submits it on the next side turn.
- `side-remount-persistence` switches away to the change view and back via `返回聊天`, retaining the same `data-thread-id` and sent review comment popover.

## How to get to it (user POV)

- Type `/side` or `/btw` in the main Composer and select the slash command option.
- Open the right-hand Side Pane launcher and create a new Side Chat tab.

## Driving it with verify-env

Preconditions:

- Baseline isolated instance is healthy (`verify-env.mjs doctor` passed).
- An active main conversation exists in project `demo` with at least one completed turn.

- **Open Side Chat.** Fill `[data-testid="chat-input"]` with `/side` and click the first `role="option"` matching `/\/side/`. `[data-testid="side-chat-pane"]` becomes visible with `[data-testid="side-chat-input"]` and a UUID `data-thread-id`.
- **Create a side file change.** Fill `[data-testid="side-chat-input"]` with `准备一处侧边审查改动` and click `[data-testid="side-chat-send"]`. If `.decision-card[data-interaction="approval"]` appears inside `[data-testid="side-chat-pane"]`, click `允许`. Wait for `[data-turn-status="completed"][data-latest-turn="true"]` containing `准备一处侧边审查改动`, and verify `<projectDir>/src/side-review.ts` exists on disk.
- **Attach inline review comment.** Expand the turn's activity (`button` matching `/工作了/`), click `button.tool-summary-row` containing `side-review.ts`, then click `button` named `查看变更`. Click `[data-line][data-line-type="change-addition"]` containing `export const sideReview`, click `变更选项` -> `role="menuitem"` `评论所选行`, fill `role="textbox"` named `审查评论` with `网页 Side 结构化评论`, click `保存评论`, then click `返回聊天`. A `button` named `1 个评论` appears in the side composer.
- **Submit side follow-up with comment.** Fill `[data-testid="side-chat-input"]` with `[direct] 侧边：这个函数叫什么` and click `[data-testid="side-chat-send"]`. Wait for `[data-turn-status="completed"][data-latest-turn="true"]` and confirm `button` named `已发送的 1 个评论` opens `[data-slot="popover-content"]` showing `网页 Side 结构化评论`.
- **Confirm pane remount persistence.** Click `查看变更`, wait for `[data-testid="side-chat-input"]` to detach, then click `返回聊天`. Confirm `[data-testid="side-chat-pane"]` keeps the exact original `data-thread-id` and `已发送的 1 个评论` still shows `网页 Side 结构化评论`.
- **Verify authoritative Core side state.** Run `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs core-thread --session <sessionFile> --thread <sideThreadId> --out <evidenceDir>/side-thread.json` and confirm all side turns are `"completed"`.
- **Proof.** Save screenshot `<evidenceDir>/side-chat.png`, ARIA snapshot `<evidenceDir>/side-chat.aria.txt`, `<evidenceDir>/side-thread.json`, and verify `<projectDir>/src/side-review.ts` contents.

## Gotchas

- Completed tool outputs are loaded lazily in history; you must expand the tool summary row (`button.tool-summary-row`) before `查看变更` exposes the file diff.
- Side Chat tabs belong to the live connection; refreshing the entire browser window does not reopen ephemeral side tabs automatically, though the underlying Core side thread remains persisted.
- Wait for `[role="img"][aria-label="运行中"]` to clear on both main and side panes before archiving the parent conversation.
