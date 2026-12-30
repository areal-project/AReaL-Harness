---
name: code-review
description: Risk-tiered, falsification-first code review for AReaL-Harness with a 1-2 round cap, base-branch REVIEW.md lock, and warm-worktree fix continuity.
---

# Code Review

## Scope, Lock & Round Cap

- **Read-only by default**: never edit files, commit, or post external comments unless explicitly authorized.
- **Base-branch rule lock**: enforce the repository invariants locked in base-branch `REVIEW.md`.
- **Hard cap of 1–2 rounds**: converge on real defects or escalate an unresolved design disagreement; do not churn.
- **Skip CI noise**: omit formatting, import order, lint-covered style, or generated-artifact drift already gated by CI.

## Risk-Tiered Depth

- **Tier 0** (docs, comments, isolated test refactors): verify accuracy, links, and non-vacuous assertions.
- **Tier 1** (single-layer logic or UI): check contract fidelity, error paths, edge inputs, and seam test coverage.
- **Tier 2** (cross-layer protocol, Host/Core lifecycle, receipts/`UNKNOWN`, auth/vault, sandbox, migrations): trace from entry through durable admission, cross-`await` ownership, recovery, and cleanup.

## Falsification-First Reporting

- Every finding cites exact `file:line` and a concrete triggering input, failure, or interleaving.
- **Batch falsifier**: try to disprove each candidate with upstream validation, locks, generation checks, recovery invariants, or tests before reporting; group surviving defects by root cause and sort by impact.
- Split output into **Facts**, **Inference**, and **Unverified & Caveats**.
- Reserve **Important** for merge blockers; cap **Nit** at <= 3 actionable items.

## Warm-Worktree Fix Continuity

- When authorized to fix findings, stay in the same verified worktree context, resolve root causes together, and re-run targeted seam checks plus impacted gates.
