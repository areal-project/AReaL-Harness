import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { describe, expect, it, vi } from "vite-plus/test";
import { catalogs } from "./i18n/messages.js";
import { QuitProgressProvider, useIsQuitting } from "./QuitProgressDialog.js";
import { RecoveryNotices } from "./views/RecoveryNotices.js";
import { ToastHost } from "./ToastHost.js";

function QuittingProbe() {
  const quitting = useIsQuitting();
  return <span data-quitting={String(quitting)} />;
}

describe("QuitProgressProvider", () => {
  it("broadcasts quitting state and suppresses RecoveryNotices and ToastHost while quitting", () => {
    const recovery = {
      operationNotices: [
        {
          id: "op-1",
          kind: "unconfirmed" as const,
          message: "操作结果尚未确认",
          requestId: "req-1",
        },
      ],
      dismissedNotices: new Set<string>(),
      dismissNotice: vi.fn(),
    };
    const startup = {
      restorationError: "后台服务正在停止",
      restorationFailed: true,
      restorationNoticeId: "restore-1",
      viewFailure: undefined,
      isCloudSession: false,
    };
    const session = {
      thread: { id: "thread-1" },
      project: undefined,
      resourceAction: vi.fn(),
      retryRestoration: vi.fn(),
    };
    const surfaces = {
      setSettingsTab: vi.fn(),
      setSettingsOpen: vi.fn(),
    };

    const idleHtml = renderToStaticMarkup(
      <IntlProvider locale="zh-CN" messages={catalogs["zh-CN"]}>
        <QuitProgressProvider quitting={false}>
          <QuittingProbe />
          <RecoveryNotices
            recovery={recovery as never}
            startup={startup as never}
            session={session as never}
            surfaces={surfaces as never}
          />
        </QuitProgressProvider>
      </IntlProvider>,
    );
    expect(idleHtml).toContain('data-quitting="false"');
    expect(idleHtml).toContain("后台服务正在停止");
    expect(idleHtml).toContain("重试加载对话");

    const quittingHtml = renderToStaticMarkup(
      <IntlProvider locale="zh-CN" messages={catalogs["zh-CN"]}>
        <QuitProgressProvider quitting={true}>
          <QuittingProbe />
          <ToastHost />
          <RecoveryNotices
            recovery={recovery as never}
            startup={startup as never}
            session={session as never}
            surfaces={surfaces as never}
          />
        </QuitProgressProvider>
      </IntlProvider>,
    );
    expect(quittingHtml).toContain('data-quitting="true"');
    expect(quittingHtml).not.toContain("后台服务正在停止");
    expect(quittingHtml).not.toContain("重试加载对话");
    expect(quittingHtml).not.toContain('data-testid="toast"');
  });
});
