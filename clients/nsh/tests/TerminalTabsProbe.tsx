import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh-longbridge";
import { Window } from "nsh/desktop";
import { TerminalPane } from "../features/terminal/TerminalPane";
import { WindowFocusGuard } from "../shared/focusGuard";

mount(() => {
  const shown = signal(true);
  const events = signal<string[]>([]);
  const cleanupState = signal("running");
  let releaseTerminate!: () => void;
  let releaseSettle!: () => void;
  let firstRequest = "";
  let checks = 0;
  let next = 0;
  const record = (event: string) => events.update((items) => [...items, event]);
  function connect() {
    let id = 0;
    let end: (() => void) | undefined;
    return {
      async call(operation: string, raw: string) {
        if (operation === "processSubmission") {
          if (JSON.parse(raw).requestId !== firstRequest) throw Error("Foreign request");
          if (cleanupState() !== "settled") {
            record("forbidden");
            throw Error("FORBIDDEN");
          }
          if (++checks === 1) {
            record("reaping");
            return '{"confirmed":false}';
          }
          record("confirmed");
          return '{"confirmed":true,"result":{"closed":true}}';
        }
        if (operation === "processStart") {
          id = ++next;
          if (id === 1) firstRequest = JSON.parse(raw).requestId;
          record("start" + id);
          return JSON.stringify({ leaseId: String(id), streamGeneration: "g" });
        }
        if (operation === "processRead") await new Promise<void>(done => { end = done; });
        if (operation === "processTerminate") {
          record("stop" + id);
          if (id === 1) await new Promise<void>(resolve => { releaseTerminate = resolve; });
        }
        return '{"accepted":true}';
      },
      async close() {
        end?.();
        if (id === 1) {
          cleanupState.set("settling");
          await new Promise<void>(resolve => { releaseSettle = resolve; });
          cleanupState.set("settled");
        }
      },
    };
  }
  return (
    <Window id="main" title="Terminal">
      <View style={{ flex: 1 }}>
        <Text>{() => events().join(",")}</Text>
        <Text>{() => cleanupState()}</Text>
        <Button onPress={() => releaseTerminate()}>Terminate</Button>
        <Button onPress={() => releaseSettle()}>Settle</Button>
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
