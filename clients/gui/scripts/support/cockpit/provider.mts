import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";

export const script = ["finish", "hold"] as const;
export const retryScript = ["finish", "empty", "empty", "empty", "recover"] as const;
export const retryMutation = ["finish", "empty", "emptyStop", "empty", "recover"] as const;
export const restartScript = ["finish", "finish", "hold"] as const;
export const setupAnswer = "Fixture session";
export const firstDelta = "AREAL_SYNTHETIC_DELTA";
export const answer = firstDelta + " AREAL_SYNTHETIC_ANSWER";
type Action = "finish" | "hold" | "cancel" | "empty" | "emptyStop" | "recover";
type Record = {
  attempt: number;
  ordinal: number;
  action: Action | "unexpected";
  closed: boolean;
  finished: boolean;
};

function chunk(content: string, finish: string | null = null) {
  return (
    "data: " +
    JSON.stringify({
      id: "stream",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { content }, finish_reason: finish }],
    }) +
    "\n\n"
  );
}

export function cancelHeld(held: Map<number, { destroyed: boolean; destroy(): void }>) {
  for (const response of held.values()) {
    if (!response.destroyed) response.destroy();
  }
  held.clear();
}

export async function startProvider(attempt: number, actions: readonly Action[] = script) {
  assert(Number.isSafeInteger(attempt) && attempt > 0 && actions.length > 0 && actions.length <= 8);
  assert(
    actions.every((action) =>
      ["finish", "hold", "cancel", "empty", "emptyStop", "recover"].includes(action),
    ),
  );
  const records: Record[] = [];
  const held = new Map<number, ServerResponse>();
  let overflow = false;
  function release(ordinal: number, action: "finish" | "cancel") {
    const response = held.get(ordinal);
    assert(response && !response.destroyed);
    held.delete(ordinal);
    if (action === "cancel") response.destroy();
    else
      response.end(chunk(answer.slice(firstDelta.length)) + chunk("", "stop") + "data: [DONE]\n\n");
  }
  const server = createServer((req, res) => {
    if (records.length >= 16) {
      overflow = true;
      res.destroy();
      return;
    }
    const ordinal = records.length + 1;
    const action =
      req.method === "POST" && req.url === "/v1/chat/completions"
        ? (actions[ordinal - 1] ?? "unexpected")
        : "unexpected";
    const record: Record = { attempt, ordinal, action, closed: false, finished: false };
    records.push(record);
    res.once("close", () => {
      record.closed = true;
      record.finished = res.writableFinished;
      held.delete(ordinal);
    });
    req.once("end", () => {
      if (action === "unexpected") {
        res.writeHead(400);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (action === "empty") res.end();
      else if (action === "emptyStop") res.end(chunk("", "stop") + "data: [DONE]\n\n");
      else if (action === "finish" || action === "recover")
        res.end(
          chunk(action === "finish" ? setupAnswer : answer) +
            chunk("", "stop") +
            "data: [DONE]\n\n",
        );
      else {
        res.write(chunk(firstDelta));
        held.set(ordinal, res);
        if (action === "cancel") release(ordinal, "cancel");
      }
    });
    req.resume();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = server.address();
  assert(endpoint && typeof endpoint !== "string");
  return {
    port: endpoint.port,
    records,
    release,
    holding: (ordinal: number) => held.has(ordinal),
    cancel() {
      cancelHeld(held);
    },
    async close() {
      this.cancel();
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
      assert(!overflow && records.every((record) => record.closed));
    },
  };
}
