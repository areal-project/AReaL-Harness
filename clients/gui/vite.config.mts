import { defineConfig } from "vite-plus";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./renderer/src", import.meta.url)) } },
  test: {
    include: [
      "renderer/src/**/*.test.{ts,tsx}",
      "packages/{ui-web,harness-ui,ui-contracts,ui-tokens}/src/**/*.test.{ts,tsx}",
      "oxlint-plugin-areal/**/*.test.ts",
    ],
    exclude: ["**/*.browser.test.tsx"],
    environment: "node",
  },
  lint: {
    categories: { correctness: "error" },
    jsPlugins: ["./oxlint-plugin-areal/index.ts"],
    rules: {
      "areal/require-suppression-reason": "error",
      "areal/no-silent-catch-fallback": "error",
    },
    overrides: [
      {
        files: [
          "**/*.{tsx,jsx}",
          "renderer/src/**/*.{ts,js}",
          "packages/*/src/**/*.{ts,js}",
          "app/src/**/*.{ts,js}",
        ],
        rules: { "areal/valid-layout-role": "error" },
      },
      {
        files: ["scripts/**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}"],
        excludeFiles: ["scripts/support/test-browser-launch.mjs"],
        rules: { "areal/no-raw-chromium-launch": "error" },
      },
      {
        files: ["**/*.{test,spec}.{js,jsx,cjs,mjs,ts,tsx,cts,mts}"],
        excludeFiles: ["**/vendor/**"],
        rules: { "areal/no-disabled-test": "error" },
      },
      {
        files: ["renderer/src/**/*.{ts,tsx}"],
        rules: { "areal/no-unchecked-array-method": "warn" },
      },
      {
        files: ["scripts/**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}"],
        rules: { "areal/no-async-wait-for-function": "error" },
      },
      {
        // 所有验收脚本必须走共享 host-transport-barrier，不得自行 monkey-patch ServiceConnection/WebSocket 原型。
        files: ["scripts/**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}"],
        excludeFiles: ["scripts/support/host-transport-barrier.mjs", "scripts/history-smoke.mjs"],
        rules: { "areal/no-smoke-transport-patch": "error" },
      },
      {
        // 禁止验收脚本把 package.json exports 动态抓取进 Vite optimizeDeps，避免 JSON 与通配符子路径破坏冷启动预构建。
        files: ["scripts/**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}"],
        rules: { "areal/no-smoke-exports-scrape": "error" },
      },
      {
        // 禁止验收脚本直接从 vite / vite-plus 导入 createServer，统一经 createRendererSmokeServer 管理预构建与冷缓存隔离。
        files: ["scripts/**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}"],
        excludeFiles: ["scripts/support/vite-smoke-server.mjs"],
        rules: { "areal/no-direct-vite-smoke-server": "error" },
      },
      {
        files: [
          "renderer/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}",
          "packages/{app,client,remote,remote-client,ui-web,ui-contracts,ui-tokens,harness-ui}/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}",
        ],
        rules: { "areal/no-renderer-desktop-bridge": "error" },
      },
      {
        files: [
          "renderer/src/**/*.{js,jsx,ts,tsx}",
          "packages/{ui-web,harness-ui,ui-contracts,ui-tokens}/src/**/*.{js,jsx,ts,tsx}",
        ],
        excludeFiles: ["packages/ui-web/src/lib/observe-resize.ts"],
        rules: { "areal/no-raw-resize-observer": "error" },
      },
      {
        // R-CHECK-023：禁止新增裸 setTimeout/setInterval/requestIdleCallback；受控调度原语放行，存量文件冻结并随改动逐步清零。
        files: [
          "renderer/src/**/*.{js,jsx,ts,tsx}",
          "packages/{ui-web,harness-ui,ui-contracts,ui-tokens}/src/**/*.{js,jsx,ts,tsx}",
        ],
        excludeFiles: [
          "renderer/src/**/*.test.{js,jsx,ts,tsx}",
          "packages/{ui-web,harness-ui,ui-contracts,ui-tokens}/src/**/*.test.{js,jsx,ts,tsx}",
          "renderer/src/design-system/**",
          // 受控调度原语白名单
          "packages/ui-web/src/lib/delayed-visibility.ts",
          "renderer/src/lib/scheduleIdle.ts",
          "renderer/src/lib/trajectory-polling.ts",
          "renderer/src/lib/usePolling.ts",
          "renderer/src/lib/useTransientFlag.ts",
          // 存量冻结清单（只减不增；App.tsx、HostServiceSettings.tsx、BotInspectorPane/BotServicesView/BotOAuthConnectorCard 已清零）
          "packages/harness-ui/src/workbench/popover-sidebar/popover-sidebar.tsx",
          "renderer/src/AgentsPane.tsx",
          "renderer/src/BackendStatusNotice.tsx",
          "renderer/src/BrowserHostAuthStatus.tsx",
          "renderer/src/ComposerSkills.tsx",
          "renderer/src/ConversationStatusCard.tsx",
          "renderer/src/DraftComposer.tsx",
          "renderer/src/ExecutionsPane.tsx",
          "renderer/src/Goal.tsx",
          "renderer/src/Inbox.tsx",
          "renderer/src/LexicalChatInput.tsx",
          "renderer/src/MessageActions.tsx",
          "renderer/src/ModelTrajectoryPane.tsx",
          "renderer/src/Preview.tsx",
          "renderer/src/ProcessesPane.tsx",
          "renderer/src/QuitProgressDialog.tsx",
          "renderer/src/SlashCommandPlugin.tsx",
          "renderer/src/TaskCenter.tsx",
          "renderer/src/TaskDraft.tsx",
          "renderer/src/TaskRunConversations.tsx",
          "renderer/src/TurnElapsed.tsx",
          "renderer/src/UserFeedback.tsx",
          "renderer/src/UserMessageBody.tsx",
          "renderer/src/WorkgroupsPane.tsx",
          "renderer/src/app-shell/SidePaneTabOverview.tsx",
          "renderer/src/app-shell/useBrowserWorkspace.ts",
          "renderer/src/bots/BotAuthGate.tsx",
          "renderer/src/bots/BotMessages.tsx",
          "renderer/src/bots/BotsWorkspace.tsx",
          "renderer/src/bots/useBotsWorkspace.ts",
          "renderer/src/browser-host-bootstrap.ts",
          "renderer/src/composerDraftStorage.js",
          "renderer/src/contextUsage.ts",
          "renderer/src/desktop-session-cache.ts",
          "renderer/src/errors/autoReconcile.ts",
          "renderer/src/host-auxiliary-reads.ts",
          "renderer/src/host-services.ts",
          "renderer/src/host-task-directory.ts",
          "renderer/src/host-workbench.ts",
          "renderer/src/prompt-editor/ChatPromptEditor.tsx",
          "renderer/src/prompt-editor/usePromptEditorDragState.ts",
          "renderer/src/readingViews.ts",
          "renderer/src/settings/ChatGPTSubscription.tsx",
          "renderer/src/settings/MobileAddDevice.tsx",
          "renderer/src/settings/MobileSettings.tsx",
          "renderer/src/settings/ServiceStatusSettings.tsx",
          "renderer/src/settings/UsageDashboard.tsx",
          "renderer/src/snapshots/animation.ts",
          "renderer/src/state/resourceDraft.ts",
          "renderer/src/state/useConversationObservation.ts",
          "renderer/src/state/useSessionNavigation.ts",
          "renderer/src/state/useStartupPresentation.ts",
          "renderer/src/terminal/TerminalPane.tsx",
          "renderer/src/terminal/TerminalSession.tsx",
          "renderer/src/terminal/coreTerminalService.ts",
          "renderer/src/user-feedback-status.ts",
          "renderer/src/views/ConversationWorkspace.tsx",
          "renderer/src/views/StartupScreen.tsx",
          "renderer/src/views/TaskResourcesPopover.tsx",
          "renderer/src/workspace-file-tree/WorkspaceFileTree.tsx",
        ],
        rules: { "areal/no-raw-timer": "error" },
      },
      {
        // R-CHECK-019：折叠只由共享组件拥有。
        files: [
          "renderer/src/**/*.{jsx,tsx}",
          "packages/{ui-web,harness-ui,ui-contracts,ui-tokens}/src/**/*.{jsx,tsx}",
        ],
        excludeFiles: [
          "renderer/src/design-system/**",
          "packages/ui-web/src/components/disclosure/**",
        ],
        rules: { "areal/no-raw-disclosure": "error" },
      },
      {
        // R-CHECK-021：悬停提示走共享 Tooltip；过渡只列具体属性。
        files: ["renderer/src/**/*.{jsx,tsx}", "packages/*/src/**/*.{js,jsx,ts,tsx}"],
        rules: { "areal/no-native-title": "error", "areal/no-transition-all": "error" },
      },
      {
        // IndexedDB 写/删事务的 onabort/onerror 不得静默 resolve() 吞掉失败。
        files: ["renderer/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"],
        rules: { "areal/no-silent-idb-tx-abort": "error" },
      },
      {
        // 禁止新增无法捕获 React 渲染异常的函数式 *ErrorBoundary 空壳；LexicalChatInput.tsx 的存量空壳随逃生舱分支合并清零。
        files: [
          "renderer/src/**/*.{jsx,tsx}",
          "packages/{ui-web,harness-ui,ui-contracts,ui-tokens}/src/**/*.{jsx,tsx}",
        ],
        excludeFiles: ["renderer/src/LexicalChatInput.tsx"],
        rules: { "areal/no-functional-error-boundary": "error" },
      },
      {
        // R-CHECK-022：restyle 基线已清零，直接前移到每次 vp check（pre-commit 与 CI gui-check）拦截对 @areal/ui-web 组件的样式改写。
        files: ["renderer/src/**/*.{jsx,tsx}"],
        excludeFiles: ["renderer/src/design-system/**", "renderer/src/**/*.test.{jsx,tsx}"],
        rules: { "areal/no-restyle": "error" },
      },
      {
        // 禁止在条件分支或早返回之后调用 React Hooks（见 6d909f009），同时保留经典 React 正确性检查。
        files: [
          "renderer/src/**/*.{js,jsx,ts,tsx}",
          "packages/{ui-web,harness-ui,ui-contracts,ui-tokens}/src/**/*.{js,jsx,ts,tsx}",
        ],
        plugins: ["react"],
        rules: {
          "react/rules-of-hooks": "error",
          // 尚未启用 React Compiler，关闭高存量编译器规则与旧依赖数组债务，保留核心 React 正确性门禁。
          "react/exhaustive-deps": "off",
          "react/immutability": "off",
          "react/no-children-prop": "off",
          "react/preserve-manual-memoization": "off",
          "react/purity": "off",
          "react/refs": "off",
          "react/set-state-in-effect": "off",
          "react/use-memo": "off",
        },
      },
    ],
    settings: {
      "jsx-a11y": {
        components: {
          Input: "input",
          Textarea: "textarea",
        },
      },
    },
    ignorePatterns: ["**/dist/**", "**/vendor/**", "**/generated/**", "renderer/public/**"],
  },
  fmt: {
    ignorePatterns: [
      // 第三方资产保持原始摘要，文件完整性由公开分发检查验证。
      "packages/workbench/assets/builtin-skills/**",
      "**/dist/**",
      "**/vendor/**",
      "**/generated/**",
      "renderer/public/**",
      "pnpm-lock.yaml",
      "patches/**",
      "**/*.md",
    ],
    sortPackageJson: false,
    tabWidth: 2,
  },
  run: {
    cache: { scripts: false, tasks: true },
    tasks: {
      "ui-build": {
        command:
          "pnpm --filter @areal/ui-tokens build && pnpm --filter @areal/ui-contracts build && pnpm --filter @areal/ui-web build && pnpm --filter @areal/harness-ui build && node scripts/ui-documents.mts",
        cache: {
          input: [
            { pattern: "scripts/ui-documents.mts", base: "workspace" },
            { pattern: "design-system/registry.json", base: "workspace" },
            {
              pattern: "packages/{ui-web,ui-tokens,ui-contracts,harness-ui}/src/**",
              base: "workspace",
            },
            {
              pattern: "packages/{ui-web,ui-tokens,ui-contracts,harness-ui}/scripts/**",
              base: "workspace",
            },
            {
              pattern: "packages/{ui-web,ui-tokens,ui-contracts,harness-ui}/skills/**",
              base: "workspace",
            },
            {
              pattern: "packages/{ui-web,ui-tokens,ui-contracts,harness-ui}/*.json",
              base: "workspace",
            },
            {
              pattern: "packages/{ui-web,ui-tokens,ui-contracts,harness-ui}/*.md",
              base: "workspace",
            },
            { pattern: "pnpm-lock.yaml", base: "workspace" },
          ],
          output: [
            {
              pattern: "packages/{ui-web,ui-tokens,ui-contracts,harness-ui}/dist/**",
              base: "workspace",
            },
          ],
        },
      },
      "browser-automation-build": {
        command: "node scripts/build.mjs",
        cwd: "packages/browser-automation",
        cache: {
          input: [
            { pattern: "packages/browser-automation/src/**", base: "workspace" },
            {
              pattern: "packages/browser-automation/scripts/build.mjs",
              base: "workspace",
            },
            { pattern: "packages/browser-automation/*.json", base: "workspace" },
            { pattern: "pnpm-lock.yaml", base: "workspace" },
          ],
          output: [{ pattern: "packages/browser-automation/dist/**", base: "workspace" }],
        },
      },
      "browser-data-build": {
        command: "node scripts/build.mjs",
        cwd: "packages/browser-data",
        cache: {
          input: [
            { pattern: "packages/browser-data/src/**", base: "workspace" },
            { pattern: "packages/browser-data/scripts/build.mjs", base: "workspace" },
            { pattern: "packages/browser-data/*.json", base: "workspace" },
            { pattern: "pnpm-lock.yaml", base: "workspace" },
          ],
          output: [{ pattern: "packages/browser-data/dist/**", base: "workspace" }],
        },
      },
      "client-node-build": {
        command: "pnpm run build",
        cwd: "packages/client",
        cache: {
          input: [
            { auto: true },
            { pattern: "packages/client/src/node/*.ts", base: "workspace" },
            { pattern: "packages/client/scripts/build.mts", base: "workspace" },
            { pattern: "packages/client/package.json", base: "workspace" },
            { pattern: "pnpm-lock.yaml", base: "workspace" },
          ],
          output: [{ pattern: "packages/client/dist/node/**", base: "workspace" }],
        },
      },
      "workbench-build": {
        command: "pnpm run build",
        cwd: "packages/workbench",
        cache: {
          input: [
            { auto: true },
            { pattern: "packages/workbench/client/**/*.ts", base: "workspace" },
            { pattern: "packages/workbench/package.json", base: "workspace" },
            { pattern: "pnpm-lock.yaml", base: "workspace" },
          ],
          output: [{ pattern: "packages/workbench/dist/**", base: "workspace" }],
        },
      },
      "desktop-build": {
        command: 'node -e ""',
        dependsOn: ["browser-automation-build", "browser-data-build", "snapshots-build"],
        cache: false,
      },
      "snapshots-build": {
        command: "node scripts/build-snapshots.mjs",
        dependsOn: ["client-node-build", "workbench-build"],
        cache: false,
      },
      "build-suite": {
        command: "vp build",
        cwd: "renderer",
        dependsOn: ["ui-build", "desktop-build"],
        cache: false,
      },
      "design-build": {
        command: "vp build --mode design-system",
        cwd: "renderer",
        dependsOn: ["ui-build", "client-node-build", "workbench-build"],
        cache: false,
      },
      "verify-suite": {
        command: [
          "pnpm health",
          "pnpm contracts:check",
          "pnpm run verify:ui",
          "node scripts/verify-public.mjs",
          "node scripts/verify-i18n.mjs",
          "node scripts/test-manifest.mjs",
          "node scripts/design-system-audit.mjs",
          "node scripts/a11y-lint.mjs",
          "node --test scripts/conversation-content.test.mjs scripts/activity-runs.test.mjs scripts/bundle.test.mjs scripts/provider-affinity.test.mjs scripts/side-restore.test.mjs scripts/operation-contract.test.cjs scripts/side-model-intent.test.mjs scripts/core-read-recovery.test.mjs scripts/bounded-history-client.test.mjs scripts/backend-status.test.mjs scripts/system-proxy.test.mjs scripts/history.test.mjs scripts/macos-signing-paths.test.mjs scripts/application-cleanup.test.mjs scripts/feedback.test.mjs",
          "pnpm test:worktree",
          "pnpm test:health",
          "pnpm test:manifest",
          "pnpm test:unit",
        ],
        dependsOn: ["ui-build", "desktop-build"],
        cache: false,
      },
      // CI 专用：排除已在 gui-health、gui-design-contracts 与 gui-portable 中独立执行的检查，避免重复双跑。
      "verify-ci-suite": {
        command: [
          "pnpm contracts:check",
          "node scripts/verify-public.mjs",
          "node scripts/verify-i18n.mjs",
          "node scripts/test-manifest.mjs",
          "node --test scripts/conversation-content.test.mjs scripts/activity-runs.test.mjs scripts/bundle.test.mjs scripts/provider-affinity.test.mjs scripts/side-restore.test.mjs scripts/operation-contract.test.cjs scripts/side-model-intent.test.mjs scripts/bounded-history-client.test.mjs scripts/backend-status.test.mjs scripts/system-proxy.test.mjs scripts/history.test.mjs scripts/macos-signing-paths.test.mjs scripts/feedback.test.mjs",
        ],
        dependsOn: ["ui-build", "desktop-build"],
        cache: false,
      },
      "design-suite": {
        command: [
          "pnpm run verify:ui",
          "node --test scripts/design-system-catalog.test.mjs scripts/design-system-changes.test.mjs scripts/design-system-accessibility.test.mjs scripts/a11y-lint.test.mjs scripts/popup-anchor-lint.test.mjs scripts/design-system-baseline.test.mjs scripts/design-verified.test.mjs scripts/activity-runs.test.mjs scripts/motion-lint.test.mjs scripts/layers-lint.test.mjs scripts/terms-lint.test.mjs scripts/ui-guardrails-lint.test.mjs scripts/design-health-report.test.mjs",
          "node scripts/design-system-audit.mjs",
          "node scripts/a11y-lint.mjs",
          "node scripts/restyle-lint.mjs",
          "node scripts/ui-guardrails-lint.mjs",
          "node scripts/popup-anchor-lint.mjs",
          "node scripts/motion-lint.mjs",
          "node scripts/layers-lint.mjs",
          "node scripts/terms-lint.mjs",
          "node scripts/design-rules.mjs",
          "node scripts/design-generated.mjs",
          "node scripts/design-verified.mjs",
        ],
        dependsOn: ["ui-build"],
        cache: false,
      },
      "types-suite": {
        command: [
          "pnpm --filter @areal/gui-renderer typecheck",
          "pnpm --filter @areal/gui-renderer exec tsc --ignoreConfig --project ../app/tsconfig.json",
          "pnpm --filter @areal/gui-renderer exec tsc --ignoreConfig --allowJs --checkJs --noEmit --skipLibCheck --target ES2022 --module NodeNext ../packages/workbench/client/desktop-contract.ts",
        ],
        dependsOn: ["ui-build", "snapshots-build"],
        cache: false,
      },
    },
  },
});
