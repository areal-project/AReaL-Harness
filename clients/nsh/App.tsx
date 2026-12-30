import { cleanup, mount, platform, signal } from "nsh";
import { Application, Window } from "nsh/desktop";
import { SessionBridge } from "areal-nsh-native";
import { WINDOW_BACKDROP } from "./ui-kit/design";
import { MermaidProvider } from "./features/chat/MermaidProvider";
import { AppShell } from "./app-shell/AppShell";
import { createHostNoticeGate } from "./app-shell/notifications";
import { RepairModeView } from "./app-shell/RepairModeView";
import { createAppQuitCoordinator } from "./app-shell/quitCoordinator";
import { probeStartupIntegrity } from "./app-shell/repairMode";
import { createMainWindowLifecycle } from "./app-shell/windowLifecycle";
import { callLocalSettings, createOrdinaryHostWsAdapter } from "./transports/localHostTransport";
import type { HostNotice } from "./transports/nativeDesktop";

import { notify } from "./ui-kit/Workbench";

function App() {
  let shellGeneration:string|undefined;
  let shellRevision=0;
  const integrity = signal(probeStartupIntegrity());
  const recheck = () => integrity.set(probeStartupIntegrity());

  return () => {
    const verdict = integrity();
    if (!verdict.ok) {
      return <RepairModeView report={verdict.report} onRetry={recheck} onReverify={recheck} />;
    }
    let handleHostNotice: ((notice: string | HostNotice) => void) | undefined;
    const fallbackNoticeGate = createHostNoticeGate();
    const expectedHostId = process.env.AREAL_EXPECTED_HOST_ID || undefined;
    const useTicketFile = Boolean(process.env.AREAL_NSH_TICKET_FILE);
    const adapter = createOrdinaryHostWsAdapter(
      async () => {
        if (useTicketFile)
          return JSON.parse(new SessionBridge().readLocalHostTicket());
        return JSON.parse(await SessionBridge.connectHost());
      },
      undefined,
      {
        expectedHostId,
        requireNativeParent: Boolean(expectedHostId && !useTicketFile),
        onNotice(notice) {
          if (handleHostNotice) {
            handleHostNotice(notice);
            return;
          }
          const focused = Window.get("main")?.state()?.focused ?? true;
          const formatted = fallbackNoticeGate.evaluate(notice, {
            focused,
            activeTarget: null,
            settings: {},
          });
          if (formatted) notify(formatted);
        },
        onShellSettings(snapshot) {
          const changed=shellGeneration===snapshot.generation&&snapshot.revision>shellRevision;
          shellGeneration=snapshot.generation;
          shellRevision=snapshot.revision;
          if(changed)void adapter.refreshShell?.().catch(error=>notify(String(error)));
        },
        async settingsLocalCall(target, method, params) {
          return callLocalSettings(target.hostId, target.generation, target.connectionId, method, params);
        },
      },
    );
    const managePresentation =
      process.env.AREAL_NSH_MANAGE_PRESENTATION === "child_window" ? "child_window" : "main_slot";
    return (
      <AppShell
        adapter={adapter}
        demo={false}
        managePresentation={managePresentation}
        registerNoticeHandler={(handler) => {
          handleHostNotice = handler;
        }}
      />
    );
  };
}

mount(() => {
  Application.setQuitMode("explicit");
  const lifecycle = createMainWindowLifecycle({
    isMacOS: platform.os === "macos",
    getWindow: (id) => Window.get(id),
    onReopen: (listener) => Application.on("reopen", listener),
  });
  cleanup(lifecycle.dispose);

  // 共享 4,000ms 退出协调器：先落盘草稿、900ms 有界排空终端，仅解绑本地父连接，绝不停止独立 areal-host。
  const quitCoordinator = createAppQuitCoordinator({
    unbindDesktopSession: () => SessionBridge.quitHost(crypto.randomUUID()),
    completeQuit: () => Application.quit(),
  });
  Application.on("quitRequest", () => {
    void quitCoordinator.runQuit();
  });
  return (
    <Window
      id="main"
      open={lifecycle.open()}
      onOpenChange={(event) => lifecycle.open.set(event.open)}
      ref={(node) => lifecycle.setWindowRef(node)}
      closeOnPress={lifecycle.closeOnPress}
      onClosePress={lifecycle.handleClosePress}
      title="AReaL Harness"
      titleBar={{ style: "hidden", height: 46, controlsOffset: { x: 14, y: 15 } }}
      backdrop={WINDOW_BACKDROP}
      defaultSize={{ width: 1440, height: 900 }}
      minSize={{ width: 840, height: 620 }}
    >
      <MermaidProvider><App /></MermaidProvider>
    </Window>
  );
});
