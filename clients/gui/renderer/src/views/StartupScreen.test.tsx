import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import type { Snapshot } from "../services.js";
import { QuitProgressProvider } from "../QuitProgressDialog.js";

vi.mock("../i18n/IntlProvider.js", () => ({
  useI18n: () => ({ t: (id: string) => id }),
  useZCodeIntl: () => ({ intl: { formatMessage: ({ id }: { id: string }) => id } }),
}));
vi.mock("./LazyWorkbenchSettings.js", () => ({ preloadWorkbenchSettings: () => {} }));

import { StartupScreen } from "./StartupScreen.js";

function renderStartup(overrides?: {
  connection?: Snapshot["connection"];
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
  backendPending?: boolean;
  backendError?: string;
  settingsPage?: ReturnType<typeof createElement>;
}) {
  return renderToStaticMarkup(
    <QuitProgressProvider quitting={overrides?.quitting ?? false}>
      <StartupScreen
        services={
          {
            archiveGuiData: vi.fn(),
            capabilities: { mutations: true, native: true, settings: [] },
          } as never
        }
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
          backend: {
            pending: overrides?.backendPending ?? false,
            error: overrides?.backendError ?? "",
          },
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
  expect(html).not.toContain("startup.loading");
  expect(html).not.toContain("startup-progress");
  expect(html).not.toContain("startup.elapsedHint");
  expect(html).not.toContain("startup.stage.");
  expect(html).not.toContain("startup.step.");
  expect(html).not.toContain("startup.reconnect");
  expect(html).not.toContain("startup.check");
  expect(html).not.toContain("startup.openSettings");
  expect(html).not.toContain("startup.quit");
});

it("keeps the shell quiet during project and conversation preparation", () => {
  expect(renderStartup({ connection: { state: "ready" }, refreshing: false })).not.toContain(
    "startup.loading",
  );
  expect(renderStartup({ connection: { state: "ready" }, refreshing: true })).not.toContain(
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
  expect(html).toContain('<p class="startup-status">failure detail</p>');
  expect(html).not.toContain("startup-progress");
});

it("keeps quit clickable while startup reconnect action is pending", () => {
  const html = renderStartup({ delayed: true, backendPending: true });
  expect(html).toContain("startup.delayed");
  const quitButton = html.match(/<button[^>]*>startup\.quit<\/button>/)?.[0] ?? "";
  expect(quitButton).toBeTruthy();
  expect(quitButton).not.toContain('disabled=""');
  expect(quitButton).not.toContain('data-disabled=""');
});

it("renders settings view with back button when settingsPage is active during startup", () => {
  const html = renderStartup({
    settingsPage: createElement("div", { "data-testid": "mock-settings" }, "SettingsBody"),
  });
  expect(html).toContain("startup.back");
  expect(html).toContain("SettingsBody");
});

it("only offers a fresh start for a confirmed desktop source failure", () => {
  const connection = {
    state: "unavailable" as const,
    code: "migrationPending",
    message: "source import required",
  };
  const unavailable = renderStartup({ connection, delayed: true });
  expect(unavailable).not.toContain("startup.archive");
  expect(unavailable).toContain("recovery.checkSettings");
  const html = renderStartup({
    connection: { ...connection, recovery: "archiveGuiData" },
    delayed: true,
  });
  expect(html).toContain("startup.archive");
  expect(html).not.toContain("startup.delayed");
  expect(html).toContain("startup.reconnect");
  expect(html).toContain("startup.quit");
  expect(renderStartup({ connection: { ...connection, code: "DISCONNECTED" } })).not.toContain(
    "startup.archive",
  );
  expect(
    renderStartup({ connection: { state: "ready" }, delayed: true, backendError: "offline" }),
  ).toContain("startup.failed");
});

it("keeps raw connection codes out of startup guidance and credentials out of details", () => {
  const html = renderStartup({
    connection: {
      state: "unavailable",
      message: "INVALID_PARAMS: Authorization: Bearer private-value",
    },
  });
  expect(html).not.toContain("private-value");
  expect(html).not.toContain("INVALID_PARAMS:");
  expect(html).toContain("errors.redacted");
});
