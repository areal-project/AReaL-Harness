[中文](programmatic-tools.md) | **English**

# Programmatic tool calling

`ToolPolicy.programmatic_tools` (JSON `programmaticTools`) defaults to true. When a Runtime and native tools are available, it adds `tool_program`: JavaScript can consume returned values in subsequent arguments, branches, loops, process waits and selected observations. Native tools remain directly visible by default; the program catalog lists names without duplicating their schemas. `programmaticToolsOnly` defaults to false, requires the former option and moves the same native schemas into the program catalog. This changes model exposure without granting tools or filesystem authority.

```json
{"policy":{"programmaticTools":true,"programmaticToolsOnly":false}}
```

Set `programmaticTools:false` to restore native-only tool exposure. Save this JSON to the file named by `[tools] extensions_file`. Ordinary mode and old histories remain compatible. Exhaustive Rust `ToolPolicy` literals must supply both fields or use `..ToolPolicy::default()`.

## Execution and observations

`tool_program({code, input?, timeoutMs?})` runs top-level await in a fresh QuickJS context. There is no Node, filesystem, network, module import, timer or cross-call state. File and process operations must use declared native tools. Every child follows the original Core/Runtime schema, permissions, hooks, file versions, budget and journal. Omitted arguments in `tools.NAME()` become an empty object; explicit null remains unchanged. Native schema validation still rejects missing required fields before execution. JavaScript uses Number; native history remains authoritative for metadata outside its exact integer range. Selected observations must match their private initial serialization and the native numeric Number representation; modified content is not authenticated as unchanged. The catalog contains currently visible built-ins and `read_history/read_tool_result/edit_files`; recursive programs, MCP and delegation are excluded.

If a deployment explicitly denies `tool_search`, `edit_files`, or `tool_program` with `permissions.deny`, Core rejects the container before calling its plugin or command pre-tool hooks. Allowing the container does not grant access to its leaves; each leaf still goes through its own permission checks.

After reading the files and choosing the edits and test entry point, compose edits, verification and bounded collection. Return to the model for unexpected failures, conflicts, permissions, UNKNOWN or visual judgment; do not install dependencies or choose new plans inside a loop. With no independent work, use the normal wait budget instead of explicit one-second status turns.

These are JSON arguments to `tool_program`; `code` contains only the JavaScript body, without a `tool_program(...)` wrapper. JSON escaping still applies; `input` avoids a second JavaScript string-escaping layer. Use an already-confirmed interpreter and selected check.

Decided patch, selected check and bounded collection:

```json
{"input":{"edit":{"files":[{"path":"src/a.py","patches":[{"oldText":"old_a","newText":"new_a"}]}]},"check":{"argv":["python","-m","pytest","tests/test_a.py","-q"]}},"code":"const e=await tools.edit_files(input.edit);text(e);if(e.success && e.data.allApplied) await collect(await tools.verify_command(input.check));"}
```

Regex in `input`, matching a literal opening parenthesis:

```json
{"input":{"pattern":"def fit\\(","path":"src"},"code":"text(await tools.search_files(input));"}
```

A short multiline script in `input`:

```json
{"input":{"argv":["python","-c","print('check')\nassert 1 + 1 == 2"]},"code":"await collect(await tools.verify_command(input));"}
```

`tools.NAME(args)` returns `{success,outcome,callId,itemId,data,text,availableImages}`. `data` is parsed native JSON and `text` retains its text. Calls complete serially: await is supported and Promise.all does not increase native concurrency. `text(value)` selects observations. For parsed JSON, `text(nativeResult)` displays only `{itemId,data}`; identity, outcome and errors remain in mandatory child receipts, and the original object including `data/text` is unchanged inside the program. Identical displays of the same native result object are emitted once per program, including text() after collect(); a changed object produces a new display; `image(nativeResult)` forwards actual images from this parent's children only. Return observations when new visual or business judgment is required. Each child's outcome and native `commandStatus/outputReadComplete/processId` are mandatory receipts and cannot be hidden by filtering.

Use `const rows = readBatch([{tool:"fs_read",args:{path:"a"}},{tool:"fs_stat",args:{path:"b"}}]); rows.forEach(text);` for independent reads. Supply a nonempty array of visible trusted built-in reads. Core validates the batch before dispatch and returns native results in input order. Each leaf counts against the existing call and output budgets. Concurrency follows the deployment’s `parallelReadCalls` (default one), matching hooks and available reservations. Writes, commands, cursor operations and same-named external tools are not accepted. Control returns after all admitted children settle, so subsequent script writes cannot cross the batch.

