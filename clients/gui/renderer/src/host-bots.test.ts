import { describe, expect, it, vi } from "vite-plus/test";
import type { HostClient } from "@areal/client";
import { createHostBots, type BotEventNotification } from "./host-bots.js";

function createMockClient() {
  const botListeners = new Set<(notification: unknown) => void>();
  const workbench = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  const writable = vi.fn(() => true);
  const unsubscribe = vi.fn(() => {
    botListeners.clear();
  });
  const subscribeBotEvents = vi.fn((listener: (notification: unknown) => void) => {
    botListeners.add(listener);
    return () => {
      botListeners.delete(listener);
      unsubscribe();
    };
  });
  const client = {
    workbench,
    writable,
    subscribeBotEvents,
  } as unknown as HostClient;
  return {
    client,
    workbench,
    writable,
    unsubscribe,
    emit: (payload: unknown) => {
      for (const listener of botListeners) listener(payload);
    },
  };
}

describe("createHostBots (bot-gateway thin proxy)", () => {
  it("reads gateway status, probes health, and logs in without exposing tokens", async () => {
    const mock = createMockClient();
    mock.workbench
      .mockResolvedValueOnce({
        gatewayUrl: "https://pa.example.com",
        gatewayUrlSource: "saved",
        hasApiToken: true,
        signedIn: false,
        user: null,
        streamState: { phase: "disconnected", error: "" },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        latencyMs: 42,
        version: "0.3.0",
        arenaEnabled: true,
        modelEnabled: true,
        mcpEnabled: true,
        pushEnabled: false,
        keepAliveMode: "smart",
        message: "已连通（42ms）",
      })
      .mockResolvedValueOnce({
        commandId: "cmd-login",
        method: "bots.command",
        admissionState: "accepted",
        submissionUnknown: false,
        receipt: {
          ok: true,
          status: 200,
          user: {
            id: "u_1",
            username: "alice",
            displayName: "Alice",
            avatarColor: "#FF6B1A",
            status: "active",
          },
          claimed: false,
        },
      });

    const { bots, dispose } = createHostBots(mock.client);
    expect(bots.available()).toBe(true);

    const status = await bots.status();
    expect(status.gatewayUrl).toBe("https://pa.example.com");
    expect(status.hasApiToken).toBe(true);
    expect(mock.workbench).toHaveBeenNthCalledWith(1, "bots.read", { operation: "status" });

    const probe = await bots.probe({ gatewayUrl: "https://pa.example.com" });
    expect(probe.ok).toBe(true);
    expect(probe.latencyMs).toBe(42);

    const login = await bots.login({
      username: "alice",
      password: "secret",
      timezone: "Asia/Shanghai",
    });
    expect(login.ok).toBe(true);
    expect(login.user?.username).toBe("alice");
    expect(mock.workbench).toHaveBeenNthCalledWith(
      3,
      "bots.command",
      expect.objectContaining({
        operation: "login",
        username: "alice",
        password: "secret",
        timezone: "Asia/Shanghai",
      }),
      expect.any(String),
    );
    dispose();
  });

  it("proxies bot list, sendMessage, and preserves submissionUnknown on transport drop", async () => {
    const mock = createMockClient();
    mock.workbench
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: { bots: [{ id: "bot_1", name: "调研助手" }] },
      })
      .mockResolvedValueOnce({
        commandId: "cmd-send",
        method: "bots.command",
        admissionState: "unknown",
        submissionUnknown: true,
        receipt: {
          ok: false,
          status: 0,
          body: null,
          error: "connection reset",
          submissionUnknown: true,
        },
      });

    const { bots, dispose } = createHostBots(mock.client);
    const list = await bots.listBots();
    expect(list.ok).toBe(true);
    expect(list.data?.bots[0]?.name).toBe("调研助手");
    expect(mock.workbench).toHaveBeenNthCalledWith(1, "bots.read", {
      operation: "request",
      path: "/api/v1/bots",
    });

    const send = await bots.sendMessage("bot_1", "你好", "gui-123");
    expect(send.ok).toBe(false);
    expect(send.submissionUnknown).toBe(true);

    // Host RPC 通道异常断开时同样必须返回 submissionUnknown，而非抛出未处理异常导致丢草稿
    mock.workbench.mockRejectedValueOnce(new Error("Host WS timeout"));
    const hostDropped = await bots.sendMessage(
      "bot_1",
      "第二条",
      "gui-456",
      "22222222-2222-4222-8222-222222222222",
    );
    expect(hostDropped.ok).toBe(false);
    expect(hostDropped.code).toBe("host_transport_error");
    expect(hostDropped.submissionUnknown).toBe(true);

    mock.workbench.mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: { approvals: [{ id: "apr_1", botId: "bot_1", status: "pending" }] },
    });
    const approvals = await bots.listUserApprovals?.();
    expect(approvals?.ok).toBe(true);
    expect(approvals?.data?.approvals).toHaveLength(1);
    expect(mock.workbench).toHaveBeenCalledWith("bots.read", {
      operation: "request",
      path: "/api/v1/approvals?status=pending",
    });

    mock.workbench
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: {
          connectors: [
            {
              provider: "eval-suite",
              authMode: "pat",
              title: "Eval Suite",
              icon: "eval",
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: { provider: "eval-suite", authMode: "pat", available: true, status: "disconnected" },
      })
      .mockResolvedValueOnce({
        commandId: "cmd-pat",
        method: "bots.command",
        admissionState: "accepted",
        submissionUnknown: false,
        receipt: {
          ok: true,
          status: 200,
          body: {
            provider: "eval-suite",
            authMode: "pat",
            available: true,
            status: "connected",
            tokenHint: "****1234",
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: { provider: "deploy-hub", watches: [], ops: [] },
      })
      .mockResolvedValueOnce({
        commandId: "cmd-stop-watch",
        method: "bots.command",
        admissionState: "accepted",
        submissionUnknown: false,
        receipt: { ok: true, status: 200, body: { ok: true } },
      });

    const catalog = await bots.listOAuthConnectors(true);
    expect(catalog.ok).toBe(true);
    expect(catalog.data?.connectors).toHaveLength(1);
    expect(mock.workbench).toHaveBeenCalledWith("bots.read", {
      operation: "request",
      path: "/api/v1/oauth-connectors?verify=1",
    });

    const evalState = await bots.getOAuthConnector("eval-suite", true);
    expect(evalState.ok).toBe(true);
    expect(mock.workbench).toHaveBeenCalledWith("bots.read", {
      operation: "request",
      path: "/api/v1/oauth-connectors/eval-suite?verify=1",
    });

    const connected = await bots.connectOAuthConnectorWithToken("eval-suite", "pat-secret", 7);
    expect(connected.ok).toBe(true);
    expect(connected.data?.tokenHint).toBe("****1234");
    expect(mock.workbench).toHaveBeenCalledWith(
      "bots.command",
      {
        operation: "request",
        method: "POST",
        path: "/api/v1/oauth-connectors/eval-suite/connect",
        body: { token: "pat-secret" },
        expectedAuthEpoch: 7,
      },
      expect.any(String),
    );

    const ops = await bots.getBotToolOps("bot_1", "deploy-hub");
    expect(ops.ok).toBe(true);
    expect(mock.workbench).toHaveBeenCalledWith("bots.read", {
      operation: "request",
      path: "/api/v1/bots/bot_1/tool-ops?provider=deploy-hub",
    });

    const stopped = await bots.stopBotAsyncWatch("bot_1", "w_1");
    expect(stopped.ok).toBe(true);
    expect(mock.workbench).toHaveBeenCalledWith(
      "bots.command",
      {
        operation: "request",
        method: "DELETE",
        path: "/api/v1/bots/bot_1/tool-ops/watches/w_1",
      },
      expect.any(String),
    );
    dispose();
  });

  it("parses bots.event notifications and unsubscribes cleanly on dispose", () => {
    const mock = createMockClient();
    const { bots, dispose } = createHostBots(mock.client);
    const received: BotEventNotification[] = [];
    const off = bots.onEvent((ev) => received.push(ev));

    mock.emit({
      event: "bots.event",
      notification: {
        kind: "streamStateChanged",
        state: { phase: "connected", error: "" },
      },
    });
    mock.emit({
      event: "bots.event",
      notification: {
        kind: "gatewayEvent",
        event: { type: "message.delta", botId: "bot_1", payload: { delta: "hi" } },
      },
    });
    mock.emit({
      event: "bots.event",
      notification: {
        kind: "authChanged",
        signedIn: false,
        user: null,
        reason: "sessionExpired",
      },
    });

    expect(received).toHaveLength(3);
    expect(received[0]).toEqual({
      kind: "streamStateChanged",
      state: { phase: "connected", error: "" },
    });
    expect(received[1]?.kind).toBe("gatewayEvent");
    expect(received[2]).toEqual({
      kind: "authChanged",
      signedIn: false,
      user: null,
      reason: "sessionExpired",
    });

    off();
    dispose();
    expect(mock.unsubscribe).toHaveBeenCalledTimes(1);
  });
});
