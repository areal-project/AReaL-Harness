import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { installHostTransportBarrier, redirectHostSocket } from "./host-transport-barrier.mjs";

class Socket {
  sent = [];
  onmessage = null;
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  reply(frame) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }
}

test("matches request and response identity, holds and releases only the selected response", () => {
  installHostTransportBarrier(Socket);
  const entry = { response: "hold" };
  const barrier = createHostTransportBarrier((frame) => (frame.method === "save" ? entry : null));
  const socket = new Socket();
  const received = [];
  const handler = (event) => received.push(JSON.parse(event.data));
  socket.onmessage = handler;
  socket.send(JSON.stringify({ id: 1, method: "save" }));
  socket.send(JSON.stringify({ id: 2, method: "other" }));
  socket.reply({ id: 2, result: "other" });
  assert.deepEqual(received, [{ id: 2, result: "other" }]);
  socket.reply({ id: 99, result: "unrelated" });
  assert.equal(entry.responseHit, undefined);
  assert.deepEqual(received.at(-1), { id: 99, result: "unrelated" });
  socket.reply({ id: 1, result: "saved" });
  assert.equal(entry.requestId, 1);
  assert.equal(entry.responseHit, 1);
  assert.equal(received.length, 2);
  entry.releaseResponse();
  assert.deepEqual(received.at(-1), { id: 1, result: "saved" });
  barrier.restore();
  assert.equal(socket.onmessage, handler);
});

test("drops a selected push before the onmessage handler bound before session.open", () => {
  installHostTransportBarrier(Socket);
  const socket = new Socket();
  const received = [];
  const handler = (event) => received.push(JSON.parse(event.data));
  socket.onmessage = handler;
  const inspected = [];
  const barrier = createHostTransportBarrier(
    (frame) => (frame.method === "session.open" ? {} : null),
    (message, source) => {
      assert.equal(source, socket);
      inspected.push(message);
      return message.method === "session.updated" && message.params.threadId === "target";
    },
  );
  const opened = { version: 1, id: 1, result: {} };
  const other = { version: 1, method: "session.updated", params: { threadId: "other" } };
  const terminal = { ...other, params: { threadId: "target" } };
  try {
    socket.send(JSON.stringify({ id: 1, method: "session.open" }));
    socket.reply(opened);
    socket.reply(terminal);
    socket.reply(other);
    assert.deepEqual(received, [opened, other]);
    assert.deepEqual(inspected, [terminal, other]);
  } finally {
    barrier.restore();
  }
  assert.equal(socket.onmessage, handler);
  socket.reply(terminal);
  assert.deepEqual(received, [opened, other, terminal]);
});

test("rejects before send, replaces only a successful matching response, and restores held gates", async () => {
  installHostTransportBarrier(Socket);
  const rejected = { reject: { code: "DENIED" } };
  const lost = { response: "replace", error: { code: "LOST", submissionUnknown: true } };
  const held = { holdRequest: true };
  const delayed = { response: "hold" };
  const barrier = createHostTransportBarrier(
    (frame) => ({ reject: rejected, lost, held, delayed })[frame.method],
  );
  const socket = new Socket();
  const received = [];
  const handler = (event) => received.push(JSON.parse(event.data));
  socket.onmessage = handler;
  for (const [id, method] of [
    [1, "reject"],
    [2, "lost"],
    [3, "held"],
    [4, "delayed"],
  ])
    socket.send(JSON.stringify({ id, method }));
  await Promise.resolve();
  assert.equal(rejected.rejectHit, 1);
  assert.equal(received[0].error.code, "DENIED");
  assert.deepEqual(
    socket.sent.map((frame) => frame.id),
    [2, 4],
  );
  socket.reply({ id: 2, result: "accepted" });
  assert.equal(lost.responseHit, 2);
  assert.equal(received.at(-1).error.submissionUnknown, true);
  socket.reply({ id: 4, result: "delayed" });
  assert.equal(held.requestHit, 3);
  barrier.restore();
  assert.equal(socket.onmessage, handler);
  assert.deepEqual(
    socket.sent.map((frame) => frame.id),
    [2, 4, 3],
  );
  assert.deepEqual(received.at(-1), { id: 4, result: "delayed" });
  barrier.restore();
  assert.equal(socket.sent.length, 3);
});

test("restore forwards pending replies and does not hide real errors", () => {
  installHostTransportBarrier(Socket);
  const pending = { response: "replace", error: { code: "LOST" } };
  const barrier = createHostTransportBarrier((frame) => (frame.method === "save" ? pending : null));
  const socket = new Socket();
  const received = [];
  const handler = (event) => received.push(JSON.parse(event.data));
  socket.onmessage = handler;
  socket.send(JSON.stringify({ id: 1, method: "save" }));
  socket.reply({ id: 1, error: { code: "REAL_ERROR" } });
  assert.equal(received.at(-1).error.code, "REAL_ERROR");
  assert.equal(pending.responseHit, undefined);
  socket.send(JSON.stringify({ id: 2, method: "save" }));
  barrier.restore();
  socket.reply({ id: 2, result: "late" });
  assert.deepEqual(received.at(-1), { id: 2, result: "late" });
  assert.equal(socket.onmessage, handler);
});

test("explicit request data replacement reaches the transport with the same id", () => {
  installHostTransportBarrier(Socket);
  const entry = { data: JSON.stringify({ id: 7, method: "read", params: { path: "changed" } }) };
  const barrier = createHostTransportBarrier((frame) => (frame.id === 7 ? entry : null));
  const socket = new Socket();
  socket.send(JSON.stringify({ id: 7, method: "read", params: { path: "original" } }));
  assert.equal(entry.requestId, 7);
  assert.equal(socket.sent[0].params.path, "changed");
  barrier.restore();
});

test("redirects only the selected Host endpoint and keeps subprotocols", () => {
  const opened = [];
  const context = {
    WebSocket: class {
      constructor(...args) {
        opened.push(args);
      }
    },
  };
  runInNewContext(
    `(${redirectHostSocket})({target: "host", replacement: "proxy"});
    new WebSocket("other", "a"); new WebSocket("host", "b");`,
    context,
  );
  assert.deepEqual(opened, [
    ["other", "a"],
    ["proxy", "b"],
  ]);
});

test("the same request id on two sockets resolves against its own session", () => {
  installHostTransportBarrier(Socket);
  const a = new Socket(),
    b = new Socket(),
    seen = [];
  const barrier = createHostTransportBarrier((frame, socket) => ({
    onResponse: (message) => seen.push([socket, frame.params.threadId, message.result]),
  }));
  try {
    a.send(JSON.stringify({ id: 1, params: { threadId: "a" } }));
    b.send(JSON.stringify({ id: 1, params: { threadId: "b" } }));
    b.reply({ id: 1, result: "second" });
    a.reply({ id: 1, result: "first" });
    assert.deepEqual(seen, [
      [b, "b", "second"],
      [a, "a", "first"],
    ]);
  } finally {
    barrier.restore();
  }
});
