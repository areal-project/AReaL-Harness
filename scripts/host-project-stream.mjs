import assert from "node:assert/strict";
import { connect as connectSocket } from "node:net";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

async function projectControl(home, descriptor, capability, use) {
  const { identity, tokenDigest } = JSON.parse(
    await readFile(join(home, "host", "auth-binding.json"), "utf8"),
  );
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
      capabilities: [capability],
      authToken,
    });
    assert.equal(hello.generation, identity.generation);
    assert.ok(hello.capabilities.includes(capability));
    return await use(socket, exchange);
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export async function rotateIdleRuntime(home, descriptor, params) {
  return projectControl(home, descriptor, "lifecycleV2", async (socket, exchange) => {
    try {
      const result = await exchange("rotate", "project.runtimeDrain", params);
      assert.equal(result.state, "completed");
      assert.equal(result.cleanupConfirmed, true);
      assert.equal(result.previousRuntimeEpoch, params.expectedRuntimeEpoch);
      assert.notEqual(result.newRuntimeEpoch, result.previousRuntimeEpoch);
      assert.deepEqual(await exchange("replay", "project.runtimeDrain", params), result);
      return result.newRuntimeEpoch;
    } finally {
      socket.destroy();
    }
  });
}

export async function resolveProjectId(home, descriptor) {
  const { serviceId, generation } = descriptor;
  return projectControl(home, descriptor, "lifecycleV2", async (socket, exchange) => {
    const { projects } = await exchange("status", "host.status", {});
    socket.destroy();
    const matches = projects.filter(
      ({ service }) => service?.serviceId === serviceId && service.generation === generation,
    );
    assert.equal(matches.length, 1, "expected one original Host project generation");
    return matches[0].registration.projectId;
  });
}

export async function checkStopOperations(home, descriptor) {
  return projectControl(home, descriptor, "stopOperations", async (socket) => socket.destroy());
}

export async function discardStopResponse(home, descriptor, requestId) {
  const projectId = await resolveProjectId(home, descriptor);
  return projectControl(home, descriptor, "lifecycleV2", async (socket) => {
    const params = {
      projectId,
      requestId,
      expectedGeneration: descriptor.owner.generation,
      serviceGeneration: descriptor.generation,
      strategy: "cancel",
    };
    await new Promise((resolve, reject) =>
      socket.end(
        JSON.stringify({ version: 1, id: "stop", method: "project.stop", params }) + "\n",
        (error) => (error ? reject(error) : resolve()),
      ),
    );
    socket.destroy();
  });
}

// Project streams use WebSocket framing over an already authenticated UDS.
export async function projectSocket(WebSocket, home, projectId, descriptor) {
  const { protocolVersion, serviceId, generation, workspace, dataDir, configFingerprint } =
    descriptor;
  projectId ??= await resolveProjectId(home, descriptor);
  return projectControl(home, descriptor, "projectStreamV1", async (socket, exchange) => {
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
  });
}
