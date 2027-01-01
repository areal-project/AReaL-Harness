import { Notices, notify } from "../ui-kit/Workbench";
import { uiLocale } from "../shared/i18n";
import { RestartNotice } from "../features/sidebar/Sidebar";
import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { ComposerQueueBar } from "../features/chat/ComposerQueueBar";
import { TurnUsagePopover } from "../features/chat/TurnUsagePopover";
import { TurnActivityLine } from "../features/chat/TurnActivityLine";
import { KeyedStore } from "../features/chat/chatFormat";
import { turnUsage } from "../features/chat/advancedProjection";

const queued = signal(false);
const turn = {
  id: "sample", status: "completed" as const, items: [], durationMs: 2300,
  usage: { inputTokens: 12000, outputTokens: 7400 },
};
const recoveredTurn = {
  id: "recovered",
  status: "completed" as const,
  items: [],
  trace: {
    activities: [
      { id: "m1", kind: "model" as const, status: "failed" as const, logicalId: "req-1", error: "busy" },
      { id: "w1", kind: "retryWait" as const, status: "completed" as const, logicalId: "req-1", retryDelayMs: 300 },
      { id: "m2", kind: "model" as const, status: "completed" as const, logicalId: "req-1" },
    ],
  },
};
mount(() => (
  <Window id="main" title="Idle" defaultSize={{width: 900, height: 800}}>
    <View>
      <Notices topOffset={400} />
      <Button testID="notify" onPress={() => notify("Request declined")}>Notify</Button>
      <Button testID="language" onPress={() => uiLocale.set(uiLocale() === "en" ? "zh-CN" : "en")}>Language</Button>
      <Button testID="toggle" onPress={() => queued.set(!queued())}>Toggle</Button>
      <ComposerQueueBar
        queue={() => ({ revision: 1, paused: true, items: queued()
          ? [{id: "sample", status: "pending", input: [{type: "text", text: "pending"}]}] : [] })}
        runningTurnId={() => undefined} onEdit={() => {}} />
      <TurnActivityLine rowKey="sample" turn={turn} expandedFailures={new KeyedStore<boolean>()} />
      <TurnActivityLine rowKey="recovered" turn={recoveredTurn} expandedFailures={new KeyedStore<boolean>()} />
      <TurnUsagePopover turnId="sample" usage={() => turnUsage(turn)} />
      <RestartNotice demo={false} busy={false} message="Host stopped · d38a50dc-847 · 27303dff" />
    </View>
  </Window>
));
