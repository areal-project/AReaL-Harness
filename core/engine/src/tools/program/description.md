Combine native operations whose inputs and next steps are already decided. Prefer directly exposed edit_files for large file bodies; otherwise pass bodies in input. Small patches or short helper files can share a program with their selected check. Return to the model for new errors, conflicts, UNKNOWN, permission needs or visual/semantic decisions; no hidden repair, install or retry.

Arguments: input is JSON data (patches, regex, scripts, argv); code is only the JavaScript body, not a tool_program(...) call. JSON escaping still applies; referencing input avoids another JavaScript string-escaping layer. tools.NAME(args) returns {success,outcome,itemId,data,text,availableImages}. text(result) selects evidence; image(result) forwards images. Check success and data.allApplied before dependent execution.

JSON argument examples (use the observed interpreter and selected check):

Small patch + check + bounded collection:
```json
{"input":{"edit":{"files":[{"path":"src/a.py","patches":[{"oldText":"old_a","newText":"new_a"}]}]},"check":{"argv":["python","-m","pytest","tests/test_a.py","-q"]}},"code":"const e=await tools.edit_files(input.edit);text(e);if(e.success && e.data.allApplied) await collect(await tools.verify_command(input.check));"}
```

Regex data, with a literal opening parenthesis:
```json
{"input":{"pattern":"def fit\\(","path":"src"},"code":"text(await tools.search_files(input));"}
```

Short multiline script as data:
```json
{"input":{"argv":["python","-c","print('check')\nassert 1 + 1 == 2"]},"code":"await collect(await tools.verify_command(input));"}
```

Always await collect(processResult, {timeoutMs?,maxReads?}) when only waiting/output recovery remains. It displays each same-process observation; do not text its return again. Defaults: 540s/16 reads, clamped to remaining budgets. Return unfinished handles/cursors at a bound; an exited process is not proof of sufficient verification.

Fresh JavaScript with top-level await; no Node, host I/O, imports, timers or persistent state. tools.NAME calls complete serially, even in Promise.all. For independent parallel file reads use readBatch([{tool:"read_file",args:{path:"src/a"}},{tool:"fs_stat",args:{path:"src/b"}}]) (only read_file, fs_read, fs_list, fs_stat, search_files; call await tools.environment_info(...) or await tools.image_read(...) directly); it returns the original results in input order after all admitted reads settle. The configured read width, permissions, versions, hooks and shared budgets still apply. Limits: 64 calls (batch leaves count), 64 KiB combined code/input and per-call arguments, 1 MiB archived text, 16 KiB selected text preview (19,500 bytes with receipt and markup), four images; timeout 600s by default, at most 1800s. Cancel/timeout/UNKNOWN stop dispatch. programCompleted, allChildrenSucceeded and pendingProcesses are separate facts; outer success is false if any child failed. Effects persist; recover evidence with read_history/read_tool_result instead of replaying edits.
