import { ShellProjection } from "../../client-ts/src/session/navigation.ts";
import { SessionBridge } from "areal-nsh-native";
import { mount, signal, Text } from "nsh";
import { Window } from "nsh/desktop";
import { connect } from "websocket";
import { ExistingThreadWorkflow } from "../features/chat/workflows";
import { createOrdinaryHostWsAdapter } from "../transports/localHostTransport";

async function verify() {
  const bridge = new ShellProjection();
  const commandId = crypto.randomUUID();
  let sends = 0,
    checks = 0,
    connections = 0;
  let append = false,
    projected = false,
    dropped = false,
    shellUpdated = false;
  let injected = false;
  let leaked = false;
  let cut: (() => void) | undefined;
  const maybeCut = () => {
    if (projected && dropped && shellUpdated) cut?.();
  };
  const adapter = createOrdinaryHostWsAdapter(
    () => JSON.parse(new SessionBridge().readLocalHostTicket()),
    async (url, options) => {
      const ws = await connect(url, options);
      if (++connections === 1)
        cut = () => {
          cut = undefined;
          void ws.close();
        };
      const queue: string[] = [];
      let sendId: string | undefined;
      return {
        close: () => ws.close(),
        write(data) {
          const frame = JSON.parse(String(data));
          if (frame.method === "session.send") {
            sends++;
            sendId = frame.id;
          }
          if (frame.method === "command.read") {
            if (frame.params.commandId !== commandId) throw Error("Foreign receipt");
            checks++;
          }
          return ws.write(data);
        },
        async read() {
          for (;;) {
            if (queue.length) return queue.shift()!;
            const data = await ws.read();
            if (typeof data !== "string") return data;
            const frame = JSON.parse(data);
            // 丢弃本次命令的真实受理响应，继续交付流式通知，随后断开原连接。
            if (
              sendId &&
              frame.id === sendId &&
              frame.result?.commandId === commandId &&
              frame.result.admissionState === "accepted"
            ) {
              dropped = true;
              maybeCut();
              continue;
            }
            if (frame.method === "session.updated") {
              if (!injected) {
                injected = true;
                for (const field of [
                  "projectId",
                  "connectionId",
                  "subscriptionId",
                  "serviceGeneration",
                ])
                  queue.push(
                    JSON.stringify({
                      ...frame,
                      params: { ...frame.params, [field]: "foreign" },
                    }),
                  );
                queue.push(data);
              }
              append ||= frame.params.patch.turns.some(
                (turn: { items: { textAppend?: string }[] }) =>
                  turn.items.some((item) => typeof item.textAppend === "string"),
              );
            }
            return queue.shift() ?? data;
          }
        },
      };
    },
  );
  let select!: (target: { projectId: string; threadId: string }) => void;
  const target = new Promise<{ projectId: string; threadId: string }>((resolve) => {
    select = resolve;
  });
  try {
    await adapter.subscribeShell(({ snapshot, delta, ...identity }) => {
      if (snapshot) bridge.installShellSnapshot(JSON.stringify(identity), JSON.stringify(snapshot));
      if (delta) {
        if (bridge.applyShellDelta(JSON.stringify(identity), JSON.stringify(delta)))
          shellUpdated = true;
        maybeCut();
      }
      for (const { projectId, summaries } of JSON.parse(bridge.shellProjectsJson)) {
        if (summaries?.items?.length) select({ projectId, threadId: summaries.items[0].id });
      }
    });
    const { projectId, threadId } = await target;
    adapter.onSessionEvent((event) => {
      leaked ||= Object.values(JSON.parse(event).identity).includes("foreign");
    });
    const workflow = new ExistingThreadWorkflow(adapter, projectId, threadId);
    const snapshot = await workflow.open((next) => {
      if (
        append &&
        next.turns.some((turn) => turn.items.some((item) => item.text === "stream one two"))
      ) {
        projected = true;
        maybeCut();
      }
    });
    if (snapshot.freshness !== "fresh" || snapshot.threadId !== threadId)
      throw Error("Session open failed");
    let cleared = false;
    await workflow.submit(
      commandId,
      "Probe the stream",
      () => {
        cleared = true;
      },
      () => {},
    );
    if (
      leaked ||
      !injected ||
      !dropped ||
      !projected ||
      !shellUpdated ||
      cleared ||
      workflow.readSnapshot().pendingUnknownCount !== 1
    )
      throw Error("Missing streaming projection or UNKNOWN submission");
    await workflow.reconcileUnknown(
      () => {
        cleared = true;
      },
      () => {},
    );
    if (
      sends !== 1 ||
      checks !== 1 ||
      connections !== 2 ||
      !cleared ||
      workflow.readSnapshot().pendingUnknownCount !== 0
    )
      throw Error("Original receipt did not settle");
    workflow.dispose();
  } finally {
    adapter.close();
  }
}
function Probe() {
  const result = signal("Waiting for Host");
  void verify().then(
    () => result.set("Stream applied and original receipt accepted"),
    (error) => result.set(String(error)),
  );
  return <Text>{result()}</Text>;
}
mount(() => <Window id="main">{Probe}</Window>);
