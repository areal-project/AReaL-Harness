---
name: project-goals
description: "Product evolution invariants for AReaL-Harness Early Beta: no downgrade compatibility, single-protocol/single-UI north star, isolated Agent improvement, and scope discipline."
---

# Project Goals

## Early-Beta Evolution (No Runtime Dual-Read Compat)

- Early Beta does **not** support downgrade. Prefer a one-shot offline import during upgrade over carrying long-lived dual-format runtime readers.
- When an offline import lacks proof for an ambiguous historical record, mark only that entry `UNKNOWN` and keep the rest of history readable—never block upgrade or fabricate success.
- Remove transitional code, feature flags, dedicated compat tests/fixtures, and stale docs in the same PR once callers have migrated; do not keep "just in case" fallback branches or old-vs-new mirror tests.

## North Star Architecture

- Converge on one Host protocol and one shared workbench UI across desktop, web, CLI, and mobile (`docs/adr/0017-one-protocol-one-ui.md`, `docs/adr/0018-detached-host-and-unified-vault.md`).
- Keep changes minimal and scoped to the actual contract or user defect; avoid speculative wrappers, extra registries, or unrequested abstractions.

## Agent Improvement Integrity

- Follow `docs/development/agent-improvement.md`: diagnose from public, reproducible failures and fix shared tool, prompt, budget, or recovery boundaries.
- Preserve strict evaluation isolation and full retry accounting; never branch on benchmark task IDs or hidden grader quirks.
