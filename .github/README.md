<div align="center">
  <img src="../docs/assets/milk-tea-logo.svg" alt="AReaL-Harness milk tea logo" width="80" height="90">
  <h1>AReaL-Harness</h1>
  <p><strong>A token-efficient, low-latency agent runtime framework built for peak performance on long-horizon tasks</strong></p>
  <p><a href="#quickstart">Quickstart</a> · <a href="#benchmark-results">Benchmarks</a> · <a href="#architecture">Architecture</a> · <a href="#roadmap">Roadmap</a> · <a href="../docs/README.en.md">Documentation</a> · <a href="https://github.com/areal-project/AReaL-Harness/releases">Releases</a> · <a href="../README.md">Chinese guide</a></p>
</div>

AReaL-Harness gives a language model a workspace, tools, and a durable record of its work. From the terminal, browser, or desktop, you can follow the model’s tool calls and return to the conversation later. For larger jobs, agents can work in separate copies of the workspace and return changes for review.

With GPT-6.2-Astra at maximum reasoning effort, AReaL-Harness solved **46 of 62** FrontierHarness tasks, compared with **44** for Codex. It used **26.15% fewer tokens** and **10.26% less cumulative agent time**. On AReaL-Harness Bench, both solved **77 of 95 tasks**; AReaL-Harness used **34.94% fewer tokens** and **15.06% less cumulative task time**. Both token comparisons include retries. [See all three benchmarks](#benchmark-results).

## Architecture

![Terminal, desktop, web, and mobile clients connect to a per-user Host. A project service supervises Core and Runtime. Core owns the agent loop and history; Runtime executes tools.](../docs/design/diagrams/architecture.svg)

The [Host](../docs/api/host.en.md) authenticates clients and routes each request to its project. A project service supervises Core and Runtime. Core runs the model loop and records its history; Runtime executes native file and shell operations under the granted permissions. A client can disconnect while a task runs and reconnect to see its progress.

[Architecture guide](../docs/design/architecture.en.md) · [Editable diagram](../docs/design/diagrams/architecture.drawio)

## Quickstart

Install the CLI with Homebrew on Apple Silicon macOS or x86-64 Linux:

```sh
brew install areal-project/tap/areal
areal --version
```

[Configure a model](../docs/guides/configuration.en.md#models-and-limits) that supports streaming and tool calls. From a repository you want to explore, start the terminal UI with a first question:

```sh
ASK_PERMISSIONS=1 areal 'Find the test command for this repository and show where it is defined.'
```

This requests approval for commands and file changes when starting a new workspace service. Existing services retain their [permission policy](../docs/guides/configuration.en.md#permission-modes). Use `areal exec` for scripts or `areal web` for the browser workbench.

For release bundles and the macOS desktop app, see [Installation](../docs/guides/installation.en.md). To build from source and test without a model key, follow the [developer quickstart](../docs/guides/quickstart.en.md).

## Benchmark results

The AReaL Team compared the two harnesses with the same model within each benchmark and maximum reasoning effort throughout. The tables follow the December 9, 2026 report, *AReaL-Harness vs. Codex: Benchmark Results*. [Unrounded counts and durations](../docs/benchmarks/reports/2026-12-09-areal-vs-codex.txt) are available for recalculation. Differences are relative to Codex; pass-rate differences are in percentage points (pp).

### Evaluation environment and budgets

| Sandbox | CPU and memory | Reference solver budget |
|:---|:---|---:|
| ARCA | 4 vCPUs, 8 GiB RAM | 60 min per attempt |

The published runs used each task’s own deadline for both harnesses, with at most one retry on Terminal-Bench and three on the other suites. The suites did not share a per-task token cap.

### FrontierHarness v1.1

GPT-6.2-Astra, all 62 tasks. One Codex timeout counts in the denominator. The v30.1 summary carries forward the v30 run shown here.

| Metric | AReaL-Harness v30 | Codex 0.174.0 | Difference |
|:---|---:|---:|---:|
| Tasks solved | **46/62 (74.19%)** | 44/62 (70.97%) | +3.23 pp |
| Tokens, including retries | **48.11M** | 65.14M | −26.15% |
| Tokens, final attempts only | **44.49M** | 50.61M | −12.09% |
| Cumulative agent time | **11.75 h** | 13.09 h | −10.26% |

### Terminal-Bench 4.1

GPT-6-Astra, 63 executable tasks. Three tasks requiring H100 GPUs were excluded. The report gives Pass@1 only for this suite.

| Metric | AReaL-Harness v30.1 | Codex 0.166.0 | Difference |
|:---|---:|---:|---:|
| Pass@1 | **34/63 (53.97%)** | 32/63 (50.79%) | +2 tasks (+3.17 pp) |

### AReaL-Harness Bench v0.3

GPT-6.2-Astra, all 95 tasks. AReaL-Harness retried no tasks; Codex retried three.

| Metric | AReaL-Harness v30.1 | Codex 0.174.0 | Difference |
|:---|---:|---:|---:|
| Tasks solved | **77/95 (81.05%)** | **77/95 (81.05%)** | 0.00 pp |
| Tokens, including retries | **126.57M** | 194.55M | −34.94% |
| Tokens, final attempts only | **126.57M** | 178.63M | −29.14% |
| Cumulative task time | **18.31 h** | 21.56 h | −15.06% |

<details>
<summary>Task mix and measurement notes</summary>

- **Task mix.** The 95-task suite contains 28 original tasks and 67 from open-source benchmarks: 16 each from SWE-bench Pro V2, Terminal-Bench 4.1, FrontierHarness v1.1, and τ-bench (Retail and Airline combined), plus three from SpreadsheetBench 2 Verified. Weighting the five capability groups equally gives a mean pass rate of 71.67% for AReaL-Harness and 67.50% for Codex (+4.17 pp).
- **Tokens.** M means one million. Counts include the evaluated agent's input (including cached input) and output, without price weighting. Final-attempt totals count only the last attempt at each task. Usage by the τ-bench user simulator is accounted for separately.
- **Time.** Cumulative time sums individual task durations, even when tasks run in parallel. FrontierHarness sums time in the agent phase; the 95-task suite sums final-attempt wall times. Neither measures how long the whole batch took to finish.
- **Rounding.** Differences use the unrounded counts and durations, so they can differ slightly from calculations using the displayed figures.

</details>

## Working on long tasks

- **Keep a goal across turns.** Give a [Goal](../docs/guides/clients.en.md#goal-mode) an objective and a token budget. As history grows, Core can compact what it sends to the model while keeping the original conversation on disk.
- **Split work across agents.** Use [delegation](../docs/design/multi-agent.en.md) for individual assignments or a [Workgroup](../docs/guides/workgroups.en.md) for tasks with dependencies. Isolated workers can produce changes for review before they enter the shared workspace.
- **Inspect a run.** Export model requests, tool calls, and compaction events through [OpenTelemetry](../docs/guides/configuration.en.md#opentelemetry-trajectory-reporting) to see where a run spent time and tokens.
- **Bring your tools.** Connect an [MCP server](../docs/guides/mcp.en.md), add [hooks](../docs/guides/tools.en.md), or package reusable instructions as a [Skill](../docs/guides/skills.en.md).

## Roadmap

### October 2026 — Runtime foundations

[v0.1.0](https://github.com/areal-project/AReaL-Harness/releases/tag/v0.1.0) shipped with resumable terminal sessions and agents that could work in isolated workspaces. Later that month, we [used execution traces](../docs/benchmarks/reports/child-result-consumption.en.md) to find and fix a case where delivering a child agent’s result triggered an unnecessary model call.

### November 2026 — Using RSI to improve the harness

We began using an in-house recursive self-improvement (RSI) system to develop AReaL-Harness. By the [November 14 release of CLI/TUI v0.1.19](https://github.com/areal-project/AReaL-Harness/releases/tag/v0.1.19), the system could diagnose failures from run traces, propose patches, and use independent evaluations to decide which changes to keep.

In a separate [75-task study](https://github.com/areal-project/AReaL-Harness/blob/f7e0fb1b18281f9f7e6437f0e6f9df4c7e66d978/docs/benchmarks/reports/long-horizon75-execution-focus.en.md), we tested an optional execution policy with the model and budgets held fixed. Across 70 matched tasks, the median reductions were **about 10% in wall time** and **20% in total tokens**. Both settings earned full marks on all five repository tasks, and the mean score on 18 paired 3D modeling tasks rose from 69.72 to 72.22.

### December 2026 — Measuring long runs

With the model, task environment, and budget matched within each comparison, AReaL-Harness showed clear advantages in [long-task efficiency against Codex](#benchmark-results), [resource use against Claude Code](../docs/benchmarks/reports/perf-pro-five-report.en.md#all-attempts), and [browser-task scores against DeepSeek Harness](../docs/benchmarks/reports/standard122-execution-gap.en.md#platform-scores-with-equally-weighted-domains).

### Next — Open the RSI toolkit to everyone

We plan to release more RSI plugins and open the interfaces for trace analysis, patch generation, and evaluation. We want anyone to be able to build a self-improving agent: you choose the tasks, verifiers, and budget, and your agent learns from its own runs and tests each change on held-out tasks before adopting it.

## Contributing

[Open an issue](https://github.com/areal-project/AReaL-Harness/issues) to report a bug or discuss an idea. The [contributing guide](../CONTRIBUTING.en.md) covers local development and testing; please use the [security policy](../SECURITY.en.md) for vulnerability reports.

AReaL-Harness is licensed under [Apache 2.0](../LICENSE). It uses [cordis-rs](https://github.com/dshbox/cordis-rs) and draws on the Codex protocol and DeepSeek Harness plugin interfaces. See the [upstream references](../upstream/pins.json) for versions and attribution.
