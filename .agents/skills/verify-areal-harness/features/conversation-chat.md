# Conversation, approvals, and queuing

Conversation chat lets a user open a Git workspace, start a new draft without pre-allocating a thread, send prompts to a selected model, approve or reject tool permission cards, queue follow-up messages while a turn is active, switch models mid-thread, interrupt and continue generation, and confirm that history survives page reloads and archive confirmation.

## Sub-features

- `chat-open-project` opens the seeded `demo` repository and creates a project draft with no pre-allocated `data-thread-id`.
- `chat-send-approve` submits a prompt, shows the tool permission approval card, approves it, and settles the turn in both UI and authoritative Core.
- `chat-queue` queues a follow-up prompt while an approval card is open and runs it as a distinct second Core turn.
- `chat-switch-model` switches the Composer model to `fixture-alt` mid-thread and sends the next turn to `fixture-alt` without altering prior turns.
- `chat-cancel-continue` interrupts an in-flight turn via `暂停执行`, confirms authoritative `interrupted` state, and sends a subsequent turn to completion.
- `chat-reload-archive` confirms completed history survives reload and that archiving requires confirmation with cancel-safe behavior.

## How to get to it (user POV)

- Open `<origin>/` in the browser, approve the device pairing prompt, open the `demo` project via sidebar `项目分类` -> `打开项目`, and choose `在项目 demo 中新建对话`.
- Open the Electron Desktop app, add a project via the native folder picker, and click `在项目 demo 中新建对话`.
- Run `areal --workspace <dir> --prompt <text>` or `areal exec --workspace <dir> <text>` from a terminal.

## Driving it with verify-env

Preconditions:

- Isolated instance launched via `verify-env.mjs launch --name <runId> --evidence <evidenceDir>` (models `fixture` and `fixture-alt` enabled; seeded Git repo at `<projectDir>`).
- `verify-env.mjs doctor --session <sessionFile>` reports `"passed": true`.
- Browser device is paired and approved with `--scope observe,submit,approve,manage`, and `[data-testid="chat-input"]` is visible.

- **Open project and draft.** Ensure `button[aria-label="项目分类"]` has `aria-expanded="true"`, trigger `button[aria-label="打开项目"]` and accept the path prompt with `<projectDir>`, then click `button[aria-label="在项目 demo 中新建对话"]`. `[data-testid="areal-workbench"]` shows a non-empty `data-project-id` and an empty `data-thread-id`.
- **Select model and send first turn.** Click `button[aria-label^="选择模型"]`, pick `role="radio"` named `fixture`, fill `[data-testid="chat-input"]` with `给 src/math.ts 加一个 clamp 函数`, wait for `button[aria-label="发送"]:not([disabled])`, and press `Enter`. The message appears in `.messages`, `[data-testid="areal-workbench"]` gains a UUID `data-thread-id`, and `.decision-card[data-interaction="approval"]` appears while `[data-testid="chat-input"]` remains visible.
- **Queue while awaiting approval.** With the approval card still open, fill `[data-testid="chat-input"]` with `顺便把 README 也更新` and press `Enter`. `.composer-queue` appears containing the queued prompt.
- **Approve first turn and verify authoritative Core.** Click `允许` inside `.decision-card[data-interaction="approval"]`. Wait for `已添加 clamp` to render. Run `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs core-thread --session <sessionFile> --thread <threadId> --out <evidenceDir>/conversation-turn1.json`. Core `turns[0].status` is `"completed"`.
- **Resolve queued turn.** When the queued turn's approval card appears inside `[data-testid="chat-view"]`, click `拒绝` and wait for `[data-turn-status="completed"][data-latest-turn="true"]` containing `顺便把 README 也更新`. Re-run `core-thread` and confirm `turns[1].id !== turns[0].id` and `turns[1].status === "completed"`.
- **Switch model mid-thread.** Click `button[aria-label^="选择模型"]`, pick `role="radio"` named `fixture-alt`, fill `[data-testid="chat-input"]` with `切换模型后的引导消息`, wait for `button[aria-label="发送"]:not([disabled])`, and press `Enter`. Wait for `已使用新模型回复`. Run `verify-env.mjs model-log --session <sessionFile>` and confirm the request for `切换模型后的引导消息` used `"model": "fixture-alt"`.
- **Cancel and continue.** Switch model back to `fixture`, send `触发可取消的长任务`, wait for `button[aria-label="暂停执行"]` and click it. Wait for `section[data-turn-status="interrupted"]`, confirm Core `turns[3].status === "interrupted"`, then send `取消后的继续消息` and wait for `取消后继续完成` (`turns[4].status === "completed"`).
- **Reload and archive confirmation.** Reload `<origin>/` and verify `已添加 clamp` still renders from Host. Wait until `[role="img"][aria-label="运行中"]` is absent, click `button[aria-label^="归档 "]`, cancel inside the `归档此会话？` dialog to verify the thread stays, then reopen and click `归档` to confirm the thread disappears from the active list.
- **Proof.** Capture ARIA snapshots and screenshots for pairing (`pairing.png`), approval card (`approval.png`), settled conversation (`conversation.png`), plus `<evidenceDir>/conversation-turn1.json` and `model-log` JSON. For an automated full P0 UX Scorecard (latency budgets, `ux-checks.mjs` honesty checks, editor DOM reuse, `@axe-core/playwright` scans, wide/narrow & dark/light visual matrix, and 5-turn Core authority verification), run `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/p0-ux-scorecard.mjs --name <runId> --evidence <evidenceDir>`.

## Gotchas

- Pressing `Enter` before `button[aria-label="发送"]:not([disabled])` inserts a newline instead of submitting; wait for the send button to enable after project connection and model catalog load.
- Full Workbench UI (`打开项目`, shared model catalog `fixture`/`fixture-alt`, `定时任务`, `插件`) works in the default `--mode web` launch via headless `GuiSourceSession` without Electron; `--mode host` alone shows `暂无可用模型` and omits desktop-owned workbench actions, while `--mode desktop` is only needed for Electron native shell verification.
- On the browser surface, clicking `打开项目` triggers a native browser `window.prompt` dialog for the directory path; register a dialog handler (or accept it via `preview_dialog`) before clicking.
- A visible reply alone does not prove authoritative settlement; always pair UI checks with `verify-env.mjs core-thread` and `verify-env.mjs model-log`.
- Using the local deterministic model proves Host/Core/Runtime/UI behavior, not real remote LLM provider credentials or streaming latency.
