import { randomUUID } from "node:crypto";
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { HostClient } from "@areal/client/node";
import { previousHostExited } from "../core/native-host-transport.js";
import { readHostBootstrap } from "../../../packages/client/src/bootstrap.js";

export const hostTicketChannel = "areal-native:host-ticket";
export const hostTicketSchema = {
  input: { type: "array", maxItems: 0 },
  output: "HostBootstrap",
} as const;

export function registerHostTicket(options: {
  home: string;
  profile: string;
  waitForOwner(): Promise<void>;
  assertOwned(client: HostClient): void;
  trusted(event: IpcMainInvokeEvent): unknown;
}) {
  const clientInstanceId = randomUUID();
  let nextEpoch = 0;
  type Lease = {
    windowEpoch: number;
    hostId: string;
    generation: string;
    pid?: number;
    pending?: Promise<void>;
  };
  const windows = new Map<IpcMainInvokeEvent["sender"], Lease>();
  async function settle(lease: Lease) {
    const client = new HostClient({ desktopCore: true });
    try {
      try {
        await client.connect(options.home);
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          (error.code === "ENOENT" || error.code === "ECONNREFUSED") &&
          previousHostExited(lease)
        )
          return;
        throw error;
      }
      if (client.hostId !== lease.hostId || client.generation !== lease.generation) {
        if (client.identity && previousHostExited(lease, client.identity)) return;
        throw new Error("Original Host changed");
      }
      options.assertOwned(client);
      const receipt: unknown = await client.request("desktop.core.terminals.settle", {
        clientInstanceId,
        windowEpoch: lease.windowEpoch,
        expectedGeneration: lease.generation,
      });
      if (
        !receipt ||
        typeof receipt !== "object" ||
        !("clientInstanceId" in receipt) ||
        receipt.clientInstanceId !== clientInstanceId ||
        !("windowEpoch" in receipt) ||
        receipt.windowEpoch !== lease.windowEpoch ||
        !("cleanupConfirmed" in receipt) ||
        receipt.cleanupConfirmed !== true
      )
        throw new Error("GUI 终端资源清理尚未确认");
    } finally {
      client.close();
    }
  }
  function release(sender: IpcMainInvokeEvent["sender"], lease: Lease) {
    lease.pending ??= settle(lease).then(
      () => {
        if (windows.get(sender) === lease) windows.delete(sender);
      },
      (error) => {
        lease.pending = undefined;
        throw error;
      },
    );
    return lease.pending;
  }
  ipcMain.handle(hostTicketChannel, async (event, ...args: unknown[]) => {
    options.trusted(event);
    if (args.length) throw new Error("Host ticket takes no arguments");
    // 读取票据不能绕过 Main 对原停止回执的核查并启动后继 Host。
    // 冷启动与页面挂载并行，接管完成前不能向旧进程申请票据。
    await options.waitForOwner();
    options.trusted(event);
    const client = new HostClient();
    try {
      await client.connect(options.home);
      options.assertOwned(client);
      options.trusted(event);
      const sender = event.sender;
      let lease = windows.get(sender);
      if (!lease || lease.generation !== client.generation || lease.hostId !== client.hostId) {
        if (!lease)
          sender.once("destroyed", () => {
            const original = windows.get(sender);
            if (original)
              void release(sender, original).catch(() =>
                console.warn("Window terminal cleanup unconfirmed"),
              );
          });
        lease = {
          windowEpoch: ++nextEpoch,
          hostId: client.hostId,
          generation: client.generation,
          pid: client.identity?.pid,
        };
        windows.set(sender, lease);
      }
      if (lease.pending) throw new Error("Window is closing");
      const value = readHostBootstrap(
        await client.request("web.ticket", {
          origin: "areal-ui://app",
          expectedGeneration: client.generation,
          profile: options.profile,
          clientInstanceId,
          windowEpoch: lease.windowEpoch,
        }),
      );
      options.trusted(event);
      options.assertOwned(client);
      if (
        windows.get(sender) !== lease ||
        lease.pending ||
        value.hostId !== client.hostId ||
        value.generation !== client.generation
      )
        throw new Error("Host identity changed");
      return value;
    } finally {
      client.close();
    }
  });
  return {
    async settle() {
      await Promise.all([...windows].map(([sender, lease]) => release(sender, lease)));
    },
    stopped(hostId: string, generation: string) {
      for (const [sender, lease] of windows)
        if (lease.hostId === hostId && lease.generation === generation) windows.delete(sender);
    },
  };
}
