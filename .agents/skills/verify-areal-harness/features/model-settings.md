# Settings and model configuration

Settings lets a user open the centered Settings modal from the application rail, inspect and edit model providers and available models, switch appearance preferences (theme and font sizes), close back to the active conversation without losing drafts, and inspect the redacted effective configuration from the CLI.

## Sub-features

- `settings-open-close` opens the Settings modal from the application rail and returns to the active conversation cleanly via `返回应用` or `Escape`.
- `settings-models-view` opens `模型设置`, lists configured providers (`fixture`), displays enabled models (`fixture`, `fixture-alt`), and tests connection against the local SSE endpoint.
- `settings-appearance` opens `外观` and toggles theme/font preferences with immediate DOM effect.
- `settings-cli-config` runs `areal config show` against the isolated `config.toml` and verifies redacted effective configuration output.

## How to get to it (user POV)

- Click the `设置` button at the bottom of the left application rail (`nav[aria-label="应用导航"]`).
- From the Composer model picker when no models are configured, follow the link to `设置 > 模型设置`.
- Run `areal config show` in a terminal to validate and inspect the effective configuration.

## Driving it with verify-env

Preconditions:

- Baseline isolated instance is healthy (`verify-env.mjs doctor` passed) and the browser is authenticated to `<origin>/`.

- **Open Settings modal.** Click `button[aria-label*="设置"]` in the application rail. A `role="dialog"` with `aria-label="设置"` opens and `.settings-navigation-item` items are visible.
- **Inspect Model Settings.** Click the navigation item named `模型设置`. The provider catalog (`aria-label="服务商目录"` / provider list) shows `fixture`, and the model list shows `fixture` and `fixture-alt` enabled.
- **Test model connection.** Locate the test button for model `fixture` (accessible label matching `测试.*fixture` or `Test.*fixture`) and click it. The local SSE server receives `Reply with OK.` and returns `OK`, and the UI displays a passing connection result without errors.
- **Inspect Appearance settings.** Click the navigation item named `外观`. Verify theme and font-size controls render cleanly without horizontal overflow.
- **Return to Workbench.** Click `button[aria-label="返回应用"]` (or press `Escape`). The Settings dialog closes and `[data-testid="chat-input"]` is active again.
- **CLI configuration check.** Run `.agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/verify-env.mjs cli --session <sessionFile> -- config show`. Exit code is `0` and stdout is JSON showing `model.provider === "fixture"` and `model.name === "fixture"` with no plaintext secret values.
- **Proof.** Capture `<evidenceDir>/settings-models.png`, `<evidenceDir>/settings-models.aria.txt`, CLI `areal config show` stdout/exit code, and `verify-env.mjs model-log` showing the `Reply with OK.` probe.

## Gotchas

- API keys in Model Settings are masked by default; never copy revealed credentials into screenshots, logs, or evidence files.
- Full credential hot-apply, invalid-key rejection, and macOS Keychain storage require the dedicated Electron regression suite (`pnpm --dir clients/gui run test:model-selection`).
- Switching tabs while a provider draft has unsaved changes triggers the unsaved-changes guard; save or discard explicitly before navigating away.
