import { randomUUID } from "node:crypto";
import { kill } from "node:process";
import { HostClient } from "@areal/client/node";
import {
  readMainOsSettings,
  type MainOsSettings,
} from "@areal/workbench/desktop-contract/library-media";
import { writeShellPreferences } from "./shell-prefs.js";

type Fields = Record<string, unknown>;
const record = (value: unknown): value is Fields =>
  !!value && typeof value === "object" && !Array.isArray(value);
// 失联本身不能证明原进程已退出。PID 被复用或没有访问权限时继续等待原回执。
export function previousHostExited(
  previous: { pid?: number } | undefined,
  successor?: { pid?: number },
) {
  const pid = previous?.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1) return false;
  if (
    successor &&
    (typeof successor.pid !== "number" ||
      !Number.isSafeInteger(successor.pid) ||
      successor.pid <= 1 ||
      successor.pid === pid)
  )
    return false;
  try {
    kill(pid, 0);
    return false;
  } catch (error) {
    return record(error) && error.code === "ESRCH";
  }
}

export async function connectNativeParent(options: {
  client: HostClient;
  profile: string;
  signal?: AbortSignal;
  onNotice?: (notice: unknown) => void;
  onNetworkSettings: (settings: MainOsSettings) => void;
  onClosed: () => void;
}) {
  const { client, signal } = options;
  const { hostId, generation } = client;
  let closed = false,
    ready = false,
    revision = 0;
  const close = () => {
    if (closed) return;
    closed = true;
    client.close();
    if (ready) options.onClosed();
  };
  const apply = (snapshot: unknown) => {
    if (
      closed ||
      !record(snapshot) ||
      snapshot.generation !== generation ||
      typeof snapshot.revision !== "number" ||
      !Number.isSafeInteger(snapshot.revision) ||
      snapshot.revision < 1 ||
      typeof snapshot.hardwareAcceleration !== "boolean"
    )
      throw new Error("Invalid Host preferences");
    if (snapshot.revision <= revision) return;
    const settings = readMainOsSettings(snapshot.networkSettings);
    if (!settings) throw new Error("Invalid Host network settings");
    writeShellPreferences(options.profile, settings, snapshot.hardwareAcceleration);
    revision = snapshot.revision;
    options.onNetworkSettings(settings);
  };
  const read = async () =>
    apply(await client.request("host.shellSettings.read", { expectedGeneration: generation }));
  let syncing = false;
  let dirty = false;
  async function resync() {
    dirty = true;
    if (syncing) return;
    syncing = true;
    try {
      // 读快照的响应到达前仍可能收到后续缺口，必须再读一次。
      while (!closed && dirty) {
        dirty = false;
        await read();
      }
    } catch {
      close();
    } finally {
      syncing = false;
    }
  }
  try {
    signal?.throwIfAborted();
    signal?.addEventListener("abort", close, { once: true });
    client.shellClosed = close;
    client.shellEvent = (event) => {
      if (!record(event) || !record(event.params) || event.params.generation !== generation)
        return close();
      if (event.method === "host.notice") return options.onNotice?.(event.params.notice);
      if (event.params.resync === true || event.params.revision !== revision + 1) {
        void resync();
        return;
      }
      try {
        apply(event.params);
      } catch {
        close();
      }
    };
    await read();
    const { names, configurationError } = await client.request("host.sessionEnv.names", {
      expectedGeneration: generation,
    });
    const credentials = Object.fromEntries(
      names.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])),
    );
    if (!configurationError && Object.keys(credentials).length)
      await client.request("host.sessionEnv.replace", {
        expectedGeneration: generation,
        credentials,
      });
    if (closed) throw new Error("Host disconnected during startup");
    ready = true;
    async function call(
      method:
        | "workspace.resolve"
        | "worktree.project.add"
        | "resources.command"
        | "resources.status"
        | "plugins.importArchive"
        | "projectless.command",
      params: Fields,
    ): Promise<unknown> {
      const write =
        method !== "workspace.resolve" &&
        method !== "resources.status" &&
        !(
          method === "resources.command" &&
          ["inspect", "status", "builtinSkill", "hooks", "skills", "skillRead"].includes(
            String(params.operation),
          )
        ) &&
        !(method === "projectless.command" && params.operation === "catalog");
      const commandId = write
        ? typeof params.requestId === "string"
          ? params.requestId
          : randomUUID()
        : undefined;
      let result: unknown;
      try {
        result = await client.request(method, {
          ...params,
          commandId,
          expectedGeneration: generation,
        });
      } catch (error) {
        if (!commandId || (record(error) && error.hostReply)) throw error;
        const lookup = new HostClient({ nativeDesktop: true });
        try {
          await lookup.connect(client.home);
          if (lookup.hostId !== hostId) throw error;
          result = await lookup.request("native.receipt", {
            commandId,
            expectedGeneration: lookup.generation,
          });
        } catch {
          throw Object.assign(new Error("Host 操作结果尚未确认"), {
            commandId,
            submissionUnknown: true,
          });
        } finally {
          lookup.close();
        }
      }
      if (!commandId) return result;
      if (
        !record(result) ||
        result.commandId !== commandId ||
        result.submissionUnknown === true ||
        !("receipt" in result)
      )
        throw Object.assign(new Error("Host 操作结果尚未确认"), {
          commandId,
          submissionUnknown: true,
        });
      return result.receipt;
    }
    return {
      client,
      hostId,
      generation,
      pid: client.identity?.pid,
      close,
      call,
      get closed() {
        return closed;
      },
    };
  } catch (error) {
    close();
    throw error;
  } finally {
    signal?.removeEventListener("abort", close);
  }
}
