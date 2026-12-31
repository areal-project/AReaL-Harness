import assert from "node:assert/strict";
import { connect as connectSocket } from "node:net";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

// Project streams use WebSocket framing over an already authenticated UDS.
export async function projectSocket(WebSocket, home, projectId, descriptor) {
  const { identity, tokenDigest } = JSON.parse(
    await readFile(join(home, "host", "auth-binding.json"), "utf8"),
  );
  const { protocolVersion, serviceId, generation, workspace, dataDir, configFingerprint } =
    descriptor;
  assert.ok(projectId, "missing original Host project");
  assert.equal(identity.generation, descriptor.owner.generation);
  assert.equal(identity.hostId, descriptor.owner.hostId);
  const authToken = JSON.parse(await readFile(identity.authFile, "utf8"));
  assert.ok(
    createHash("sha256").update(authToken).digest("hex") === tokenDigest,
    "invalid Host binding",
  );
  const socket = connectSocket(identity.socketPath);
  socket.setTimeout(20000, () => socket.destroy(new Error("Host project stream timed out")));
  try {
    async function exchange(id, method, params) {
      socket.write(JSON.stringify({ version: 1, id, method, params }) + "\n");
      let line = "";
      for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
        line += chunk.toString("utf8");
        if (!line.endsWith("\n")) continue;
        const response = JSON.parse(line);
        assert.equal(response.id, id);
        assert.ok(response.result, response.error?.message);
        return response.result;
      }
      throw new Error("Host closed project stream");
    }
    const hello = await exchange("hello", "hello", {
      protocolVersions: [1],
      capabilities: ["projectStreamV1"],
      authToken,
    });
    assert.equal(hello.generation, identity.generation);
    assert.ok(hello.capabilities.includes("projectStreamV1"));
    await exchange("stream", "project.stream", {
      projectId,
      identity: { protocolVersion, serviceId, generation, workspace, dataDir, configFingerprint },
    });
    socket.setTimeout(0);
    return () => {
      const ws = new WebSocket(null, undefined, {});
      ws._isServer = false;
      queueMicrotask(() => {
        ws.setSocket(socket, Buffer.alloc(0), {
          maxPayload: 64 * 1024 * 1024,
          allowSynchronousEvents: true,
          skipUTF8Validation: false,
        });
        socket.resume();
      });
      return ws;
    };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
