import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { playwright } from "@vitest/browser-playwright";
import { buildChromiumLaunchOptions } from "./scripts/support/test-browser-launch.mjs";

const renderer = createRequire(new URL("./renderer/package.json", import.meta.url));
const { default: tailwind } = await import(renderer.resolve("@tailwindcss/vite"));

export default defineConfig({
  plugins: [tailwind()],
  resolve: {
    alias: {
      "ui-browser-style": fileURLToPath(
        new URL("./renderer/src/design-system/library-example.css", import.meta.url),
      ),
    },
  },
  define: { __LINUX__: process.platform === "linux" },
  test: {
    include: ["packages/ui/src/**/*.browser.test.tsx"],
    browser: {
      enabled: true,
      headless: true,
      provider: playwright({ launchOptions: buildChromiumLaunchOptions() }),
      instances: [{ browser: "chromium" }],
    },
  },
});
