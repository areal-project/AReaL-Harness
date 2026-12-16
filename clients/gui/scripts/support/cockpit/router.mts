import assert from "node:assert/strict";
import type { WebSocketRoute } from "../../../app/node_modules/playwright-core/index.js";

type Bytes = string | Buffer;
type Peer = Pick<WebSocketRoute, "send" | "close" | "onMessage" | "onClose">;
type Identity = {
  hostId: string;
  generation: string;
  connectionId: string;
  gatewayGeneration: string;
};
type Target = { projectId: string; threadId: string; serviceGeneration: string };
type Pair = {
  socket: Peer;
  server: Peer;
  closed: boolean;
  identity?: Identity;
  baseline: boolean;
};
type Request = {
  method: string;
  commandId?: string;
  context?: { projectId: string; serviceGeneration: string; gatewayGeneration: string };
};

function parse(data: Bytes) {
  if (typeof data !== "string") return;
  try {
    return JSON.parse(data);
  } catch {
    return;
  }
}

export function router(observe: (name: string) => void = () => {}) {
  const pairs: Pair[] = [];
  let arm: { pair: Pair; target: Target; effect: "hold" | "drop"; withhold: boolean } | undefined;
  let selected: { pair: Pair; id: string; commandId: string } | undefined;
  let held: (() => boolean) | undefined;
  let retiring = false;
  let history:
    | {
        pair: Pair;
        target: Target;
        mutate: boolean;
        open?: string;
        id?: string;
        native?: {
          code: number;
          data?: { reason: string; threadId: string; retryable: boolean };
        };
        error?: {
          code: string;
          retryable: boolean;
        };
      }
    | undefined;
  const stats = {
    hits: 0,
    dispatches: 0,
    reads: 0,
    withheld: 0,
    redispatches: 0,
    invalid: false,
  };
  let receipt:
    | { accepted: boolean; turnId?: string; connectionId: string; serviceGeneration?: string }
    | undefined;

  function close(pair: Pair) {
    if (pair.closed) return;
    pair.closed = true;
    void pair.socket.close();
    void pair.server.close();
  }
  function attach(socket: Peer, server: Peer) {
    const pending = new Map<string, Request>();
    const pair: Pair = { socket, server, closed: false, baseline: false };
    pairs.push(pair);
    const invalid = () => {
      stats.invalid = true;
      close(pair);
    };
    if (pairs.length > 12) return invalid();
    socket.onClose(() => close(pair));
    server.onClose(() => close(pair));

    function forward(data: Bytes) {
      if (pair.closed) return;
      const frame = parse(data);
      const method = frame?.method;
      if (
        history &&
        pair === history.pair &&
        method === "session.open" &&
        frame.context?.projectId === history.target.projectId &&
        frame.context.serviceGeneration === history.target.serviceGeneration &&
        frame.params?.threadId === history.target.threadId &&
        frame.params.view === "conversation" &&
        !history.open
      ) {
        if (typeof frame.id !== "string" || !frame.id) return invalid();
        history.open = frame.id;
      }

      if (arm && method === "session.send") {
        const sameTarget =
          frame.params?.threadId === arm.target.threadId &&
          frame.context?.projectId === arm.target.projectId &&
          frame.context.serviceGeneration === arm.target.serviceGeneration;
        if (retiring || sameTarget || (selected && frame.commandId === selected.commandId)) {
          stats.dispatches++;
          if (
            selected &&
            selected.pair.closed &&
            selected.pair !== pair &&
            pair.identity &&
            pair.identity.connectionId !== selected.pair.identity?.connectionId &&
            frame.id !== selected.id &&
            frame.commandId === selected.commandId &&
            sameTarget
          ) {
            stats.redispatches++;
            observe("redispatch");
          }
          observe("dispatch");
        }
        if (
          !selected &&
          arm.pair === pair &&
          sameTarget &&
          frame.context.gatewayGeneration === pair.identity?.gatewayGeneration &&
          typeof frame.commandId === "string" &&
          frame.commandId &&
          typeof data === "string"
        ) {
          selected = { pair, id: frame.id, commandId: frame.commandId };
        }
      }
      if (["hello", "shell.subscribe", "session.send", "command.read"].includes(method)) {
        if (
          typeof frame.id !== "string" ||
          !frame.id ||
          pending.has(frame.id) ||
          pending.size >= 128
        )
          return invalid();
        pending.set(frame.id, {
          method,
          context: frame.context,
          commandId: method === "command.read" ? frame.params?.commandId : frame.commandId,
        });
      }
      server.send(data);
    }
    socket.onMessage(forward);
    server.onMessage((data) => {
      if (pair.closed) return;
      const frame = parse(data);
      if (history && pair === history.pair && history.open && history.open === frame?.id) {
        const value = frame.result;
        const { projectId, threadId, serviceGeneration } = history.target;
        if (
          history.id ||
          !value?.subscriptionId ||
          value.threadId !== threadId ||
          value.projectId !== projectId ||
          value.serviceGeneration !== serviceGeneration ||
          value.connectionId !== pair.identity?.connectionId ||
          value.gatewayGeneration !== pair.identity?.gatewayGeneration
        )
          return invalid();
        // 在同一连接用刚建立的订阅读取过期游标，将真实读取错误交给等待打开会话的界面。
        history.id = crypto.randomUUID();
        observe("staleCursor");
        server.send(
          JSON.stringify({
            version: 1,
            id: history.id,
            method: "session.history",
            context: { projectId, serviceGeneration },
            params: {
              threadId,
              subscriptionId: value.subscriptionId,
              view: "own",
              cursor: "stale",
              maxBytes: 131072,
            },
          }),
        );
        return;
      }
      if (history && pair === history.pair && history.id && history.id === frame?.id) {
        if (stats.hits) return invalid();
        stats.hits++;
        history.native = frame.error?.coreError;
        if (history.mutate && frame.error?.code === "HISTORY_CURSOR_STALE") {
          frame.error = {
            code: "CORE_UNAVAILABLE",
            message: "Project Core unavailable",
            retryable: true,
            recovery: { kind: "retryRead" },
          };
          observe("collapsedRead");
        }
        history.error = frame.error;
        observe("historyReply");
        socket.send(JSON.stringify({ ...frame, id: history.open }));
        return;
      }
      const request = pending.get(frame?.id);
      if (!request) {
        if (selected?.pair === pair && frame?.id === selected.id && stats.hits) return invalid();
        socket.send(data);
        return;
      }
      pending.delete(frame.id);
      const value = frame.result;
      if (request.method === "hello" && value?.connectionId) {
        const { hostId, generation, connectionId, gatewayGeneration } = value;
        if (pair.identity) return invalid();
        pair.identity = { hostId, generation, connectionId, gatewayGeneration };
        observe("hello");
      }
      if (
        request.method === "shell.subscribe" &&
        pair.identity &&
        value?.snapshot &&
        value.connectionId === pair.identity.connectionId &&
        value.gatewayGeneration === pair.identity.gatewayGeneration
      ) {
        pair.baseline = true;
        observe("baseline");
      }
      if (
        arm &&
        selected &&
        pair === selected.pair &&
        frame.id === selected.id &&
        request.method === "session.send" &&
        request.commandId === selected.commandId
      ) {
        if (
          stats.hits >= (retiring ? 2 : 1) ||
          (value?.commandId !== undefined && value.commandId !== selected.commandId)
        )
          return invalid();
        if (frame.error || value?.admissionState !== "accepted") {
          observe("sendNotAccepted");
          socket.send(data);
          return;
        }
        stats.hits++;
        observe("hit");
        if (arm.effect === "hold")
          held = () => {
            if (pair.closed) return false;
            socket.send(data);
            return true;
          };
        return;
      }
      if (
        arm &&
        selected &&
        request.method === "command.read" &&
        request.commandId === selected.commandId
      ) {
        if (
          !pair.identity ||
          pair === selected.pair ||
          pair.identity.connectionId === selected.pair.identity?.connectionId ||
          pair.identity.hostId !== selected.pair.identity?.hostId ||
          (retiring
            ? !selected.pair.closed ||
              pair.identity.generation === selected.pair.identity?.generation
            : pair.identity.generation !== selected.pair.identity?.generation) ||
          request.context?.projectId !== arm.target.projectId ||
          (!retiring && request.context.serviceGeneration !== arm.target.serviceGeneration) ||
          request.context.gatewayGeneration !== pair.identity.gatewayGeneration
        )
          return invalid();
        stats.reads++;
        const accepted =
          !frame.error &&
          value?.commandId === selected.commandId &&
          value.method === "session.send" &&
          value.admissionState === "accepted" &&
          value.submissionUnknown === false &&
          value.threadId === arm.target.threadId &&
          typeof value.turnId === "string" &&
          value.turnId.length > 0;
        // 保留首次异常，防止随后自动查询的成功回执覆盖产品故障。
        if (!receipt || receipt.accepted)
          receipt = {
            accepted,
            turnId: accepted ? value.turnId : undefined,
            connectionId: pair.identity.connectionId,
            ...(retiring ? { serviceGeneration: request.context.serviceGeneration } : {}),
          };
        if (!accepted) observe(frame.error ? "receiptError" : "receiptUnavailable");
        else if (arm.withhold) {
          stats.withheld++;
          observe("withheld");
          socket.send(
            JSON.stringify({
              version: 1,
              id: frame.id,
              result: {
                commandId: selected.commandId,
                admissionState: "unknown",
                submissionUnknown: true,
              },
            }),
          );
          return;
        } else observe("receipt");
      }
      socket.send(data);
    });
  }

  function current() {
    return pairs.findLast((pair) => pair.identity && pair.baseline && !pair.closed);
  }
  return {
    stats,
    attach,
    current,
    route(socket: WebSocketRoute) {
      attach(socket, socket.connectToServer());
    },
    armHistory(target: Target, mutate: boolean) {
      const pair = current();
      assert(!history && !arm && pair);
      history = { pair, target, mutate };
    },
    get nativeRead() {
      return history?.native;
    },
    get historyError() {
      return history?.error;
    },
    arm(target: Target, effect: "hold" | "drop", withhold = false, restart = false) {
      const pair = current();
      assert(
        pair &&
          !history &&
          (!arm ||
            (retiring &&
              restart &&
              stats.hits === 1 &&
              !held &&
              selected?.pair.closed &&
              receipt?.accepted)),
      );
      selected = undefined;
      receipt = undefined;
      retiring = restart;
      arm = { pair, target: { ...target }, effect, withhold };
      observe("arm");
    },
    release() {
      assert(held);
      const deliver = held;
      held = undefined;
      return deliver();
    },
    disconnect() {
      assert(selected && stats.hits === 1 && !stats.invalid && !selected.pair.closed);
      close(selected.pair);
      observe("disconnect");
    },
    get original() {
      return selected?.commandId;
    },
    get receipt() {
      return receipt;
    },
    close() {
      for (const pair of pairs) close(pair);
      held = undefined;
      selected = undefined;
      history = undefined;
    },
  };
}
