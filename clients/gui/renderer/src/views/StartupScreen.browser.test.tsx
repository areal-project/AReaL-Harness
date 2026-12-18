import type {} from "@vitest/browser-playwright";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { ApplicationIntlProvider } from "../i18n/IntlProvider.js";
import { QuitProgressProvider } from "../QuitProgressDialog.js";
import { StartupScreen } from "./StartupScreen.js";

vi.mock("./LazyWorkbenchSettings.js", () => ({ preloadWorkbenchSettings: () => {} }));

test("archive stays busy until the desktop responds and enables retry on failure", async () => {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  let fail!: (error: Error) => void;
  const archiveGuiData = vi.fn(
    () =>
      new Promise<void>((_, reject) => {
        fail = reject;
      }),
  );
  try {
    root.render(
      <ApplicationIntlProvider>
        <QuitProgressProvider quitting={false}>
          <StartupScreen
            services={{ archiveGuiData } as never}
            state={{
              connection: { state: "unavailable", code: "migrationPending" },
              lifecycle: undefined,
              lifecycleBlocked: false,
              delayed: true,
              restoration: { failed: false, refreshing: false, error: "" },
              backend: { pending: false, error: "" },
            }}
            onCloseSettings={vi.fn()}
            onSettings={vi.fn()}
            onRetry={vi.fn()}
            onBackendAction={vi.fn()}
            onQuit={vi.fn()}
          />
        </QuitProgressProvider>
      </ApplicationIntlProvider>,
    );
    const button = page.getByRole("button", {
      name: /备份旧数据并全新开始|Back up old data & start fresh/,
    });
    await button.click();
    expect(archiveGuiData).toHaveBeenCalledExactlyOnceWith();
    await expect
      .element(page.getByRole("button", { name: /正在备份并启动|Backing up and starting/ }))
      .toBeDisabled();
    fail(new Error("EACCES"));
    await expect.element(page.getByRole("alert")).toBeVisible();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(
      /未能完成备份|Couldn’t finish backing up/,
    );
    await expect.element(button).toBeEnabled();
  } finally {
    root.unmount();
    host.remove();
  }
});
