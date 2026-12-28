import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh-longbridge";
import { Window } from "nsh/desktop";
import { TerminalPane } from "../features/terminal/TerminalPane";
import { WindowFocusGuard } from "../shared/focusGuard";

mount(() => {
  const shown = signal(true);
  const events = signal<string[]>([]);
  let next = 0;
  const record = (event: string) => events.update((items) => [...items, event]);
  function connect() {
    let id = 0;
    let end: (() => void) | undefined;
    return {
      async call(operation: string) {
        if (operation === "processSubmission") return '{"confirmed":true,"result":{"closed":true}}';
        if (operation === "processStart") {
          id = ++next;
          record("start" + id);
          return JSON.stringify({ leaseId: String(id), streamGeneration: "g" });
        }
        if (operation === "processRead") await new Promise<void>(done => { end = done; });
        if (operation === "processTerminate") record("stop" + id);
        return '{"accepted":true}';
      },
      close() { end?.(); },
    };
  }
  return (
    <Window id="main" title="Terminal">
      <View style={{ flex: 1 }}>
        <Text>{() => events().join(",")}</Text>
        <Button onPress={() => shown.set(false)}>Unmount</Button>
        {() => shown() ? (
          <TerminalPane hostId="h" principal="u" projectId="p" threadId="t"
            focusGuard={new WindowFocusGuard("main", { keyWindowId: () => "main", isAppActive: () => true })}
            connectChannel={connect} close={() => shown.set(false)} />
        ) : null}
      </View>
    </Window>
  );
});
