import { readFileSync } from "node:fs";
import { describe, expect, test } from "vite-plus/test";
import { HostClient, applyShellDelta, readShell, type JsonObject } from "@areal/client";
import { applyConversationPatch } from "../../packages/client/src/read-state.js";
import { admitHostCommand, settleHostCommand } from "./host-snapshot.js";

type Case = { name: string };
const data = JSON.parse(
  readFileSync(
    new URL("../../../../schemas/client-state-contract-vectors.json", import.meta.url),
    "utf8",
  ),
) as {
  identity: {
    connectionId: string;
    gatewayGeneration: string;
    projectId: string;
    threadId: string;
    serviceGeneration: string;
    subscriptionId: string;
    sequence: number;
  };
  snapshot: JsonObject;
  shell: JsonObject;
  conversationPatch: (Case & {
    snapshot?: JsonObject;
    patches: JsonObject[];
    expected: JsonObject | null;
  })[];
  shellDelta: (Case & { delta: JsonObject; expected: JsonObject | null })[];
  sessionStream: (Case & {
    event: JsonObject;
    sequence: number;
    state: string;
    resubscribe: boolean;
    expected: JsonObject;
  })[];
  recoveryAndReceipt: (Case & {
    result: JsonObject & { commandId: string };
    desktopSettlement: string;
    state: string;
  })[];
};

// 只替换传输。重新订阅的响应留到断言之后，以便观察 HostClient 的 stale 状态和请求次数。
async function openClient() {
  let deliver: (value: unknown) => void = () => {
    throw new Error("Transport not connected");
  };
  const requests: string[] = [];
  let release: () => void = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client = new HostClient({
    origin: "areal-ui://app",
    bootstrap: async () => undefined,
    transport: async ({ onEvent }) => {
      deliver = onEvent;
      return {
        identity: {
          hostId: "host",
          hostGeneration: "generation",
          connectionId: data.identity.connectionId,
          gatewayGeneration: data.identity.gatewayGeneration,
        },
        transport: {
          close() {
            release();
          },
          async request(method) {
            requests.push(method);
            if (method === "shell.subscribe" || method === "session.open") {
              if (requests.indexOf(method) !== requests.length - 1) return pending;
              if (method === "shell.subscribe")
                return { ...data.identity, subscriptionId: "shell", snapshot: data.shell };
              return { ...data.identity, view: "conversation", snapshot: data.snapshot };
            }
            return {};
          },
        },
      };
    },
  });
  await client.retry();
  return { client, deliver, requests };
}

describe("shared client state", () => {
  test.each(data.conversationPatch)("patch / $name", ({ snapshot, patches, expected }) => {
    const input = snapshot ?? data.snapshot;
    const apply = () =>
      patches.reduce((value, patch) => applyConversationPatch(value, patch), input);
    if (expected === null) expect(apply).toThrow();
    else expect(apply()).toEqual(expected);
  });
  test.each(data.shellDelta)("shell / $name", async ({ delta, expected }) => {
    const baseline = readShell(data.shell);
    const apply = () => applyShellDelta(baseline, delta);
    if (expected === null) expect(apply).toThrow();
    else expect(apply()).toEqual(expected);
    const { client, deliver, requests } = await openClient();
    try {
      deliver({
        ...data.identity,
        event: "shell.updated",
        subscriptionId: "shell",
        sequence: 1,
        delta,
      });
      const shell = client.readsSnapshot().shell;
      expect(shell.state).toBe(expected === null ? "stale" : "fresh");
      expect("value" in shell && shell.value.snapshot).toEqual(expected ?? data.shell);
      expect(requests.filter((m) => m === "shell.subscribe")).toHaveLength(
        expected === null ? 2 : 1,
      );
    } finally {
      client.close();
    }
  });
  test.each(data.sessionStream)("stream / $name", async (vector) => {
    const { client, deliver, requests } = await openClient();
    try {
      await client.selectSession(data.identity);
      deliver({
        ...data.identity,
        event: "session.updated",
        sequence: 1,
        view: "conversation",
        patch: { turns: [] },
      });
      deliver(vector.event);
      const session = client.readsSnapshot().session;
      expect(session.state).toBe(vector.state);
      expect("value" in session && session.value.sequence).toBe(vector.sequence);
      expect("value" in session && session.value.snapshot).toEqual(vector.expected);
      expect(requests.filter((m) => m === "session.open")).toHaveLength(vector.resubscribe ? 2 : 1);
    } finally {
      client.close();
    }
  });
  test.each(data.recoveryAndReceipt)(
    "command admission / $name",
    ({ result, desktopSettlement, state }) => {
      const settle = () => settleHostCommand(result);
      if (desktopSettlement === "return") expect(settle).not.toThrow();
      else
        expect(settle).toThrow(
          expect.objectContaining({
            commandId: result.commandId,
            submissionUnknown: desktopSettlement === "unconfirmed",
          }),
        );
      if (state === "accepted") expect(admitHostCommand(result)).toEqual(result);
      else expect(() => admitHostCommand(result)).toThrow();
    },
  );
});
