import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { QuitProgressProvider } from "../QuitProgressDialog.js";

vi.mock("../i18n/IntlProvider.js", () => ({
  useI18n: () => ({ t: (id: string) => id }),
  useZCodeIntl: () => ({ intl: { formatMessage: ({ id }: { id: string }) => id } }),
}));
vi.mock("./LazyWorkbenchSettings.js", () => ({ preloadWorkbenchSettings: () => {} }));

import { StartupScreen } from "./StartupScreen.js";

function renderStartup(overrides?: {
  connection?: { state: "connecting" | "ready" | "unavailable"; stage?: string; message?: string };
  lifecycle?: {
    supported: boolean;
    operations: [];
    recovery?: { canRecover: boolean; message: string; projects: [] };
  };
  lifecycleBlocked?: boolean;
  failed?: boolean;
  refreshing?: boolean;
  delayed?: boolean;
  quitting?: boolean;
  settingsPage?: ReturnType<typeof createElement>;
}) {
  return renderToStaticMarkup(
    <QuitProgressProvider quitting={overrides?.quitting ?? false}>
      <StartupScreen
        services={{ capabilities: { mutations: true, native: true, settings: [] } } as never}
        state={{
          connection: overrides?.connection ?? { state: "connecting", stage: "host" },
          lifecycle: overrides?.lifecycle,
          lifecycleBlocked: overrides?.lifecycleBlocked ?? false,
          delayed: overrides?.delayed ?? false,
          restoration: {
            failed: overrides?.failed ?? false,
            refreshing: overrides?.refreshing ?? false,
            error: "",
          },
          backend: { pending: false, error: "" },
        }}
        settingsPage={overrides?.settingsPage}
        onCloseSettings={() => {}}
        onSettings={() => {}}
        onRetry={() => {}}
        onBackendAction={() => {}}
        onQuit={() => {}}
      />
    </QuitProgressProvider>,
  );
}

it("shows clean loading without exposing internal stages or premature actions", () => {
  const html = renderStartup({ connection: { state: "connecting", stage: "host" } });
  expect(html).toContain('data-testid="startup-loading"');
  expect(html).toContain("AReaL Harness");
  expect(html).toContain("startup.loading");
  expect(html).toContain("startup-progress");
  expect(html).not.toContain("startup.elapsedHint");
  expect(html).not.toContain("startup.stage.");
  expect(html).not.toContain("startup.step.");
  expect(html).not.toContain("startup.reconnect");
  expect(html).not.toContain("startup.check");
  expect(html).not.toContain("startup.openSettings");
  expect(html).not.toContain("startup.quit");
});

it("keeps project and conversation preparation as loading", () => {
  expect(renderStartup({ connection: { state: "ready" }, refreshing: false })).toContain(
    "startup.loading",
  );
  expect(renderStartup({ connection: { state: "ready" }, refreshing: true })).toContain(
    "startup.loading",
  );
});

it("reveals concise delayed actions and folded diagnostics without verbose slow hint", () => {
  const html = renderStartup({ delayed: true });
  expect(html).toContain("startup.delayed");
  expect(html).not.toContain("startup.elapsedHint");
  expect(html).toContain("startup.reconnect");
  expect(html).toContain("startup.openSettings");
  expect(html).toContain("startup.quit");
  expect(html).toContain("startup.diagnostics");
  expect(html).toContain("bugReport.copySummary");
});

it("shows minimal quitting feedback immediately when quitting mid-startup", () => {
  const html = renderStartup({ delayed: true, quitting: true });
  expect(html).toContain('data-state="quitting"');
  expect(html).toContain("startup.quitting");
  expect(html).not.toContain("startup-progress");
  expect(html).not.toContain("startup.openSettings");
});

it("offers recovery only for a confirmed failure", () => {
  const html = renderStartup({ connection: { state: "unavailable", message: "failure detail" } });
  expect(html).toContain("startup.failed");
  expect(html).toContain("startup.reconnect");
  expect(html).toContain("recovery.checkSettings");
  expect(html).toContain("startup.quit");
  expect(html).toContain("failure detail");
  expect(html).not.toContain("startup-progress");
});

it("renders settings view with back button when settingsPage is active during startup", () => {
  const html = renderStartup({
    settingsPage: createElement("div", { "data-testid": "mock-settings" }, "SettingsBody"),
  });
  expect(html).toContain("startup.back");
  expect(html).toContain("SettingsBody");
});

it("prominently shows offline recovery hint and action when lifecycle recovery is available", () => {
  const html = renderStartup({
    connection: { state: "unavailable", message: "handoff unconfirmed" },
    lifecycle: {
      supported: false,
      operations: [],
      recovery: { canRecover: true, message: "recoverable offline handoff", projects: [] },
    },
    lifecycleBlocked: true,
  });
  expect(html).toContain("startup.failed");
  expect(html).toContain("startup.recoverHint");
  expect(html).toContain("startup.recover");
  expect(html).toContain("startup.check");
});
