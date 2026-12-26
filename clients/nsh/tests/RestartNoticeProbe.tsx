import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { RestartNotice } from "../features/sidebar/Sidebar";
import { restartMessage, type StopDiagnostic } from "../shared/stopDiagnostic";

const categories: StopDiagnostic["category"][] = [
  "activeWork", "unresolvedStartup", "missingCleanupProof", "globalStopPending", "legacyUnknown",
];
const index = signal(0);
mount(() => (
  <Window id="main" title="Restart notice" defaultSize={{ width: 500, height: 300 }}>
    <View testID="notice.sidebar" style={{ width: 260, flexDirection: "column" }}>
      {() => {
        const detail = {
          category: categories[index()],
          projectId: "ab2af09d-52e4-42af-8bba-ada9c2fc58cf",
          projectLabel: index() === 0 ? "WWWWWWWWWWWWWWWWWWWW" : undefined,
          blockerRequestId: "35b21b67-a8c8-41f9-930a-f292acc1a44b",
        };
        return <RestartNotice demo={false} busy={false} message={restartMessage(detail)} detail={detail}
          retry={() => index.set((index() + 1) % categories.length)} />;
      }}
    </View>
  </Window>
));
