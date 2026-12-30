---
name: empirical-research
description: "Feedback-loop-first debugging and 5-level blast-radius proof ladder: prove safety and correctness by running real code, not writeups."
---

# Empirical Research

## Feedback-Loop-First Diagnosis

1. **Reproduce red first**: capture a concrete failing signal before proposing a fix.
2. **Minimize the loop**: shrink the repro to the fastest deterministic seam that still reproduces the exact failure mode.
3. **One falsifiable hypothesis at a time**: state the suspected cause and the observation that would disprove it before touching production code.
4. **Probe the boundary**: place tagged, temporary observations at layer edges (`Runtime`, `Core`, `Host`, `Renderer`) to separate symptom from root cause.
5. **Lock a seam regression test**: the test must fail on the buggy implementation and pass on the fix, proving the defect cannot silently return.

## Blast-Radius 5-Level Proof Ladder

Prove the critical safety or correctness fact at the lowest level that **actually exercises the risk**, never by prose alone:

1. **L1 Static / Type / Contract**: schema, lint, and type checks. Fast, but cannot prove runtime concurrency, I/O, or lifecycle transitions.
2. **L2 Narrow Seam Unit / Replay**: deterministic state-machine, protocol, or fault-injection test at the owning boundary.
3. **L3 Isolated Real-Process Integration**: real Host + Core + Runtime + Web/CLI inside isolated temporary homes (`scripts/verify/verify-env.mjs --help`); assert both user-visible state and authoritative Core/disk receipts.
4. **L4 Cross-Process / Cross-Generation Recovery**: disconnect, mid-stream failure, `UNKNOWN` no-replay, explicit stop, lock release, and successor generation identity.
5. **L5 Real Artifact / Native OS Boundary**: signed `.app`, real Seatbelt/Bubblewrap sandbox, or native window/focus/IME. When cloud runners cannot execute a native step, hand off an explicit Mac checklist instead of claiming coverage.

## Honest Attribution

- Report `firstFailure`, `reached`, `unreached`, and `UNKNOWN` separately.
- Attribute failures against base before calling anything pre-existing; never skip tests or weaken assertions to go green.
