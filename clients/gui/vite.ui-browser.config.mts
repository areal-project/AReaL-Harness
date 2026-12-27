import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { defineConfig, searchForWorkspaceRoot } from "vite-plus";
import { playwright } from "@vitest/browser-playwright";
import type { LaunchOptions } from "playwright";

const renderer = createRequire(new URL("./renderer/package.json", import.meta.url));
const { default: tailwind } = await import(renderer.resolve("@tailwindcss/vite"));

const browserTests = [
  "renderer/src/views/StartupScreen.browser.test.tsx",
  "renderer/src/StandaloneSurface.browser.test.tsx",
  "renderer/src/settings/PluginSkillsPage.browser.test.tsx",
  "renderer/src/composer/ComposerTurn.browser.test.tsx",
  "renderer/src/SideChatSession.browser.test.tsx",
  "renderer/src/features/code/ConfiguredDiffViewer.browser.test.tsx",
  "renderer/src/task-center/TaskCenterRedesign.browser.test.tsx",
  "packages/ui-web/src/**/*.browser.test.tsx",
  "packages/harness-ui/src/**/*.browser.test.tsx",
];

export function uiBrowserConfig(launchOptions: LaunchOptions) {
  // 浏览器 CI 收集隔离的 TMPDIR，只为截图开放附件子目录，避免污染源码输入。
  const ciAttachments = process.env.GITHUB_ACTIONS
    ? join(tmpdir(), "vitest-attachments")
    : undefined;
  return defineConfig({
    plugins: [tailwind()],
    server: ciAttachments
      ? { fs: { allow: [searchForWorkspaceRoot(process.cwd()), ciAttachments] } }
      : undefined,
    resolve: {
      alias: { "@": fileURLToPath(new URL("./renderer/src", import.meta.url)) },
      dedupe: ["react", "react-dom"],
    },
    optimizeDeps: { entries: browserTests },
    define: { __LINUX__: process.platform === "linux" },
    test: {
      attachmentsDir: ciAttachments ?? "test-results/vitest-attachments",
      setupFiles: ["./renderer/src/design-system/library-example.css"],
      reporters: ["verbose"],
      include: browserTests,
      browser: {
        enabled: true,
        headless: true,
        provider: playwright({ launchOptions }),
        instances: [{ browser: "chromium" }],
      },
    },
  });
}

export default defineConfig(async () => {
  // 独立运行时由外部入口注入启动参数，只有仓库默认入口加载 GUI 适配器。
  const adapter = new URL("./scripts/support/test-browser-launch.mjs", import.meta.url);
  const { buildChromiumLaunchOptions } = await import(adapter.href);
  return uiBrowserConfig(buildChromiumLaunchOptions());
});
