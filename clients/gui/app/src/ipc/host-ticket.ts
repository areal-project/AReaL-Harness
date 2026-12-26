import { randomUUID } from "node:crypto";
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import type { HostClient } from "@areal/client/node";
import { previousHostExited } from "../core/native-parent.js";
import { readHostBootstrap } from "../../../packages/client/src/bootstrap.js";

export const hostTicketChannel = "areal-native:host-ticket";
export const hostTicketSchema = {
  input: { type: "array", maxItems: 2, items: { type: "string", minLength: 1, maxLength: 256 } },
  output: "HostBootstrap",
} as const;

type Lease = {
  route: string;
  parent: HostClient;
  key: { clientInstanceId: string; windowEpoch: number; projectId: string };
  pending?: Promise<void>;
};
export function registerHostTicket(options: {
  parent(): HostClient;
  waitForOwner(): Promise<void>;
  assertOwned(client: HostClient): void;
  trusted(event: IpcMainInvokeEvent): unknown;
}) {
  type Sender = IpcMainInvokeEvent["sender"];
  const windows = new Map<Sender, Map<string, Lease>>();
  let epoch = 0;
  async function settle({ parent, key }: Lease) {
    if (previousHostExited(parent.identity)) return;
    const receipt = await parent.request("terminals.settle", {
      ...key,
      expectedGeneration: parent.generation,
      ownerNonce: parent.hello?.ownerNonce,
    });
    if (
      !receipt ||
      receipt.clientInstanceId !== key.clientInstanceId ||
      receipt.windowEpoch !== key.windowEpoch ||
      receipt.cleanupConfirmed !== true
    )
      throw new Error("GUI 终端资源清理尚未确认");
  }
  async function release(sender: Sender) {
    const leases = windows.get(sender);
    if (!leases) return;
    await Promise.all(
      [...leases.values()].map((lease) => {
        lease.pending ??= settle(lease).then(
          () => {
            if (leases.get(lease.route) === lease) leases.delete(lease.route);
          },
          (error) => {
            lease.pending = undefined;
            throw error;
          },
        );
        return lease.pending;
      }),
    );
    if (!leases.size) windows.delete(sender);
  }
  ipcMain.handle(hostTicketChannel, async (event, ...args: unknown[]) => {
    options.trusted(event);
    const [target, threadId] = args;
    if (
      args.length &&
      (args.length !== 2 || args.some((id) => typeof id !== "string" || !id || id.length > 256))
    )
      throw new Error("Invalid window project");
    await options.waitForOwner();
    options.trusted(event);
    const parent = options.parent();
    options.assertOwned(parent);
    const { sender } = event;
    let lease: Lease | undefined;
    if (typeof target === "string") {
      const { executionProjectId: projectId } = await parent.request("workspace.resolve", {
        expectedGeneration: parent.generation,
        projectId: target,
        threadId,
      });
      if (typeof projectId !== "string" || !projectId || parent !== options.parent())
        throw new Error("Host project changed");
      options.trusted(event);
      let leases = windows.get(sender);
      if (!leases) {
        leases = new Map();
        windows.set(sender, leases);
        sender.once("destroyed", () => {
          void release(sender).catch(() => console.warn("Window terminal cleanup unconfirmed"));
        });
      }
      const route = JSON.stringify([projectId, target, threadId]);
      lease = leases.get(route);
      if (lease?.pending) throw new Error("Window is closing");
      // 父连接断开即由 Host 撤销旧租约，新父连接不能代替旧连接结算。
      if (!lease || lease.parent !== parent) {
        lease = {
          route,
          parent,
          key: { projectId, clientInstanceId: randomUUID(), windowEpoch: ++epoch },
        };
        leases.set(route, lease);
      }
    }
    const value = readHostBootstrap(
      await parent.request("web.ticket", {
        origin: "areal-ui://app",
        expectedGeneration: parent.generation,
        ownerNonce: parent.hello?.ownerNonce,
        ...lease?.key,
      }),
    );
    options.trusted(event);
    options.assertOwned(parent);
    if (
      parent !== options.parent() ||
      (lease && (windows.get(sender)?.get(lease.route) !== lease || lease.pending)) ||
      value.hostId !== parent.hostId ||
      value.generation !== parent.generation
    )
      throw new Error("Host identity changed");
    return value;
  });
  return {
    async settle() {
      await Promise.all([...windows.keys()].map(release));
    },
    stopped(hostId: string, generation: string) {
      for (const [sender, leases] of windows) {
        for (const [id, lease] of leases)
          if (lease.parent.hostId === hostId && lease.parent.generation === generation)
            leases.delete(id);
        if (!leases.size) windows.delete(sender);
      }
    },
  };
}
