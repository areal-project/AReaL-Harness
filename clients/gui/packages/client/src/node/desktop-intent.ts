import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export type Intent = {
  kind: "stopHost";
  requestId: string;
  home: string;
  hostId: string;
  generation: string;
  strategy: "ifIdle" | "cancel";
  pid: number;
  processInstance: string;
  update?: { version: string; digest: string; prepareId: string; action: "prepare" | "apply" };
};

export async function processInstance(pid: number) {
  const { stdout } = await promisify(execFile)("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
    env: { LC_ALL: "C" },
    timeout: 5000,
  });
  if (!stdout.trim()) throw new Error("无法识别后台进程实例");
  return pid + "@" + stdout.trim();
}

function valid(value: Intent, home: string) {
  const uuid = (s: string) =>
    typeof s === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s);
  const u = value?.update;
  return (
    value?.kind === "stopHost" &&
    value.home === home &&
    uuid(value.requestId) &&
    uuid(value.hostId) &&
    uuid(value.generation) &&
    ["cancel", "ifIdle"].includes(value.strategy) &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 1 &&
    typeof value.processInstance === "string" &&
    value.processInstance.startsWith(value.pid + "@") &&
    (u === undefined ||
      (uuid(u.prepareId) &&
        typeof u.version === "string" &&
        /^\d+\.\d+\.\d+(-beta\.\d+)?$/.test(u.version) &&
        /^[a-f0-9]{64}$/.test(u.digest) &&
        ["prepare", "apply"].includes(u.action) &&
        u.prepareId !== value.requestId))
  );
}

// 单实例 Main 按配置目录保存未决引用。临时文件和目录都同步后才能派发。
export class DesktopIntentStore {
  constructor(private readonly profile: string) {}
  private get path() {
    return join(this.profile, "host-intents.json");
  }
  async load(home: string): Promise<Intent[]> {
    const file = await open(
      this.path,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    ).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
    if (!file) return [];
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid?.() ||
        stat.mode & 0o077 ||
        stat.size > 262144
      )
        throw new Error("无法安全读取原后台操作引用");
      const data = JSON.parse(await file.readFile("utf8"));
      if (data?.version === 1 && Array.isArray(data.pending) && data.pending.length === 0)
        return [];
      const canonical = await realpath(home);
      if (
        data?.version !== 1 ||
        !Array.isArray(data.pending) ||
        !data.pending.every((item: Intent) => valid(item, canonical))
      )
        throw new Error("原后台操作引用损坏或目录已变化，请核查 host-intents.json");
      return data.pending;
    } finally {
      await file.close();
    }
  }
  async save(pending: Intent[]) {
    const bytes = JSON.stringify({ version: 1, pending });
    if (!pending.every((item) => valid(item, item.home))) throw new Error("后台操作身份无效");
    if (Buffer.byteLength(bytes) > 262144) throw new Error("后台操作引用过多");
    await mkdir(this.profile, { recursive: true, mode: 0o700 });
    const dir = await open(
      this.profile,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    const path = this.path + "." + randomUUID();
    try {
      const file = await open(path, "wx", 0o600);
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(path, this.path);
      await dir.sync();
    } finally {
      await dir.close();
      await unlink(path).catch((error) => {
        console.warn("temporary desktop intent cleanup failed", error);
      });
    }
  }
}
