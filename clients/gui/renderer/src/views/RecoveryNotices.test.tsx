import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { RecoveryNotices } from "./RecoveryNotices.js";

const actions = vi.hoisted(() => new Map<string, () => void>());
vi.mock("../i18n/IntlProvider.js", () => ({ useI18n: () => ({ t: (id: string) => id }) }));
vi.mock("../QuitProgressDialog.js", () => ({ useIsQuitting: () => false }));
vi.mock("../FeedbackNotice.js", () => ({
  FeedbackNotice: ({ actions }: { actions: ReactNode }) => <>{actions}</>,
}));
vi.mock("@areal/ui-web", async (original) => {
  const ui = await original<typeof import("@areal/ui-web")>();
  return {
    ...ui,
    Button: (props: { children: string; onClick: () => void; variant: "ghost" }) => {
      actions.set(props.children, props.onClick);
      return <ui.Button {...props} />;
    },
  };
});

it.each([
  ["CLOUD_AUTH_REJECTED", "Cloud"],
  ["AUTH_REQUIRED", "providers"],
  ["CONFIG_INVALID", "session"],
])("keeps manual recovery next to settings for %s", (code, tab) => {
  actions.clear();
  const retryRestoration = vi.fn(),
    setSettingsOpen = vi.fn(),
    setSettingsTab = vi.fn();
  const cloud = tab === "Cloud";
  const html = renderToStaticMarkup(
    <RecoveryNotices
      recovery={{ operationNotices: [], dismissedNotices: new Set() } as never}
      startup={
        {
          restorationFailed: true,
          restorationError: "failed",
          viewFailure: { code },
          isCloudSession: cloud,
        } as never
      }
      session={{ thread: {}, retryRestoration } as never}
      surfaces={{ setSettingsOpen, setSettingsTab } as never}
    />,
  );
  expect(html.match(/data-variant="ghost"/g)).toHaveLength(2);
  actions.get(cloud ? "cloud.openSettings" : "recovery.checkSettings")!();
  expect(setSettingsTab).toHaveBeenCalledWith(tab);
  expect(setSettingsOpen).toHaveBeenCalledWith(true);
  expect(retryRestoration).not.toHaveBeenCalled();
  actions.get(cloud ? "cloud.reconnect" : "recovery.retryView")!();
  expect(retryRestoration).toHaveBeenCalledTimes(1);
});
