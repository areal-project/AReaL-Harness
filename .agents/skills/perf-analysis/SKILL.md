---
name: perf-analysis
description: Empirical performance diagnosis and interleaved ABBA benchmarking with hardware/profiler evidence and AReaL non-regression rules.
---

# Performance Analysis

## Profiler & Hardware-Counter First

- Never optimize from intuition. Capture a profile before editing: CPU flamegraph, allocation/GC trace, lock contention, syscall/IPC counts, or browser frame/layout trace.
- Identify the actual bottleneck class (CPU, memory bandwidth, disk/network I/O, lock serialization, JSON/IPC marshaling, DOM layout) and explain the number before proposing a change.

## Interleaved ABBA Benchmarking

- Run baseline (A) and candidate (B) in **interleaved ABBA order** with **>= 5 runs per side** to cancel thermal throttling, cache warming, and background OS drift.
- Report **median and min–max range** (plus p95/p99 when measuring tail latency). Never cite a single best run or back-to-back AAAAA-then-BBBBB comparisons.

## 7-Question Benchmark Vetting

Before accepting a claimed speedup, answer all seven:

1. **Limiter**: What resource actually limits throughput or latency here?
2. **Fair tuning**: Are A and B identically configured (release build, warm-up, concurrency, input size)?
3. **Physical limits**: How close is the measured rate to hardware or protocol limits?
4. **Zero errors**: Are error, retry, timeout, and dropped-frame counts strictly zero on both sides?
5. **Statistical separation**: Does the ABBA median + range clearly exceed run-to-run variance?
6. **End-to-end relevance**: Does the micro-optimization move a real user metric (cold start, first token, scroll frame time, memory residency)?
7. **Did real work happen**: Confirm no dead-code elimination, unintended caching, skipped validation, or truncated payload inflated the score.

## AReaL Perf & Non-Regression Rules

- Use the repository harnesses: `tests/perf/perf.py`, `scripts/verify/long-task-soak.mjs` (memory/FD/child-process leak soak), and `scripts/verify/p0-ux-scorecard.mjs` (conversation latency budgets).
- Attach real profiler or benchmark evidence to performance PRs. Never relax latency/memory budgets or substitute noisy E2E averages for controlled comparisons.
