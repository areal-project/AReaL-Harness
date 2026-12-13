[中文](context-management.md) | **English**

# Context management

Core owns request budgeting, compaction and durable history. The [Core contract](../api/core.en.md) defines the public projection; the [configuration guide](../guides/configuration.en.md) describes settings. Explicit context-window settings take precedence over the known-model defaults. Unknown model IDs use the global 131072-token fallback. The default HTTP output cap remains 16384 tokens.

## Problem and goal

One allocator plans complete requests, retaining the latest real user request and unresolved tool operations. Older material can be summarized or retrieved. Durable history is independent of model projection trimming. A larger window does not replace retention policy.

## Configuration consolidation

| Setting | Behavior |
|---|---|
| `model.context_window_tokens` | Sets the user working budget; explicit values override reports and built-in defaults |
| `model.max_output_tokens` | Common setting; overridable per-model HTTP request default of 16384, strictly positive |
| `context.mode` | Keep auto / manual / disabled |
| `context.target_tokens`, `context.recent_tokens` | Automatic target/recent defaults are 0; positive legacy values remain compatibility boundary preferences with source diagnostics |
| `context.output_reserve_tokens` | Keep as an advanced minimum reserve; normal use reserves the output cap automatically |
| Legacy token / byte fields | Continue parsing with existing semantics; remove from common examples without silently ignoring explicit values |
| Internal input and evidence quotas | Remove the two independent fixed quotas and allocate from the complete request budget |
| History storage, request bytes and tool-result protection | Keep their independent responsibilities; token budgets do not replace storage or transport protection |

Do not add a retained-input quota setting. Common settings are window, output and compaction mode, preserving provider/model parameter precedence. Summary-specific reasoning effort and output settings remain advanced options rather than becoming ineffective configuration.

## Known model windows

The service-reported window and the user's working budget remain separate. Account `context_window` is the currently reported default; optional `max_context_window` does not replace it. The working window resolves from the explicit user value, current account/channel report, channel-specific exact-model default, then global fallback. The UI shows the report source, reported capacity, and user budget separately. Subscriptions without reports use subscription defaults; API connections use API defaults; unknown IDs use the global fallback. User values can exceed reported defaults but cannot change server-side limits. Automatically discovered model defaults are persisted as `reportedContextWindowTokens` (TOML: `reported_context_window_tokens`) separately from user parameters. Clearing a user parameter restores default resolution.

An idle conversation's context query projects the next new request. At admission, reported capacity and model capabilities refresh only when provider identity, endpoint, protocol, and credential reference match. Historical Turns, active Turns, and already accepted queue items retain their frozen snapshots. Capacity updates do not switch accounts or rebind endpoints. User budgets still use `model.context_window_tokens` in standalone TOML and `contextWindowTokens` in desktop parameters. Legacy snapshots cannot distinguish an automatically filled window from an equal explicit budget. Saved window parameters are conservatively retained as budgets, so a larger report cannot silently increase them. New snapshots retain budgets and reports separately.

See the [configuration guide](../guides/configuration.en.md) for model-specific API/subscription defaults and official sources. Exact supported IDs and values are owned by `core/engine/src/model/context_windows.rs`. Defaults are bundled statically; no third-party catalog is fetched on the request path.

