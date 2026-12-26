import type {} from "@vitest/browser-playwright";
import { flushSync } from "react-dom";
import { BackendStatusNotice } from "../BackendStatusNotice.js";
import { toast } from "../state/toastBus.js";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { ApplicationIntlProvider } from "../i18n/IntlProvider.js";
import { QuitProgressProvider } from "../QuitProgressDialog.js";
import { StartupScreen } from "./StartupScreen.js";

vi.mock("../state/toastBus.js", () => ({ toast: vi.fn(), dismissToast: vi.fn() }));
const connection = {
  state: "unavailable",
  code: "migrationPending",
  recovery: "reconnect",
} as const;

vi.mock("./LazyWorkbenchSettings.js", () => ({ preloadWorkbenchSettings: () => {} }));

test("pending migration never offers destructive desktop recovery", async () => {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  try {
    root.render(
      <ApplicationIntlProvider>
        <QuitProgressProvider quitting={false}>
          <StartupScreen
            services={{} as never}
            state={{
              connection,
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
    await expect.element(page.getByRole("button", { name: /退出应用|Quit app/ })).toBeEnabled();
    expect(host.textContent).not.toMatch(/备份旧数据并全新开始|Back up old data & start fresh/);
  } finally {
    root.unmount();
    host.remove();
  }
});

test("startup owns migration recovery until the workbench is released", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const root = createRoot(document.createElement("main"));
  const render = (initialReleased: boolean) =>
    flushSync(() =>
      root.render(
        <ApplicationIntlProvider>
          <BackendStatusNotice
            initialReleased={initialReleased}
            connection={connection}
            pending={false}
            error=""
            onAction={vi.fn()}
          />
        </ApplicationIntlProvider>,
      ),
    );
  try {
    render(false);
    vi.advanceTimersByTime(8000);
    expect(toast).not.toHaveBeenCalled();
    render(true);
    vi.advanceTimersByTime(8000);
    expect(toast).toHaveBeenCalledTimes(1);
  } finally {
    root.unmount();
    vi.useRealTimers();
  }
});
