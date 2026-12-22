[中文](README.md) | **English**

# AReaL-Harness
<strong>A modular framework for tool execution and multi-agent collaboration</strong>

AReaL-Harness runs tool-using agents in a local workspace and keeps their conversation history across sessions. The [project README](.github/README.md) introduces the harness, shows [how the components fit together](.github/README.md#architecture), and reports [task outcomes, token use, and time against Codex](.github/README.md#benchmark-results).

> **Upgrading from v0.1.32 or earlier?** From v0.1.33, run `areal-harness` and update your scripts.<br>
> Use the new release’s installer, even if the old CLI already upgraded the bundle. Homebrew users should run `brew upgrade --formula areal-project/tap/areal`.<br>
> Check `command -v areal-harness`. The version line still reads `areal <version>`, and your data stays in `~/.areal`.

## Find a guide

| To… | Start here |
|:---|:---|
| Run your first agent | [Quickstart](.github/README.md#quickstart) · [Installation and supported platforms](docs/guides/installation.en.md) |
| Build from source and verify without a model key | [Developer quickstart](docs/guides/quickstart.en.md) |
| Use the terminal, desktop, or web interface | [CLI, TUI, and web](docs/guides/clients.en.md) · [Desktop](clients/gui/README.en.md) |
| Configure a model or change tool permissions | [Configuration](docs/guides/configuration.en.md) · [Runtime deployment](docs/guides/runtime.en.md) |
| Add tools or reusable instructions | [Tools and hooks](docs/guides/tools.en.md) · [MCP](docs/guides/mcp.en.md) · [Skills](docs/guides/skills.en.md) |
| Coordinate work across agents | [Delegation](docs/design/multi-agent.en.md) · [Workgroups](docs/guides/workgroups.en.md) |
| Integrate with an application | [Host API](docs/api/host.en.md) · [Core API](docs/api/core.en.md) · [Runtime API](docs/api/runtime.en.md) · [TypeScript SDK](docs/api/typescript-sdk.en.md) |
| Run or interpret an evaluation | [Benchmark guide](docs/benchmarks/README.en.md) · [Methodology](docs/benchmarks/methodology.en.md) |

<details>
<summary>Terminal UI preview</summary>

![Terminal session showing the conversation, task plan, and input area](docs/assets/tui.png)

</details>

Browse the [documentation index](docs/README.en.md) or [capabilities and limitations](docs/features.en.md) for the current scope. For changes and issue reports, see [Contributing](CONTRIBUTING.en.md) and the [security policy](SECURITY.en.md).

[Apache License 2.0](LICENSE) · [Upstream references](upstream/pins.json)