Gemini was reviewed but is not assigned a default. Gemini 3 and 2.5 have separate input and output budgets. Gemini 4 shares one window. Treating an input-only limit as a shared window would change its meaning. See [Gemini token limits](https://ai.google.dev/gemini-api/docs/tokens).

## Unified planning for complete requests

For window W, reserve R is the larger of the request output cap and explicit reserve floor. Available input is W − R. An unknown model using the fallback and default HTTP output cap has 114688 tokens for the entire input. Planning and sending share message construction and accounting, including live instructions, tool schemas, media and protocol envelopes. Preserve full provider input-usage calibration and conservative headroom for media estimates. Within a generation, only an exact unchanged request prefix, identical tool schemas and immutable media identities permit calibration: settled input usage (including cache) plus 10% replaces the old prefix estimate, then the full estimate of new content is added. Compaction and final hard preflight use this same value, without raw.max cancelling calibration. Changed history/tools, missing valid usage and mutable URL/file media fall back to raw estimates; compaction and model switches invalidate old calibration.

Allocate in this order, retaining original roles and chronology:

1. Fixed instructions, the current Turn's latest real user request with attachments, unresolved calls and required paired results are mandatory. Automatic Goal continuation is not a new human request.
2. Include complete tool rounds and user corrections from newest to oldest as space permits. The initial question has no permanent priority.
3. Represent older material with one bounded checkpoint containing a summary, retrievable original references and execution receipts. Originals, evidence and summary share the remaining budget; prefer references for completed tool results.
4. Never trim the latest request to satisfy the old soft quota. If mandatory content cannot fit, return `LLM_CONTEXT_WINDOW_EXCEEDED` instead of answering an older task.

When a checkpoint commits, historical tool images in the retained suffix that predate the most recent active model rounds (such as earlier `image_read` views or screenshots) are dehydrated in the model projection to a bounded text notice while keeping the tool receipt metadata and durable blobs intact (under strict byte-budget pressure, already observed recent tool images may also be dehydrated oldest-first, while unobserved trailing tool images remain intact). Normal rounds within the same checkpoint epoch never mutate this set, preserving request-prefix and cache stability.

When the selected boundary's fixed instructions, recent complete rounds, latest request and valid summary already reach the soft token target, older text-only user revisions may still use the hard-window headroom within the existing byte allocation. This prevents the soft target from freezing revision capacity at zero. Historical attachments and optional execution evidence do not use this headroom. Chronology, hard preflight and newest-first selection under real capacity pressure remain unchanged. Summary guidance must not assume every older original is replayed separately; preserve unrevoked constraints and exact user-specified values.

Initially retain the 60%-of-available-input compaction target as internal policy to provide headroom. When that target is unreachable but the hard window can still be met, record why and avoid repeated compaction without progress. Replan after model switches. Manual/disabled modes retain their explicit compaction and overflow boundaries.

## Compaction commits and failure

Solve assembles the full request without persisting its new controls, then reserves the estimated difference between the request and its history projection for compaction planning. Unsent controls cannot become the tail item, so completed tool rounds remain eligible for whole-round compaction. Rebuild after compaction or steer changes history; under the commit lock, revalidate the original history boundary and pass hard preflight before appending controls. Recovery hints survive until acceptance, and rebuilding consumes no additional solve round. Summary calls retain existing accounting, cancellation and retry limits. Controls and reasoning context from sent requests remain unchanged.

Compaction builds, validates and atomically commits a candidate. Before replacing the previous checkpoint, the candidate must cover a valid settled prefix, preserve the latest request and tool pairing, reduce context size and pass complete solve-request preflight. If little input space remains, Core can still try a short summary within that space. It checks the complete request with the generated summary before committing. Summaries remain historical evidence with lower priority than new user instructions.

Responses adapters declaring `Model::supports_prefix_summary()` summarize the exact original request prefix with the same tool schemas and an appended developer maintenance instruction when the budget permits. Tool choice and decoder call budgets remain zero. Manual compaction, Chat, mismatched projections and insufficient windows retain the bounded JSON evidence path; caching never reintroduces folded content. Summary audits report `inputMode` and `prefixMessages`. Provider-reported cache hits remain distinct from exact-prefix verification.

If a prefix summary returns invalid content, including empty, oversized or tool-shaped output, the existing second validation attempt switches to bounded JSON historical evidence without tool schemas or opaque provider context. Summary writing constraints, zero tool budgets and input preflight still apply. Successful first prefix attempts remain unchanged and the retry count does not increase. A second failure retains the previous checkpoint and all observed usage. If a protocol bridge reorders messages, matching native prefixes does not establish upstream cache hits.

Permanent summary request failures such as generic HTTP 400 or authentication errors preserve the previous checkpoint and originals, without committing a degraded summary that loses meaning. Empty, net-saving-exceeding, tool-shaped, or output-token/byte-truncated summaries, as well as summary inputs hitting window or wire-byte overflow, use the existing single bounded repair attempt (at most two total attempts, with output-truncated retries on long histories also tightening quoted evidence around head and tail excerpts); identical permanently invalid HTTP requests are never replayed. Transient network recovery retains cancellation, watchdog and Goal accounting constraints.

After a failed summary, continue if the settled prefix (excluding the 10% proactive trigger cushion) plus conservative new-content estimate still fits the window; otherwise report both summary failure and insufficient window. If new steer arrives during summarization while the candidate checkpoint strictly reduces the prefix, commit that prefix checkpoint and replan remaining compaction on restart rather than discarding paid summary work or overwriting new input. Store still writes immutable archive segments before snapshot references, without replaying execution effects.

## Module responsibilities

| Module | Responsibility |
|---|---|
| `core/engine/src/context.rs`, `history.rs` | One allocator and chronological projections, original retrieval, complete round boundaries and validated candidates |
| `core/engine/src/generation.rs` | Build actual live context, share accounting, preflight and rebuild after compaction or steer |
| `core/engine/src/desktop/context.rs` | Recorded-instruction/current-tool budget diagnostics and manual compaction |
| `core/config`, `core/server` | Defaults, explicit parameter precedence and legacy configuration compatibility |
| `core/protocol`, desktop schema | Public failure notification and budget projection; Clients consume Core diagnostics |

Preserve Clients → Core → Runtime ownership. GUI displays Core budgets and outcomes without trimming authoritative history itself. Read old checkpoints compatibly and generate the new projection at the next successful compaction; do not bulk-rewrite user sessions.

## Acceptance

Use local model fixtures for multi-image corrections, an oversized latest input, superseded initial requests, repeated compaction and restart, old checkpoints, smaller-window model switches, explicit output overrides, reduced Goal output allowances, complete tool pairing, summary HTTP 400/empty/oversized content, cancellation and steer during compaction. Assert actual HTTP input, checkpoint commits and durable originals separately. Provider tokenizer accuracy and service compatibility require separate integration verification.