`await collect(processResult, {timeoutMs?, maxReads?})` collects only the supplied process through existing `read_process` calls. It never starts or retries a command. It displays each observation and returns the last native result; another `text()` is unnecessary. Defaults are 540000 ms total and 16 reads, with explicit ranges of 0–1800000 ms and 0–64 reads. Remaining program time, native-call limits, cancellation and shared budgets still apply. It finishes on process exit plus drained output and returns immediately on failure. Bounds or an exited process with no cursor progress retain the actual state, cursor and stopping reason, without inferring evidence sufficiency or test success. Do not use it when an interactive prompt needs judgment first or independent work is available.

Original observations remain in separate `DynamicToolCall` items linked by the optional `ToolExecution.parentCallId`. Model history contains only the model's actual parent function call and its result, never fabricated child calls. `read_history(itemId)` retrieves a recorded child. Native paging and snapshot limits remain; unread process output never becomes observed implicitly.

## Budgets, failures and recovery

Each program allows at most 64 child calls, 64 KiB for code plus explicit serialized input, and 64 KiB per child arguments, 64 MiB interpreter memory, a 512 KiB stack, 1 MiB of selected text measured in actual UTF-8 bytes and four image selections. Wall time defaults to 600 seconds; `timeoutMs` accepts 1–1800000. Original Turn deadlines still apply. Parent and children share tool, output and Agent budgets; filtering does not waive execution cost. CPU interrupt checks bound infinite loops.

Scripts receive original process pages: display rules do not change `stdout`, `stderr`, verification receipts or cursors. For more output, continue the same process with `read_process`. An unchanged successful result forwarded with `text(result)` can use the recorded native command and a parent snapshot for display folding. Commands are not inferred from text the script constructed or changed.

The model preview targets 16 KiB of selected text. The entire `{"contentItems":[…]}` envelope, including JSON escaping, the first receipt, media references and the footer, is limited to 19,500 bytes. Long diagnostics retain their beginning and end. If the child list is large, `childDefaults` supplies shared values and `childFields` gives the remaining columns of each `children` row, preserving child identities, outcomes and process cursors. The footer marks only what was shortened, using `receiptTruncated` and `selectedOutputTruncated` separately. When a snapshot can be saved and retrieved, `rawResult` points to the full parent original. Otherwise, thread history retains the full content and the model receives the same bounded preview in this and later rounds, with no invalid snapshot reference. Images still reach the model through their original media references. Exceeding the 1 MiB selected text archive limit remains an explicit error with completed effects retained.

Scripts may inspect known failures explicitly. UNKNOWN, cancellation and exhausted shared budgets stop dispatch even when caught. Completed effects remain and nothing is retried automatically. Cancellation settles admitted children and exits the interpreter. Core restart reconstructs receipts and preserves uncertain outcomes as UNKNOWN, without restoring JavaScript state or replaying code.

Programs support result-dependent composition, selected observations and explicit batches of trusted reads. Ordinary tool calls settle in sequence. There are no cross-model-round yield/wait cells. These capabilities do not imply complete product compatibility. Fewer model calls need not mean lower tokens or latency: code, catalogs, mandatory receipts, extra reads and failures can offset savings. Saved-trajectory replay can verify deterministic recovery errors and projection overhead; regressions with an identical operation set exclude early-failure speedups. Separate mechanism evidence from real model adoption, cache hits and task quality. Cross-task capability claims follow the [evaluation methodology](../benchmarks/methodology.en.md).

Known file ranges can be read in one program with `for (const path of paths) text(await tools.read_file({path,offset:1,limit:80}));`. Return content with `fileVersion/nextLine`; unfamiliar code still requires model interpretation. At the loop or time bound, preserve the actual process state, handle and cursor. `edit_files` also works directly with PTC disabled; existing file tools remain compatible; see the [tool contract](tools.en.md). The `edit_files` container and each of its leaves count against the 64-call program bound and Turn tool budget; admission conservatively reserves the requested maximum number of leaves.

## Compact interaction candidate

