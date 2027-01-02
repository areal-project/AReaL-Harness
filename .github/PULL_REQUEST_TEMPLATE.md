<!-- Write the pull request title and description in plain English. Do not include internal links, internal tracking references, or other non-public information. -->

## What problem this solves

Describe the user-visible or developer-facing issue, failure mode, or goal in plain language.

## Why it happened

Explain the root cause or current gap behind the problem.

## What changed

Summarize the concrete code, configuration, or documentation changes (or note why documentation is unaffected).

## Why this approach

Explain the key design choice, trade-offs, and why simpler or alternative options were not chosen.

## How it was verified

List the checks, tests, or manual steps actually run and their results. Explicitly state what remains unverified and why.

- **GUI changes (if applicable):** note the states and visual conditions checked per the [design delivery criteria](../clients/gui/design-system/governance.md#完成条件).
- **Agent behavior changes (if applicable):** note the problem class, shared repair boundary, and evaluation scope per [agent improvement guidelines](../docs/development/agent-improvement.en.md) and [benchmark methodology](../docs/benchmarks/methodology.en.md#repetitions-coverage-and-evidence-size).
