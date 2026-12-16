import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
  forward: (data: Bytes) => void;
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
  let selected: { pair: Pair; id: string; commandId: string; data: string } | undefined;
  let held: (() => void) | undefined;
  let mutationId: string | undefined;
  const stats = {
    hits: 0,
    dispatches: 0,
    reads: 0,
    withheld: 0,
    mutationReply: false,
    invalid: false,
  };
  let receipt: { threadId: string; turnId: string; connectionId: string } | undefined;

  function close(pair: Pair) {
    if (pair.closed) return;
    pair.closed = true;
    void pair.socket.close();
    void pair.server.close();
  }
  function attach(socket: Peer, server: Peer) {
    const pending = new Map<string, Request>();
    const pair: Pair = { socket, server, closed: false, baseline: false, forward };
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

      if (arm && method === "session.send") {
        const sameTarget =
          frame.params?.threadId === arm.target.threadId &&
          frame.context?.projectId === arm.target.projectId &&
          frame.context.serviceGeneration === arm.target.serviceGeneration;
        if (sameTarget || (selected && frame.commandId === selected.commandId)) {
          stats.dispatches++;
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
          selected = { pair, id: frame.id, commandId: frame.commandId, data };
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
          stats.hits ||
          frame.error ||
          value?.admissionState !== "accepted" ||
          (value.commandId !== undefined && value.commandId !== selected.commandId)
        )
          return invalid();
        stats.hits++;
        observe("hit");
        if (arm.effect === "hold")
          held = () => {
            if (!pair.closed) socket.send(data);
          };
        return;
      }
      if (mutationId && frame.id === mutationId && request.method === "session.send") {
        stats.mutationReply = true;
        observe("mutationReply");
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
          pair.identity.generation !== selected.pair.identity?.generation ||
          request.context?.projectId !== arm.target.projectId ||
          request.context.serviceGeneration !== arm.target.serviceGeneration ||
          request.context.gatewayGeneration !== pair.identity.gatewayGeneration ||
          value?.commandId !== selected.commandId ||
          value.method !== "session.send" ||
          value.admissionState !== "accepted" ||
          value.submissionUnknown !== false ||
          value.threadId !== arm.target.threadId ||
          !value.turnId ||
          frame.error
        )
          return invalid();
        stats.reads++;
        receipt = {
          threadId: value.threadId,
          turnId: value.turnId,
          connectionId: pair.identity.connectionId,
        };
        if (arm.withhold) {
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
        }
        observe("receipt");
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
    arm(target: Target, effect: "hold" | "drop", withhold = false) {
      const pair = current();
      assert(!arm && pair);
      arm = { pair, target, effect, withhold };
      observe("arm");
    },
    release() {
      assert(held);
      held();
      held = undefined;
    },
    disconnect() {
      assert(selected && stats.hits === 1 && !stats.invalid && !selected.pair.closed);
      close(selected.pair);
      observe("disconnect");
    },
    resend() {
      const next = current();
      assert(next && selected && selected.pair.closed && !mutationId);
      mutationId = randomUUID();
      next.forward(JSON.stringify({ ...JSON.parse(selected.data), id: mutationId }));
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
      assert(!stats.invalid);
    },
  };
}