At startup, select a wide, three-entry, six-entry or custom direct menu using the [native tool menu](configuration.en.md#native-tool-menu). A preset selects how tools are presented. A native operation already in the program catalog is callable as `tools.NAME` without a preceding model call to `tool_search`. The legacy `compactTools` extensions field retains its choice of base system instructions; selecting a named preset alone does not replace those instructions.

`policy.compactTools:true` exposes reads, search, `edit_files`, commands/verification, process interaction, images, environment facts and raw-result retrieval. `tool_search` discovers other authorized native capabilities by name/description; matching schemas appear on the next model request and reset each Turn. Low-level files, recovery, skills, services and collaboration remain registered under existing permissions/allowlists. Batch edits dispatch native children internally. If an allowlist excludes discovery, the original surface remains available. MCP `lazyMcpSchemas` is independent.

An exact `tool_search` query for an exposed common tool returns `schemaStatus:"already_available"` and the location of its existing definition, without loading another schema. If the original lazy search is empty, complete authorized native-tool names inside a sentence, such as `tools.image_read` or `read_history`, are also recognized. This does not fuzzy-match descriptions or change MCP search or authorization. Common-name fallback keeps its priority; lazy names are matched only if it is also empty, avoiding extra schemas for incidental names. Lazy results are sorted by name and respect `limit` and `truncated`; only returned tools load for the next request without reporting `already_available`. Letters, digits, underscores and hyphens remain part of the same name, so another tool name cannot be mistaken for an exposed entry.

Compact mode uses shorter instructions and program descriptions with the same executor. `programmaticTools` is independently configurable, without model-name routing. `programmaticToolsOnly` moves schemas into the program description; fewer entry points do not imply fewer input tokens. Merge this explicit candidate fragment into existing extensions, preserving tools/hooks/permissions:

```json
{"policy":{"compactTools":true,"programmaticTools":true,"programmaticToolsOnly":true,"programmaticDirectTools":["edit_files"],"resultViews":{"repeatedObservations":true}}}
```

Evaluate final request size, actual adoption, provider input/cached/output tokens and all summary/recovery subrequests separately. Deterministic replay establishes execution invariants, not real model adoption.

Program results distinguish `programCompleted` (interpreter completion), `allChildrenSucceeded` (every native child succeeded) and `pendingProcesses` (deduplicated using the latest receipt per process). Outer success is true only when both the interpreter and every child succeeded. Later success cannot erase earlier failure; expected failing controls remain recorded as failures for model interpretation. This result-contract change does not automatically block explicitly composed later steps or add retries.

Use [compact-composition.json](../../examples/tool-profiles/compact-composition.json) for mixed interaction: large file creation stays in direct `edit_files`; after allApplied, compose selected execution and collection in a program. Small patches can share a program with their checks. `collect` displays observations automatically, avoiding handwritten polling and duplicate text(). Defaults are unchanged. [compact-programmatic.json](../../examples/tool-profiles/compact-programmatic.json) remains a program-only control: moving schemas into descriptions can increase fixed input and quoting/recovery costs. A smaller menu is not evidence of efficiency. Compare final instructions, schemas, history, cached and uncached input separately; removing highly cached mechanical turns also changes the hit ratio.

`programmaticDirectTools` (empty by default) retains up to 16 distinct native direct entries with `programmaticToolsOnly:true`. It only intersects the currently visible, authorized catalog and cannot expose hidden tools. Direct definitions are not duplicated in the program catalog; `tools.NAME` calls remain available. A nonempty list without only mode is rejected. The explicit composition profile uses `programmaticDirectTools:["edit_files"]` to keep full source in JSON while routing decided reads, execution and collection through the program entry. For a broader direct surface, explicitly select only=false and an empty list; adoption and net cost still require separate validation. Exhaustive Rust `ToolPolicy` literals must include the new field or use the default update.

The optional JSON object `input` is parsed as the program input argument, never interpolated into JavaScript source. Put small patches, regex and short script/argv strings there to avoid a second JavaScript quoting layer. Code plus explicitly supplied serialized input share a 64 KiB bound; each leaf retains its own existing 64 KiB, permissions, version and budget checks. `__proto__` remains a JSON key. Prefer directly exposed edit_files for large file bodies; otherwise pass bodies through input. Short helper or test files can use `{path,text}` in the same `input.edit.files` array as patches and share their selected check; creating a new file does not itself require another model handoff.

The model still selects checks from public requirements. Preserve relevant validation and failure controls, rerun them after changes to their conditions, and report uncovered requirements. Programs only compose decided actions; fewer checks are not an efficiency improvement.

A source parse failure may add `phase:"parse"` and `guidance` while preserving the original error, stating that no tool ran only before dispatch with no child receipts. Runtime exceptions, recorded effects and UNKNOWN do not receive that claim. Regex syntax errors retain their original diagnostics with guidance to pass patterns through `input`. Guidance never retries, replays or rewrites operations.
