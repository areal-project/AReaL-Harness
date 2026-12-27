# Browser automation

This package connects implemented ZCode IAB commands at revision `3c5b227649371507ddc4eb46ac5133afe6db1cab` to AReaL Core approval and the existing Preview. The source is [zai-org/ZCode](https://github.com/zai-org/ZCode). [中文](README.md).

`src/upstream/browser` retains the executor's complete 16-file dependency closure, the WebM recorder and transparent-window screenshot bootstrap. `src/upstream/schema` retains the strict runtime schemas. `recordingScenario.ts` extracts BrowserGuestManager's recording action algorithms. `UPSTREAM.json` records original SHA-256 hashes, source paths and adaptations. See `LICENSE-ZCODE` for Apache-2.0 and `NOTICE` for attribution.

## Execution boundary

Host BrowserService owns page leases, input control and grants. The pinned worker routes tools through `modeBTools.ts`, validates nested requests in `modeBCommands.ts` and uses the same guarded capture for preview and saved pixels. The upstream schema is retained for input validation. There is no Electron target executor in the application.

The driver exercises 47 names. Arbitrary JavaScript evaluation and all three recording methods are refused pending owner confirmation. A Playwright action cannot bypass this restriction. Browser profiles persist per workspace. Chrome import is retired.

Run `pnpm run build`, `pnpm run check` and `pnpm run acceptance:mode-b`. Use `pnpm run acceptance:headed` for the screen matrix and focus checks. From the GUI directory run `pnpm run test:automation --suite browser` with AREAL_TEST_BIN_DIR pointing to the debug workspace binaries.
