import { Storage, mount, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { Button } from "nsh-longbridge";
import { Window } from "nsh/desktop";
import { TerminalPane } from "../features/terminal/TerminalPane";
import { WindowFocusGuard } from "../shared/focusGuard";
import { hostRpcError } from "../shared/hostRpcError";

mount(() => {
  const project = signal("p");
  let releaseCheck: () => void;
  const shown = signal(true);
  const focusReq = signal(0);
  const siblingDraft = signal("");
  const focusGuard = new WindowFocusGuard("main", { keyWindowId: () => "main", isAppActive: () => true });
  const events = signal<string[]>([]);
  const stored = signal("");
  const cleanupState = signal("running");
  const slot1Key = JSON.stringify(["areal:nsh", "h", "u", "terminal", "p", "t"]);
  let firstReady!: () => void;
  let releaseTerminate!: () => void;
  let releaseSettle!: () => void;
  let firstRequest = "";
  let checks = 0;
  let sequenceIndex = 0;
  let next = 0;
  const record = (event: string) => events.update((items) => [...items, event]);
  const write = Storage.setItem.bind(Storage);
  Storage.setItem = async (key, value) => {
    if (key.includes('"terminal"') && await Storage.getItem("storageError")) {
      await Storage.removeItem("storageError");
      record("write blocked");
      throw Error("Storage unavailable");
    }
    return write(key, value);
  };
  function connect() {
    let id = 0;
    let end: (() => void) | undefined;
    return {
      async call(operation: string, raw: string) {
        if (operation === "processSubmission") {
          const sequence = await Storage.getItem("checkSequence");
          if (sequence) {
            const steps = sequence.split(",");
            const step = steps[Math.min(sequenceIndex++, steps.length - 1)];
            if (step === "live") {
              record("checkLive");
              return '{"confirmed":true,"result":{"closed":false}}';
            }
            if (step === "unconfirmed") {
              record("checkUnconfirmed");
              return '{"confirmed":false}';
            }
            if (step === "unavailable") {
              record("checkUnavailable");
              throw hostRpcError("manage.read", { code: "RESOURCE_UNAVAILABLE" });
            }
          }
          if (await Storage.getItem("checkResourceUnavailable")) {
            record("checkUnavailable");
            throw hostRpcError("manage.read", { code: "RESOURCE_UNAVAILABLE" });
          }
          if (await Storage.getItem("checkConfirmedRejected")) {
            record("checkRejected");
            return JSON.stringify({
              confirmed: true,
              admissionState: "rejected",
              error: { code: "RESOURCE_UNAVAILABLE" },
            });
          }
          if (await Storage.getItem("checkLive")) {
            record("checkLive");
            return '{"confirmed":true,"result":{"closed":false}}';
          }
          if (await Storage.getItem("holdCheck") && checks++ === 1) {
            record("checking");
            await new Promise<void>(resolve => { releaseCheck = resolve; });
            throw Error("FORBIDDEN");
          }
          if (JSON.parse(raw).projectId !== "p" || JSON.parse(raw).requestId !== firstRequest) throw Error("Foreign request");
          if (cleanupState() !== "settled") {
            record("forbidden");
            throw Error("FORBIDDEN");
          }
          if ((await Storage.getItem("unknown") || await Storage.getItem("exit")) && !await Storage.getItem("closed")) {
            record("unconfirmed");
            return '{"confirmed":false}';
          }
          if (++checks === 1 && !await Storage.getItem("unknown") && !await Storage.getItem("exit")) {
            record("reaping");
            return '{"confirmed":false}';
          }
          record("confirmed");
          return '{"confirmed":true,"result":{"closed":true}}';
        }
        if (operation === "processStart") {
          id = ++next;
          const req = JSON.parse(raw);
          if (id === 1) firstRequest = req.requestId;
          record((req.projectId === "p" ? "start" : "other") + id);
          if (id === 1 && await Storage.getItem("throwResourceUnavailable")) {
            throw hostRpcError("manage.command", {
              code: "RESOURCE_UNAVAILABLE",
              commandId: req.requestId,
            });
          }
          if (id === 1 && await Storage.getItem("unknown")) return '{"startRejected":"SUBMISSION_UNKNOWN"}';
          if (id === 1 && await Storage.getItem("hold")) {
            await new Promise<void>(resolve => { firstReady = resolve; });
            record("ready1");
            if (await Storage.getItem("reject")) return '{"startRejected":"RESOURCE_UNAVAILABLE"}';
          }
          return JSON.stringify({ leaseId: String(id), streamGeneration: "g" });
        }
        if (operation === "processRead" && id === 1 && await Storage.getItem("exit"))
          return JSON.stringify({ streamGeneration: "g", seq: 1, byteCursor: 0, closed: true, dataBase64: "", exitCode: 0 });
        if (operation === "processRead") await new Promise<void>(done => { end = done; });
        if (operation === "processWrite" && await Storage.getItem("recordWrite")) {
          const decoded = JSON.parse(raw).dataBase64 ? atob(JSON.parse(raw).dataBase64) : "";
          record("write" + id + ":" + decoded);
          return '{"accepted":true}';
        }
        if (operation === "processTerminate") {
          record("stop" + id);
          if (id === 1) await new Promise<void>(resolve => { releaseTerminate = resolve; });
        }
        return '{"accepted":true}';
      },
      async close() {
        end?.();
        if (id === 1) {
          if (await Storage.getItem("reject") || await Storage.getItem("throwResourceUnavailable")) return;
          if (await Storage.getItem("unknown")) {
            if (await Storage.getItem("retrySettle")) {
              record("pending");
              return async () => {
                record("retry");
                if (!await Storage.getItem("closed")) throw Error("Terminal cleanup unconfirmed");
                cleanupState.set("settled");
              };
            }
            cleanupState.set("settled");
            return;
          }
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
        <Text testID="probe.stored">{() => "stored:" + stored()}</Text>
        <View class="flex-row">
          <Button onPress={() => project.set(project() === "p" ? "other" : "p")}>Switch project</Button>
          <Button onPress={() => releaseCheck()}>Deny check</Button>
          <Button testID="probe.readStored" onPress={() => void Storage.getItem(slot1Key).then((v) => stored.set(v ?? "null"))}>Read stored</Button>
        </View>
        <Button onPress={() => firstReady()}>Ready</Button>
        <Button onPress={() => void Storage.setItem("closed", "1")}>Confirm cleanup</Button>
        <Button onPress={() => releaseTerminate()}>Terminate</Button>
        <Button onPress={() => releaseSettle()}>Settle</Button>
        <Button onPress={() => shown.set(false)}>Unmount</Button>
        <View class="flex-row items-center gap-1">
          <Input
            testID="probe.siblingInput"
            value={siblingDraft()}
            onChange={(e) => siblingDraft.set(e.value)}
            onFocus={() => focusGuard.setFirstResponder("composer")}
          />
          <Button
            testID="probe.refocusTerminal"
            onPress={() => {
              focusGuard.setFirstResponder("other");
              focusReq.set(focusReq() + 1);
            }}
          >
            Refocus
          </Button>
        </View>
        {() => shown() ? (
          <TerminalPane hostId="h" principal="u" projectId={project()} threadId="t"
            focusRequest={focusReq}
            focusGuard={focusGuard}
            connectChannel={connect} close={() => shown.set(false)} />
        ) : null}
      </View>
    </Window>
  );
});
