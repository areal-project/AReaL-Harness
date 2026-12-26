import { mount, signal, Text, View } from "nsh";
import { RepairModeView } from "../app-shell/RepairModeView";
import { probeStartupIntegrity } from "../app-shell/repairMode";

mount(() => {
  let hostWrites = 0;
  let storageWrites = 0;
  let healthy = false;
  const copiedText = signal("");
  const reverifyCount = signal(0);
  const verdict = signal(
    probeStartupIntegrity({
      forcedFailureCode: "broken_binary",
      bundlePath: "/Applications/AReaLHarnessNSH.app",
      now: () => "2026-12-25T00:00:00.000Z",
    }),
  );

  const recheck = () => {
    reverifyCount.set(reverifyCount() + 1);
    verdict.set(
      healthy
        ? probeStartupIntegrity({
            hasNativeBridge: () => true,
            readShellInfo: () => ({
              version: "0.1.0",
              build: 1,
              nshVersion: "0.11.0",
              packages: true,
            }),
          })
        : probeStartupIntegrity({
            forcedFailureCode: "broken_binary",
            bundlePath: "/Applications/AReaLHarnessNSH.app",
            now: () => "2026-12-25T00:00:00.000Z",
          }),
    );
  };

  return () => {
    const current = verdict();
    if (!current.ok) {
      return (
        <View style={{ flex: 1 }}>
          <RepairModeView
            report={current.report}
            onRetry={() => {
              healthy = true;
              recheck();
            }}
            onReverify={recheck}
            onCopyDiagnostic={(text) => copiedText.set(text)}
          />
          <Text testID="probe.writes">{`writes:${hostWrites + storageWrites}`}</Text>
          <Text testID="probe.reverify">{`reverify:${reverifyCount()}`}</Text>
          <Text testID="probe.copied">{copiedText() ? "copied:yes" : "copied:no"}</Text>
        </View>
      );
    }
    return (
      <View testID="probe.healthy" style={{ flex: 1 }}>
        <Text testID="probe.status">recovered</Text>
        <Text testID="probe.writes">{`writes:${hostWrites + storageWrites}`}</Text>
      </View>
    );
  };
});
